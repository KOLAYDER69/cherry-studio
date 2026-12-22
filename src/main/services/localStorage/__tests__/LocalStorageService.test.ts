import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as AgentWorkspaceEnvironmentServiceModule from '@data/services/AgentWorkspaceEnvironmentService'
import type * as CacheCleanupModule from '@main/services/cacheCleanup'
import { localStorageErrorCodes } from '@shared/ipc/errors/localStorage'

const {
  getPathMock,
  appGetMock,
  refreshHealthMock,
  cacheInspectWithOverlapMock,
  listAllActiveWithDetailsMock,
  listActivePathsMock,
  listUnreferencedMock,
  isClaimedByWorkspaceMock,
  isReleasingMock,
  listStorageClaimsMock,
  inspectReleaseMock,
  releaseMock,
  getKvMock,
  reserveEnvironmentPathMock,
  hasOverlappingReservationMock
} = vi.hoisted(() => ({
  getPathMock: vi.fn(),
  appGetMock: vi.fn(),
  refreshHealthMock: vi.fn(),
  cacheInspectWithOverlapMock: vi.fn(),
  listAllActiveWithDetailsMock: vi.fn(),
  listActivePathsMock: vi.fn(),
  listUnreferencedMock: vi.fn(),
  isClaimedByWorkspaceMock: vi.fn(),
  isReleasingMock: vi.fn(),
  listStorageClaimsMock: vi.fn(),
  inspectReleaseMock: vi.fn(),
  releaseMock: vi.fn(),
  getKvMock: vi.fn(),
  reserveEnvironmentPathMock: vi.fn(),
  hasOverlappingReservationMock: vi.fn()
}))

vi.mock('@application', () => ({
  application: {
    getPath: getPathMock,
    get: appGetMock
  }
}))

vi.mock('@main/services/cacheCleanup', async (importOriginal) => {
  const actual = await importOriginal<typeof CacheCleanupModule>()
  return {
    ...actual,
    cacheCleanupService: {
      inspectWithOverlap: cacheInspectWithOverlapMock
    }
  }
})

vi.mock('@data/services/AgentWorkspaceEnvironmentService', async (importOriginal) => {
  const actual = await importOriginal<typeof AgentWorkspaceEnvironmentServiceModule>()
  return {
    ...actual,
    agentWorkspaceEnvironmentService: {
      listAllActiveWithDetails: listAllActiveWithDetailsMock,
      listActivePaths: listActivePathsMock,
      listUnreferenced: listUnreferencedMock,
      isClaimedByWorkspace: isClaimedByWorkspaceMock,
      isReleasing: isReleasingMock
    }
  }
})

vi.mock('@data/services/AgentWorkspaceService', () => ({
  agentWorkspaceService: {
    listStorageClaims: listStorageClaimsMock
  }
}))

vi.mock('@data/services/PluginStorageService', () => ({
  pluginStorageService: {
    getKv: getKvMock
  }
}))

vi.mock('@main/ai/agents/WorkspaceEnvironmentService', () => ({
  workspaceEnvironmentService: {
    inspectRelease: inspectReleaseMock,
    release: releaseMock
  }
}))

import { LocalStorageService } from '../LocalStorageService'

async function writeSizedFile(filePath: string, size: number) {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, Buffer.alloc(size, 'a'))
}

describe('LocalStorageService', () => {
  let rootDir: string
  let appUserData: string
  let appDataDir: string
  let worktreesRoot: string
  let reposRoot: string
  let ovmsDir: string
  let outsideDir: string
  let service: LocalStorageService

  beforeEach(async () => {
    vi.clearAllMocks()
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-local-storage-'))
    appUserData = path.join(rootDir, 'userData')
    appDataDir = path.join(appUserData, 'Data')
    worktreesRoot = path.join(rootDir, 'cherry-home', 'worktrees')
    reposRoot = path.join(rootDir, 'cherry-home', 'repos')
    ovmsDir = path.join(rootDir, 'cherry-home', 'ovms')
    outsideDir = path.join(rootDir, 'outside')

    await Promise.all([
      fs.mkdir(appDataDir, { recursive: true }),
      fs.mkdir(worktreesRoot, { recursive: true }),
      fs.mkdir(reposRoot, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true })
    ])

    getPathMock.mockImplementation((key: string) => {
      switch (key) {
        case 'app.userdata':
          return appUserData
        case 'app.userdata.data':
          return appDataDir
        case 'app.userdata.runtime':
          return path.join(appUserData, 'Runtime')
        case 'app.userdata.runtime.models':
          return path.join(appUserData, 'Runtime', 'models')
        case 'app.userdata.toolchain':
          return path.join(appUserData, 'Toolchain')
        case 'feature.trace':
          return path.join(appUserData, 'Runtime', 'trace')
        case 'feature.binary.data.cache':
          return path.join(appUserData, 'Toolchain', 'mise', 'cache')
        case 'feature.binary.data.npm_cache':
          return path.join(appUserData, 'Toolchain', 'mise', 'home', '.npm', '_cacache')
        case 'feature.binary.data.aube_metadata_cache':
          return path.join(appUserData, 'Toolchain', 'mise', 'xdg', 'cache', 'aube', 'packuments-full-v1')
        case 'sys.home':
          return rootDir
        case 'feature.plugins.user_assets.worktrees':
          return worktreesRoot
        case 'feature.plugins.user_assets.repos':
          return reposRoot
        case 'feature.ovms':
          return ovmsDir
        case 'feature.ovms.models':
          return path.join(ovmsDir, 'ovms', 'models')
        default:
          return path.join(rootDir, key)
      }
    })
    appGetMock.mockImplementation((name: string) => {
      if (name === 'StorageMonitorService') return { refreshHealth: refreshHealthMock }
      if (name === 'AgentWorkspaceStorageService') {
        return {
          reserveEnvironmentPath: reserveEnvironmentPathMock,
          hasOverlappingReservation: hasOverlappingReservationMock
        }
      }
      throw new Error(`Unexpected service ${name}`)
    })
    reserveEnvironmentPathMock.mockImplementation(() => vi.fn())
    hasOverlappingReservationMock.mockReturnValue(false)
    refreshHealthMock.mockResolvedValue({ level: 'ok', freeBytes: 5000, totalBytes: 10000, checkedAt: Date.now() })
    cacheInspectWithOverlapMock.mockResolvedValue({
      results: [
        { group: 'normal_cache', size: { bytes: 100, accuracy: 'estimated', completeness: 'complete' } },
        { group: 'logs', size: { bytes: 50, accuracy: 'exact', completeness: 'complete' } },
        { group: 'orphaned_data', size: { bytes: 25, accuracy: 'exact', completeness: 'complete' } }
      ],
      appDataOverlapBytes: 0
    })
    listAllActiveWithDetailsMock.mockReturnValue([])
    listActivePathsMock.mockReturnValue([])
    listUnreferencedMock.mockReturnValue([])
    isClaimedByWorkspaceMock.mockReturnValue(false)
    isReleasingMock.mockReturnValue(false)
    listStorageClaimsMock.mockReturnValue([])
    inspectReleaseMock.mockResolvedValue({
      available: true,
      inUse: false,
      pluginId: 'cherry.vcs',
      risks: [],
      options: []
    })
    releaseMock.mockResolvedValue(undefined)
    getKvMock.mockReturnValue(undefined)

    service = new LocalStorageService()
  })

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true })
  })

  it('computes non-overlapping overview sizes with production layouts and marks bound or locked cloned repos as in use', async () => {
    const boundRepo = path.join(reposRoot, 'github.com', 'org', 'bound-repo')
    const unusedRepo = path.join(reposRoot, 'github.com', 'org', 'unused-repo')
    const lockedRepo = path.join(reposRoot, 'github.com', 'org', 'locked-repo')
    const deepRepo = path.join(reposRoot, 'gitlab.example', 'group', 'subgroup', 'team', 'deep-repo')
    await writeSizedFile(path.join(boundRepo, '.git', 'HEAD'), 200)
    await writeSizedFile(path.join(unusedRepo, '.git', 'HEAD'), 300)
    await writeSizedFile(path.join(lockedRepo, '.git', 'HEAD'), 400)
    await writeSizedFile(path.join(deepRepo, '.git', 'HEAD'), 50)
    await fs.writeFile(
      path.join(path.dirname(lockedRepo), `.${path.basename(lockedRepo)}.cherry-clone.lock`),
      JSON.stringify({ pid: process.pid })
    )

    const insideWorktree = path.join(worktreesRoot, 'bucket', 'wt-inside')
    const customWorktree = path.join(outsideDir, 'custom-wt')
    await writeSizedFile(path.join(insideWorktree, 'file.txt'), 150)
    await writeSizedFile(path.join(customWorktree, 'file.txt'), 250)
    await writeSizedFile(path.join(appDataDir, 'db.sqlite'), 500)
    await writeSizedFile(path.join(appDataDir, 'Files', 'orphan.bin'), 25)
    await writeSizedFile(path.join(appUserData, 'Runtime', 'models', 'model.bin'), 600)
    await writeSizedFile(path.join(appUserData, 'Runtime', 'trace', 'run.log'), 120)
    await writeSizedFile(path.join(appUserData, 'Runtime', 'misc', 'helper.bin'), 70)
    await writeSizedFile(path.join(appUserData, 'Toolchain', 'mise', 'bin'), 280)
    await writeSizedFile(path.join(appUserData, 'Toolchain', 'mise', 'cache', 'archive.tar'), 300)
    await writeSizedFile(path.join(ovmsDir, 'ovms', 'ovms.exe'), 90)
    await writeSizedFile(path.join(ovmsDir, 'ovms', 'models', 'm1', 'model.xml'), 110)

    cacheInspectWithOverlapMock.mockResolvedValue({
      results: [
        { group: 'normal_cache', size: { bytes: 420, accuracy: 'estimated', completeness: 'complete' } },
        { group: 'logs', size: { bytes: 50, accuracy: 'exact', completeness: 'complete' } },
        { group: 'orphaned_data', size: { bytes: 25, accuracy: 'exact', completeness: 'complete' } }
      ],
      appDataOverlapBytes: 25
    })

    listAllActiveWithDetailsMock.mockReturnValue([
      {
        id: 'env-1',
        name: 'inside',
        path: insideWorktree,
        workspacePath: boundRepo,
        repoRoot: null,
        commonDir: null,
        boundSessions: []
      },
      {
        id: 'env-2',
        name: 'custom',
        path: customWorktree,
        workspacePath: null,
        repoRoot: null,
        commonDir: null,
        boundSessions: []
      }
    ])
    listStorageClaimsMock.mockReturnValue([{ path: boundRepo, type: 'user' }])

    const overview = await service.inspectOverview()
    const byKey = Object.fromEntries(overview.categories.map((c) => [c.key, c.bytes]))
    expect(byKey.worktrees).toBe(400) // 150 + 250, no double counting
    expect(byKey.app_data).toBe(500) // 525 raw - 25 orphaned_data overlap
    expect(byKey.local_models).toBe(710) // 600 Runtime/models + 110 ovms/ovms/models
    expect(byKey.dependencies).toBe(440) // 280 mise/bin + 70 Runtime/misc + 90 ovms.exe (excludes trace & mise/cache)
    expect(byKey.cache_logs).toBe(495) // 420 + 50 + 25
    expect(overview.clonedRepos).toHaveLength(4)

    const repoByName = Object.fromEntries(overview.clonedRepos.map((r) => [r.name, r]))
    expect(repoByName['bound-repo'].inUse).toBe(true)
    expect(repoByName['unused-repo'].inUse).toBe(false)
    expect(repoByName['locked-repo'].hasActiveCloneLock).toBe(true)
    expect(repoByName['locked-repo'].inUse).toBe(true)
    expect(repoByName['deep-repo'].displayPath).toBe('gitlab.example/group/subgroup/team/deep-repo')
  })

  it('classifies environment statuses and detects bucket-nested orphan dirs without flagging active buckets', async () => {
    const activeWt = path.join(worktreesRoot, 'repo-bucket', 'wt-active')
    const orphanWt = path.join(worktreesRoot, 'repo-bucket', 'wt-orphan')
    const safeWt = path.join(worktreesRoot, 'other-bucket', 'wt-safe')
    const riskyWt = path.join(worktreesRoot, 'other-bucket', 'wt-risky')
    const missingWt = path.join(worktreesRoot, 'other-bucket', 'wt-missing')
    const directOrphan = path.join(worktreesRoot, 'direct-orphan')

    await writeSizedFile(path.join(activeWt, 'a.txt'), 10)
    await writeSizedFile(path.join(orphanWt, 'b.txt'), 20)
    await writeSizedFile(path.join(safeWt, 'c.txt'), 30)
    await writeSizedFile(path.join(riskyWt, 'd.txt'), 40)
    await writeSizedFile(path.join(directOrphan, '.git'), 5)

    listAllActiveWithDetailsMock.mockReturnValue([
      {
        id: 'env-active',
        name: 'active',
        branch: 'feat/active',
        path: activeWt,
        pluginId: 'cherry.vcs',
        provisionerId: 'git-worktree',
        workspaceId: 'ws-1',
        workspaceName: 'repo',
        workspacePath: '/repo',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        boundSessions: [{ id: 's-1', name: 'Live', trashed: false }]
      },
      {
        id: 'env-safe',
        name: 'safe',
        branch: 'feat/safe',
        path: safeWt,
        pluginId: 'cherry.vcs',
        provisionerId: 'git-worktree',
        workspaceId: 'ws-1',
        workspaceName: 'repo',
        workspacePath: '/repo',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        boundSessions: []
      },
      {
        id: 'env-risky',
        name: 'risky',
        branch: 'feat/risky',
        path: riskyWt,
        pluginId: 'cherry.vcs',
        provisionerId: 'git-worktree',
        workspaceId: 'ws-1',
        workspaceName: 'repo',
        workspacePath: '/repo',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        boundSessions: []
      },
      {
        id: 'env-missing',
        name: 'missing',
        branch: 'feat/missing',
        path: missingWt,
        pluginId: 'cherry.vcs',
        provisionerId: 'git-worktree',
        workspaceId: 'ws-1',
        workspaceName: 'repo',
        workspacePath: '/repo',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        boundSessions: []
      }
    ])

    inspectReleaseMock.mockImplementation((envId: string) => {
      if (envId === 'env-risky') {
        return Promise.resolve({
          available: true,
          inUse: false,
          pluginId: 'cherry.vcs',
          risks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 2 } }],
          options: []
        })
      }
      return Promise.resolve({ available: true, inUse: false, pluginId: 'cherry.vcs', risks: [], options: [] })
    })

    const snapshot = await service.listEnvironments()
    const statusById = Object.fromEntries(snapshot.environments.map((e) => [e.id, e.status]))
    expect(statusById).toEqual({
      'env-active': 'in_use',
      'env-safe': 'safe',
      'env-risky': 'risky',
      'env-missing': 'missing'
    })
    expect(snapshot.orphanDirectories.map((d) => d.path).sort()).toEqual([directOrphan, orphanWt].sort())
  })

  it('removes valid orphan directory and prunes empty parent bucket, while rejecting unsafe targets', async () => {
    const bucket = path.join(worktreesRoot, 'orphan-bucket')
    const orphan = path.join(bucket, 'stale-wt')
    await writeSizedFile(path.join(orphan, 'file.txt'), 16)

    const outsideTarget = path.join(outsideDir, 'must-stay')
    await writeSizedFile(path.join(outsideTarget, 'file.txt'), 16)
    const symlinkTarget = path.join(worktreesRoot, 'link-escape')
    await fs.symlink(outsideTarget, symlinkTarget)

    await expect(service.removeOrphanDirectory(worktreesRoot)).rejects.toMatchObject({
      code: localStorageErrorCodes.UNSAFE_TARGET
    })
    await expect(service.removeOrphanDirectory(outsideTarget)).rejects.toMatchObject({
      code: localStorageErrorCodes.UNSAFE_TARGET
    })
    await expect(service.removeOrphanDirectory(symlinkTarget)).rejects.toMatchObject({
      code: localStorageErrorCodes.UNSAFE_TARGET
    })
    await expect(service.removeOrphanDirectory(path.join(worktreesRoot, 'does-not-exist'))).rejects.toMatchObject({
      code: localStorageErrorCodes.TARGET_NOT_FOUND
    })

    // In-flight provisioning reservation blocks both discovery and removal.
    hasOverlappingReservationMock.mockImplementation((target: string) => target === orphan)
    const snapshotWithReservation = await service.listEnvironments()
    expect(snapshotWithReservation.orphanDirectories.map((d) => d.path)).not.toContain(orphan)
    hasOverlappingReservationMock.mockReturnValue(false)

    reserveEnvironmentPathMock.mockImplementationOnce(() => {
      throw new Error('Workspace storage is in use')
    })
    await expect(service.removeOrphanDirectory(orphan)).rejects.toMatchObject({
      code: localStorageErrorCodes.TARGET_IN_USE
    })

    listActivePathsMock.mockReturnValue([orphan])
    await expect(service.removeOrphanDirectory(orphan)).rejects.toMatchObject({
      code: localStorageErrorCodes.TARGET_IN_USE
    })

    listActivePathsMock.mockReturnValue([])
    const releaseReservation = vi.fn()
    reserveEnvironmentPathMock.mockReturnValueOnce(releaseReservation)
    await service.removeOrphanDirectory(orphan)
    expect(releaseReservation).toHaveBeenCalledOnce()
    await expect(fs.access(orphan)).rejects.toThrow()
    await expect(fs.access(bucket)).rejects.toThrow()
    await expect(fs.access(outsideTarget)).resolves.toBeUndefined()
  })

  it('removes unused cloned repo and prunes empty parents, while blocking in-use, locked, detached-worktree, and non-git directories', async () => {
    const ownerDir = path.join(reposRoot, 'github.com', 'org')
    const repoDir = path.join(ownerDir, 'unused-repo')
    await writeSizedFile(path.join(repoDir, '.git', 'HEAD'), 20)

    await expect(service.removeClonedRepo(ownerDir)).rejects.toMatchObject({
      code: localStorageErrorCodes.UNSAFE_TARGET
    })

    const lockPath = path.join(ownerDir, '.unused-repo.cherry-clone.lock')
    await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid }))
    await expect(service.removeClonedRepo(repoDir)).rejects.toMatchObject({
      code: localStorageErrorCodes.TARGET_IN_USE
    })
    await fs.unlink(lockPath)

    listStorageClaimsMock.mockReturnValue([{ path: repoDir, type: 'user' }])
    await expect(service.removeClonedRepo(repoDir)).rejects.toMatchObject({
      code: localStorageErrorCodes.TARGET_IN_USE
    })
    listStorageClaimsMock.mockReturnValue([])

    // Detached retained worktree with null workspaceId/workspacePath still owns repo via commonDir.
    const detachedWt = path.join(worktreesRoot, 'b', 'detached-wt')
    await fs.mkdir(detachedWt, { recursive: true })
    listAllActiveWithDetailsMock.mockReturnValue([
      {
        id: 'env-detached',
        name: 'detached',
        path: detachedWt,
        workspacePath: null,
        repoRoot: null,
        commonDir: path.join(repoDir, '.git'),
        boundSessions: []
      }
    ])
    await expect(service.removeClonedRepo(repoDir)).rejects.toMatchObject({
      code: localStorageErrorCodes.TARGET_IN_USE
    })

    // Also protect when metadata omits commonDir but `.git` pointer references the clone's worktrees dir.
    const gitWorktreeAdmin = path.join(repoDir, '.git', 'worktrees', 'detached-wt')
    await writeSizedFile(path.join(gitWorktreeAdmin, 'commondir'), 0)
    await fs.writeFile(path.join(gitWorktreeAdmin, 'commondir'), '../..\n')
    await fs.writeFile(path.join(detachedWt, '.git'), `gitdir: ${gitWorktreeAdmin}\n`)
    listAllActiveWithDetailsMock.mockReturnValue([
      {
        id: 'env-detached-pointer',
        name: 'detached-pointer',
        path: detachedWt,
        workspacePath: null,
        repoRoot: null,
        commonDir: null,
        boundSessions: []
      }
    ])
    await expect(service.removeClonedRepo(repoDir)).rejects.toMatchObject({
      code: localStorageErrorCodes.TARGET_IN_USE
    })
    listAllActiveWithDetailsMock.mockReturnValue([])

    await service.removeClonedRepo(repoDir)
    await expect(fs.access(repoDir)).rejects.toThrow()
    await expect(fs.access(ownerDir)).rejects.toThrow()
  })

  it('cleanSafeEnvironments releases only existing unreferenced risk-free environments (skips missing and risky)', async () => {
    const safePath = path.join(worktreesRoot, 'b', 'safe')
    const riskyPath = path.join(worktreesRoot, 'b', 'risky')
    const missingPath = path.join(worktreesRoot, 'b', 'missing')
    await writeSizedFile(path.join(safePath, 'f.bin'), 120)
    await writeSizedFile(path.join(riskyPath, 'f.bin'), 200)

    listUnreferencedMock.mockReturnValue([
      { id: 'env-safe', path: safePath },
      { id: 'env-risky', path: riskyPath },
      { id: 'env-missing', path: missingPath }
    ])
    inspectReleaseMock.mockImplementation((id: string) => {
      if (id === 'env-risky') {
        return Promise.resolve({
          available: true,
          inUse: false,
          pluginId: 'builtin.vcs',
          risks: [{ messageKey: 'worktree.risk.unpushed', params: { count: 1 } }],
          options: []
        })
      }
      return Promise.resolve({
        available: true,
        inUse: false,
        pluginId: 'builtin.vcs',
        risks: [],
        options: [{ id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: true }]
      })
    })

    const result = await service.cleanSafeEnvironments()
    expect(result).toEqual({ releasedCount: 1, failedCount: 0, freedBytes: 120 })
    expect(releaseMock).toHaveBeenCalledTimes(1)
    expect(releaseMock).toHaveBeenCalledWith('env-safe', {
      keepFiles: false,
      force: false,
      options: { deleteBranch: true }
    })
  })

  it('uses configured worktree.rootDir only from builtin.vcs while keeping orphan scanning inside the default root', async () => {
    const customRoot = path.join(outsideDir, 'custom-worktrees')
    const userFolder = path.join(customRoot, 'not-an-orphan')
    const defaultOrphan = path.join(worktreesRoot, 'default-orphan')
    await writeSizedFile(path.join(userFolder, 'notes.txt'), 32)
    await writeSizedFile(path.join(defaultOrphan, 'stale.txt'), 16)
    getKvMock.mockImplementation((pluginId: string, key: string) =>
      pluginId === 'builtin.vcs' && key === 'settings.worktree.rootDir' ? { value: customRoot } : undefined
    )

    const snapshot = await service.listEnvironments()
    expect(snapshot.worktreesRoot).toBe(customRoot)
    expect(snapshot.orphanDirectories.map((d) => d.path)).toEqual([defaultOrphan])

    const overview = await service.inspectOverview()
    expect(overview.paths.worktreesRoot).toBe(customRoot)
  })

  it('sweepExpiredEnvironments returns zeros and skips DB queries when retentionDays <= 0', async () => {
    expect(await service.sweepExpiredEnvironments(0)).toEqual({
      releasedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      freedBytes: 0
    })
    expect(await service.sweepExpiredEnvironments(-7)).toEqual({
      releasedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      freedBytes: 0
    })
    expect(listUnreferencedMock).not.toHaveBeenCalled()
    expect(releaseMock).not.toHaveBeenCalled()
  })

  it('sweepExpiredEnvironments releases only old risk-free unreferenced environments and continues on error', async () => {
    const now = Date.UTC(2026, 11, 21, 0, 0, 0)
    const oldDate = new Date(now - 20 * 24 * 60 * 60 * 1000)
    const recentDate = new Date(now - 2 * 24 * 60 * 60 * 1000)
    const oldIso = oldDate.toISOString()

    const expiredSafePath = path.join(worktreesRoot, 'b', 'expired-safe')
    const recentMtimePath = path.join(worktreesRoot, 'b', 'recent-mtime')
    const expiredRiskyPath = path.join(worktreesRoot, 'b', 'expired-risky')
    const expiredInUsePath = path.join(worktreesRoot, 'b', 'expired-in-use')
    const expiredUnavailablePath = path.join(worktreesRoot, 'b', 'expired-unavailable')
    const expiredFailPath = path.join(worktreesRoot, 'b', 'expired-fail')
    const realTargetPath = path.join(outsideDir, 'symlink-real')
    const symlinkPath = path.join(worktreesRoot, 'b', 'expired-symlink')

    await writeSizedFile(path.join(expiredSafePath, 'a.bin'), 120)
    await writeSizedFile(path.join(recentMtimePath, 'b.bin'), 80)
    await writeSizedFile(path.join(expiredRiskyPath, 'c.bin'), 90)
    await writeSizedFile(path.join(expiredInUsePath, 'd.bin'), 50)
    await writeSizedFile(path.join(expiredUnavailablePath, 'e.bin'), 60)
    await writeSizedFile(path.join(expiredFailPath, 'f.bin'), 70)
    await writeSizedFile(path.join(realTargetPath, 'g.bin'), 40)
    await fs.symlink(realTargetPath, symlinkPath)

    await Promise.all([
      fs.utimes(path.join(expiredSafePath, 'a.bin'), oldDate, oldDate),
      fs.utimes(expiredSafePath, oldDate, oldDate),
      fs.utimes(path.join(recentMtimePath, 'b.bin'), recentDate, recentDate),
      fs.utimes(recentMtimePath, recentDate, recentDate),
      fs.utimes(path.join(expiredRiskyPath, 'c.bin'), oldDate, oldDate),
      fs.utimes(expiredRiskyPath, oldDate, oldDate),
      fs.utimes(path.join(expiredInUsePath, 'd.bin'), oldDate, oldDate),
      fs.utimes(expiredInUsePath, oldDate, oldDate),
      fs.utimes(path.join(expiredUnavailablePath, 'e.bin'), oldDate, oldDate),
      fs.utimes(expiredUnavailablePath, oldDate, oldDate),
      fs.utimes(path.join(expiredFailPath, 'f.bin'), oldDate, oldDate),
      fs.utimes(expiredFailPath, oldDate, oldDate)
    ])

    // Nested recently modified ignored file with old checkout root mtime must still skip auto-release.
    const nestedEnvPath = path.join(worktreesRoot, 'b', 'expired-nested-env')
    await writeSizedFile(path.join(nestedEnvPath, 'sub', '.env'), 32)
    await fs.utimes(path.join(nestedEnvPath, 'sub', '.env'), recentDate, recentDate)
    await fs.utimes(path.join(nestedEnvPath, 'sub'), oldDate, oldDate)
    await fs.utimes(nestedEnvPath, oldDate, oldDate)

    const missingPath = path.join(worktreesRoot, 'b', 'expired-missing')

    listUnreferencedMock.mockReturnValue([
      { id: 'env-safe', path: expiredSafePath, createdAt: oldIso, updatedAt: oldIso },
      { id: 'env-recent-mtime', path: recentMtimePath, createdAt: oldIso, updatedAt: oldIso },
      { id: 'env-nested-env', path: nestedEnvPath, createdAt: oldIso, updatedAt: oldIso },
      { id: 'env-missing', path: missingPath, createdAt: oldIso, updatedAt: oldIso },
      { id: 'env-risky', path: expiredRiskyPath, createdAt: oldIso, updatedAt: oldIso },
      { id: 'env-in-use', path: expiredInUsePath, createdAt: oldIso, updatedAt: oldIso },
      { id: 'env-unavailable', path: expiredUnavailablePath, createdAt: oldIso, updatedAt: oldIso },
      { id: 'env-symlink', path: symlinkPath, createdAt: oldIso, updatedAt: oldIso },
      { id: 'env-fail', path: expiredFailPath, createdAt: oldIso, updatedAt: oldIso }
    ])

    inspectReleaseMock.mockImplementation((id: string) => {
      if (id === 'env-risky') {
        return Promise.resolve({
          available: true,
          inUse: false,
          pluginId: 'builtin.vcs',
          risks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 1 } }],
          options: []
        })
      }
      if (id === 'env-in-use') {
        return Promise.resolve({
          available: true,
          inUse: true,
          pluginId: 'builtin.vcs',
          risks: [],
          options: []
        })
      }
      if (id === 'env-unavailable') {
        return Promise.resolve({
          available: false,
          inUse: false,
          pluginId: 'builtin.vcs',
          risks: [],
          options: []
        })
      }
      return Promise.resolve({
        available: true,
        inUse: false,
        pluginId: 'builtin.vcs',
        risks: [],
        options: [{ id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: true }]
      })
    })
    releaseMock.mockImplementation((id: string) => {
      if (id === 'env-fail') return Promise.reject(new Error('git remove failed'))
      return Promise.resolve(undefined)
    })

    const result = await service.sweepExpiredEnvironments(14, now)
    expect(result).toEqual({
      releasedCount: 1,
      skippedCount: 7,
      failedCount: 1,
      freedBytes: 120
    })
    expect(releaseMock).toHaveBeenCalledTimes(2)
    expect(releaseMock).toHaveBeenCalledWith('env-safe', {
      keepFiles: false,
      force: false,
      options: { deleteBranch: true }
    })
  })
})
