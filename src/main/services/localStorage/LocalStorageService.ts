import fs from 'node:fs/promises'
import path from 'node:path'

import { Mutex } from 'async-mutex'

import { application } from '@application'
import {
  agentWorkspaceEnvironmentService,
  type AgentWorkspaceEnvironmentDetail,
  containsResolvedPath,
  resolvePathVariantsSafe,
  type SafePathVariants
} from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { loggerService } from '@logger'
import { workspaceEnvironmentService } from '@main/ai/agents/WorkspaceEnvironmentService'
import { cacheCleanupService, isNodeError, measurePaths } from '@main/services/cacheCleanup'
import { isSameOrInside } from '@main/utils/file'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type {
  LocalStorageCategoryUsage,
  LocalStorageCleanSafeResult,
  LocalStorageClonedRepo,
  LocalStorageCompleteness,
  LocalStorageEnvironmentsSnapshot,
  LocalStorageEnvironmentStatus,
  LocalStorageManagedEnvironment,
  LocalStorageOrphanDirectory,
  LocalStorageOverview
} from '@shared/types/localStorage'

const logger = loggerService.withContext('LocalStorageService')

const CLONE_LOCK_STALE_GRACE_MS = 5_000
const REPO_SCAN_MAX_DEPTH = 4
const ENV_INSPECT_CONCURRENCY = 4
const MS_PER_DAY = 24 * 60 * 60 * 1000
const VCS_PLUGIN_ID = 'cherry.vcs'
const VCS_WORKTREE_ROOT_SETTING_KEY = 'settings.worktree.rootDir'

export interface LocalStorageSweepExpiredResult {
  readonly releasedCount: number
  readonly skippedCount: number
  readonly failedCount: number
  readonly freedBytes: number
}

function resolveActiveWorktreesRoot(): { defaultRoot: string; activeRoot: string } {
  const defaultRoot = application.getPath('feature.plugins.user_assets.worktrees')
  try {
    const raw = pluginStorageService.getKv<unknown>(VCS_PLUGIN_ID, VCS_WORKTREE_ROOT_SETTING_KEY)?.value
    if (typeof raw !== 'string') return { defaultRoot, activeRoot: defaultRoot }
    const trimmed = raw.trim()
    if (!trimmed) return { defaultRoot, activeRoot: defaultRoot }
    const home = application.getPath('sys.home')
    const expanded =
      trimmed === '~'
        ? home
        : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
          ? path.join(home, trimmed.slice(2))
          : trimmed
    const resolved = path.resolve(expanded)
    if (path.parse(resolved).root === resolved) return { defaultRoot, activeRoot: defaultRoot }
    return { defaultRoot, activeRoot: resolved }
  } catch {
    return { defaultRoot, activeRoot: defaultRoot }
  }
}

function isStrictlyInside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

async function resolveCanonicalSafe(targetPath: string): Promise<string | null> {
  try {
    return await fs.realpath(targetPath)
  } catch {
    return null
  }
}

async function hasSymlinkSegmentBetween(root: string, target: string): Promise<boolean> {
  const resolvedRoot = path.resolve(root)
  const resolvedTarget = path.resolve(target)
  const relative = path.relative(resolvedRoot, resolvedTarget)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return true
  }
  let current = resolvedRoot
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment)
    try {
      const stats = await fs.lstat(current)
      if (stats.isSymbolicLink()) return true
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return false
      return true
    }
  }
  return false
}

async function pathContainsActiveUserData(targetPath: string): Promise<boolean> {
  const activeUserData = application.getPath('app.userdata')
  if (isSameOrInside(activeUserData, targetPath)) return true
  const [realTarget, realUserData] = await Promise.all([
    resolveCanonicalSafe(targetPath),
    resolveCanonicalSafe(activeUserData)
  ])
  if (!realTarget || !realUserData) return true
  return isSameOrInside(realUserData, realTarget)
}

async function pruneEmptyParents(startDir: string, stopAtRoot: string): Promise<void> {
  const resolvedRoot = path.resolve(stopAtRoot)
  let current = path.resolve(startDir)
  while (isStrictlyInside(resolvedRoot, current)) {
    try {
      await fs.rmdir(current)
    } catch {
      return
    }
    current = path.dirname(current)
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export async function hasActiveCloneLock(repoDir: string): Promise<boolean> {
  const lockPath = path.join(path.dirname(repoDir), `.${path.basename(repoDir)}.cherry-clone.lock`)
  let stats
  try {
    stats = await fs.lstat(lockPath)
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return false
    return true
  }
  if (stats.isSymbolicLink() || !stats.isFile()) return true
  try {
    const raw = await fs.readFile(lockPath, 'utf8')
    const parsed = JSON.parse(raw) as { readonly pid?: unknown }
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return isPidAlive(parsed.pid)
    }
  } catch {
    // Fall through to mtime grace window when lock file is still flushing or corrupt.
  }
  return Date.now() - stats.mtimeMs < CLONE_LOCK_STALE_GRACE_MS
}

async function hasGitMarker(dirPath: string): Promise<boolean> {
  try {
    await fs.lstat(path.join(dirPath, '.git'))
    return true
  } catch {
    return false
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const results: R[] = new Array(items.length)
  let nextIndex = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++
      results[index] = await worker(items[index])
    }
  })
  await Promise.all(runners)
  return results
}

function toCategoryUsage(
  key: LocalStorageCategoryUsage['key'],
  bytes: number,
  issueCount: number
): LocalStorageCategoryUsage {
  const partial = issueCount > 0
  return {
    key,
    bytes: partial && bytes === 0 ? null : bytes,
    completeness: partial ? 'partial' : 'complete'
  }
}

function overlapsAny(candidate: SafePathVariants, targets: readonly SafePathVariants[]): boolean {
  return targets.some((target) => containsResolvedPath(candidate, target) || containsResolvedPath(target, candidate))
}

function isContainedInAny(candidate: SafePathVariants, containers: readonly SafePathVariants[]): boolean {
  return containers.some((container) => containsResolvedPath(container, candidate))
}

function containsAny(container: SafePathVariants, candidates: readonly SafePathVariants[]): boolean {
  return candidates.some((candidate) => containsResolvedPath(container, candidate))
}

async function scanClonedRepoDirs(reposRoot: string): Promise<string[]> {
  let rootStats
  try {
    rootStats = await fs.lstat(reposRoot)
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return []
    logger.warn('Failed to inspect repos root', { reposRoot, error })
    return []
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return []

  const repos: string[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > REPO_SCAN_MAX_DEPTH) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      logger.warn('Failed to read repos directory', { dir, error })
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const fullPath = path.join(dir, entry.name)
      if (await hasGitMarker(fullPath)) {
        repos.push(fullPath)
      } else {
        await walk(fullPath, depth + 1)
      }
    }
  }
  await walk(reposRoot, 1)
  return repos.sort((a, b) => a.localeCompare(b))
}

async function scanOrphanWorktreeDirs(
  worktreesRoot: string,
  exclusions: readonly SafePathVariants[]
): Promise<string[]> {
  let rootStats
  try {
    rootStats = await fs.lstat(worktreesRoot)
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return []
    logger.warn('Failed to inspect worktrees root', { worktreesRoot, error })
    return []
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return []

  let topEntries
  try {
    topEntries = await fs.readdir(worktreesRoot, { withFileTypes: true })
  } catch (error) {
    logger.warn('Failed to read worktrees root', { worktreesRoot, error })
    return []
  }

  const orphans: string[] = []
  for (const entry of topEntries) {
    if (entry.name.startsWith('.') || !entry.isDirectory() || entry.isSymbolicLink()) continue
    const level1Path = path.join(worktreesRoot, entry.name)
    const level1Variants = resolvePathVariantsSafe(level1Path)
    if (!level1Variants.canonical) continue
    if (isContainedInAny(level1Variants, exclusions)) continue

    if (containsAny(level1Variants, exclusions)) {
      // Repo bucket holds at least one tracked worktree or workspace; inspect its child directories.
      let childEntries
      try {
        childEntries = await fs.readdir(level1Path, { withFileTypes: true })
      } catch (error) {
        logger.warn('Failed to read worktree bucket directory', { level1Path, error })
        continue
      }
      for (const child of childEntries) {
        if (child.name.startsWith('.') || !child.isDirectory() || child.isSymbolicLink()) continue
        const level2Path = path.join(level1Path, child.name)
        const level2Variants = resolvePathVariantsSafe(level2Path)
        if (!level2Variants.canonical) continue
        if (!overlapsAny(level2Variants, exclusions)) {
          orphans.push(level2Path)
        }
      }
      continue
    }

    if (await hasGitMarker(level1Path)) {
      orphans.push(level1Path)
      continue
    }

    let childEntries
    try {
      childEntries = await fs.readdir(level1Path, { withFileTypes: true })
    } catch (error) {
      logger.warn('Failed to inspect untracked worktree directory', { level1Path, error })
      continue
    }
    const subdirs = childEntries.filter(
      (child) => !child.name.startsWith('.') && child.isDirectory() && !child.isSymbolicLink()
    )
    if (subdirs.length === 0) {
      orphans.push(level1Path)
    } else {
      for (const child of subdirs) {
        const level2Path = path.join(level1Path, child.name)
        const level2Variants = resolvePathVariantsSafe(level2Path)
        if (level2Variants.canonical && !overlapsAny(level2Variants, exclusions)) {
          orphans.push(level2Path)
        }
      }
    }
  }
  return orphans.sort((a, b) => a.localeCompare(b))
}

async function assertRemovableManagedChild(root: string, targetPath: string, label: string): Promise<string> {
  let rootStats
  try {
    rootStats = await fs.lstat(root)
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) {
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `${label} root does not exist`)
    }
    throw error
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `${label} root is not a valid directory`)
  }

  const resolvedRoot = path.resolve(root)
  const resolvedTarget = path.resolve(targetPath)
  if (!isStrictlyInside(resolvedRoot, resolvedTarget)) {
    throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Refusing to remove path outside ${label} root`)
  }
  if (await hasSymlinkSegmentBetween(resolvedRoot, resolvedTarget)) {
    throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Refusing to remove symlinked path inside ${label} root`)
  }

  let targetStats
  try {
    targetStats = await fs.lstat(resolvedTarget)
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) {
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Target ${label} directory no longer exists`)
    }
    throw error
  }
  if (targetStats.isSymbolicLink() || !targetStats.isDirectory()) {
    throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Target ${label} path is not a directory`)
  }

  const [canonicalRoot, canonicalTarget] = await Promise.all([
    resolveCanonicalSafe(resolvedRoot),
    resolveCanonicalSafe(resolvedTarget)
  ])
  if (!canonicalRoot || !canonicalTarget || !isStrictlyInside(canonicalRoot, canonicalTarget)) {
    throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Target ${label} path escapes managed root`)
  }
  if (await pathContainsActiveUserData(resolvedTarget)) {
    throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Refusing to remove directory containing active userData`)
  }
  return resolvedTarget
}

async function listRuntimeNonModelTargets(
  runtimeDir: string
): Promise<{ targets: Array<{ item: string; path: string }>; issueCount: number }> {
  let entries: string[]
  try {
    entries = await fs.readdir(runtimeDir)
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return { targets: [], issueCount: 0 }
    logger.warn('Failed to read Runtime directory', { runtimeDir, error })
    return { targets: [], issueCount: 1 }
  }
  return {
    targets: entries
      .filter((name) => name !== 'models')
      .map((name) => ({ item: `runtime:${name}`, path: path.join(runtimeDir, name) })),
    issueCount: 0
  }
}

export class LocalStorageService {
  private readonly cleanupMutex = new Mutex()

  async inspectOverview(): Promise<LocalStorageOverview> {
    const appUserData = application.getPath('app.userdata')
    const appDataDir = application.getPath('app.userdata.data')
    const homePath = application.getPath('sys.home')
    const { defaultRoot: defaultWorktreesRoot, activeRoot: activeWorktreesRoot } = resolveActiveWorktreesRoot()
    const reposRoot = application.getPath('feature.plugins.user_assets.repos')
    const ovmsDir = application.getPath('feature.ovms')
    const runtimeDir = path.join(appUserData, 'Runtime')
    const runtimeModelsDir = path.join(runtimeDir, 'models')
    const toolchainDir = path.join(appUserData, 'Toolchain')

    const activeEnvs = agentWorkspaceEnvironmentService.listAllActiveWithDetails()
    const workspaces = agentWorkspaceService.listStorageClaims()
    const defaultWorktreesRootVariants = resolvePathVariantsSafe(defaultWorktreesRoot)

    const worktreeTargets = [{ item: 'worktrees_root', path: defaultWorktreesRoot }]
    for (const env of activeEnvs) {
      const envVariants = resolvePathVariantsSafe(env.path)
      if (!envVariants.canonical || !containsResolvedPath(defaultWorktreesRootVariants, envVariants)) {
        worktreeTargets.push({ item: `worktree:${env.id}`, path: env.path })
      }
    }

    const diskPromise = application
      .get('StorageMonitorService')
      .refreshHealth()
      .then((health) => ({
        freeBytes: health.checkedAt > 0 ? health.freeBytes : null,
        totalBytes: health.checkedAt > 0 ? health.totalBytes : null
      }))
      .catch((error: unknown) => {
        logger.warn('Failed to refresh disk space health', { error })
        return { freeBytes: null, totalBytes: null }
      })

    const runtimeOther = await listRuntimeNonModelTargets(runtimeDir)

    const [
      disk,
      worktreesMeasure,
      reposMeasure,
      repoDirs,
      appDataMeasure,
      localModelsMeasure,
      dependenciesMeasure,
      cacheInspection
    ] = await Promise.all([
      diskPromise,
      measurePaths(worktreeTargets),
      measurePaths([{ item: 'repos_root', path: reposRoot }]),
      scanClonedRepoDirs(reposRoot),
      measurePaths([{ item: 'app_data', path: appDataDir }]),
      measurePaths([
        { item: 'runtime_models', path: runtimeModelsDir },
        { item: 'ovms', path: ovmsDir }
      ]),
      measurePaths([{ item: 'toolchain', path: toolchainDir }, ...runtimeOther.targets]),
      cacheCleanupService.inspect(['normal_cache', 'logs', 'orphaned_data'])
    ])

    const workspaceVariants = workspaces.map((ws) => resolvePathVariantsSafe(ws.path))
    const envParentVariants = activeEnvs
      .map((env) => env.workspacePath)
      .filter((p): p is string => Boolean(p))
      .map((p) => resolvePathVariantsSafe(p))
    const envPathVariants = activeEnvs.map((env) => resolvePathVariantsSafe(env.path))

    const clonedRepos: LocalStorageClonedRepo[] = await mapWithConcurrency(
      repoDirs,
      ENV_INSPECT_CONCURRENCY,
      async (repoPath) => {
        const [measure, lockActive] = await Promise.all([
          measurePaths([{ item: `repo:${repoPath}`, path: repoPath }]),
          hasActiveCloneLock(repoPath)
        ])
        const repoVariants = resolvePathVariantsSafe(repoPath)
        const boundWorkspaceCount = workspaceVariants.filter(
          (ws) => containsResolvedPath(repoVariants, ws) || containsResolvedPath(ws, repoVariants)
        ).length
        const boundEnvironmentCount =
          envPathVariants.filter(
            (env) => containsResolvedPath(repoVariants, env) || containsResolvedPath(env, repoVariants)
          ).length +
          envParentVariants.filter(
            (parent) => containsResolvedPath(repoVariants, parent) || containsResolvedPath(parent, repoVariants)
          ).length
        const sizeCompleteness: LocalStorageCompleteness = measure.issues.length > 0 ? 'partial' : 'complete'
        const displayPath = path.relative(reposRoot, repoPath).replace(/\\/g, '/')
        return {
          name: path.basename(repoPath),
          displayPath,
          path: repoPath,
          sizeBytes: sizeCompleteness === 'partial' && measure.bytes === 0 ? null : measure.bytes,
          sizeCompleteness,
          hasActiveCloneLock: lockActive,
          boundWorkspaceCount,
          boundEnvironmentCount,
          inUse: boundWorkspaceCount > 0 || boundEnvironmentCount > 0 || lockActive
        }
      }
    )

    let cacheBytes = 0
    let cacheIssueCount = 0
    for (const entry of cacheInspection.results) {
      if (entry.size.bytes === null || entry.size.completeness === 'partial') cacheIssueCount += 1
      if (entry.size.bytes !== null) cacheBytes += entry.size.bytes
    }

    const categories: LocalStorageCategoryUsage[] = [
      toCategoryUsage('worktrees', worktreesMeasure.bytes, worktreesMeasure.issues.length),
      toCategoryUsage('repos', reposMeasure.bytes, reposMeasure.issues.length),
      toCategoryUsage('app_data', appDataMeasure.bytes, appDataMeasure.issues.length),
      toCategoryUsage('local_models', localModelsMeasure.bytes, localModelsMeasure.issues.length),
      toCategoryUsage(
        'dependencies',
        dependenciesMeasure.bytes,
        dependenciesMeasure.issues.length + runtimeOther.issueCount
      ),
      toCategoryUsage('cache_logs', cacheBytes, cacheIssueCount)
    ]

    const totalBytes = categories.reduce((sum, category) => sum + (category.bytes ?? 0), 0)
    const completeness: LocalStorageCompleteness = categories.some((category) => category.completeness === 'partial')
      ? 'partial'
      : 'complete'

    return {
      disk,
      categories,
      totalBytes,
      completeness,
      paths: {
        appDataPath: appUserData,
        worktreesRoot: activeWorktreesRoot,
        reposRoot,
        homePath
      },
      clonedRepos
    }
  }

  async listEnvironments(): Promise<LocalStorageEnvironmentsSnapshot> {
    const { defaultRoot: defaultWorktreesRoot, activeRoot: activeWorktreesRoot } = resolveActiveWorktreesRoot()
    const details = agentWorkspaceEnvironmentService.listAllActiveWithDetails()
    const workspaces = agentWorkspaceService.listStorageClaims()

    const environments = await mapWithConcurrency(details, ENV_INSPECT_CONCURRENCY, (env) =>
      this.inspectSingleEnvironment(env)
    )

    const exclusions: SafePathVariants[] = [
      ...details.map((env) => resolvePathVariantsSafe(env.path)),
      ...workspaces.map((ws) => resolvePathVariantsSafe(ws.path))
    ]
    // Keep orphan scanning scoped to the Cherry-owned default root, never arbitrary user-selected dirs.
    const orphanPaths = await scanOrphanWorktreeDirs(defaultWorktreesRoot, exclusions)
    const orphanDirectories: LocalStorageOrphanDirectory[] = await mapWithConcurrency(
      orphanPaths,
      ENV_INSPECT_CONCURRENCY,
      async (orphanPath) => {
        const [measure, stats] = await Promise.all([
          measurePaths([{ item: `orphan:${orphanPath}`, path: orphanPath }]),
          fs.lstat(orphanPath).catch(() => null)
        ])
        const sizeCompleteness: LocalStorageCompleteness = measure.issues.length > 0 ? 'partial' : 'complete'
        return {
          name: path.basename(orphanPath),
          path: orphanPath,
          sizeBytes: sizeCompleteness === 'partial' && measure.bytes === 0 ? null : measure.bytes,
          sizeCompleteness,
          updatedAt: stats ? new Date(stats.mtimeMs).toISOString() : new Date(0).toISOString()
        }
      }
    )

    return {
      worktreesRoot: activeWorktreesRoot,
      environments,
      orphanDirectories
    }
  }

  private async inspectSingleEnvironment(
    env: AgentWorkspaceEnvironmentDetail
  ): Promise<LocalStorageManagedEnvironment> {
    let pathStatus: 'exists' | 'missing' | 'inaccessible' = 'exists'
    let sizeBytes: number | null = 0
    let sizeCompleteness: LocalStorageCompleteness = 'complete'

    try {
      const stats = await fs.lstat(env.path)
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        pathStatus = 'inaccessible'
        sizeBytes = null
        sizeCompleteness = 'partial'
      } else {
        const measure = await measurePaths([{ item: env.id, path: env.path }])
        sizeCompleteness = measure.issues.length > 0 ? 'partial' : 'complete'
        sizeBytes = sizeCompleteness === 'partial' && measure.bytes === 0 ? null : measure.bytes
      }
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) {
        pathStatus = 'missing'
        sizeBytes = 0
        sizeCompleteness = 'complete'
      } else {
        pathStatus = 'inaccessible'
        sizeBytes = null
        sizeCompleteness = 'partial'
      }
    }

    const claimedByWorkspace = agentWorkspaceEnvironmentService.isClaimedByWorkspace(env.path)
    const inUse =
      env.boundSessions.length > 0 || claimedByWorkspace || agentWorkspaceEnvironmentService.isReleasing(env.id)

    let releaseAvailable = false
    let risks: LocalStorageManagedEnvironment['risks'] = []
    let releaseOptions: LocalStorageManagedEnvironment['releaseOptions'] = []

    if (!inUse && pathStatus === 'exists') {
      try {
        const inspection = await workspaceEnvironmentService.inspectRelease(env.id)
        releaseAvailable = inspection.available
        risks = inspection.risks
        releaseOptions = inspection.options
      } catch (error) {
        logger.warn(`Failed to inspect release status for environment ${env.id}`, { error })
        releaseAvailable = false
      }
    }

    let status: LocalStorageEnvironmentStatus
    if (inUse) status = 'in_use'
    else if (pathStatus === 'missing') status = 'missing'
    else if (pathStatus === 'inaccessible') status = 'inaccessible'
    else if (!releaseAvailable) status = 'unavailable'
    else if (risks.length > 0) status = 'risky'
    else status = 'safe'

    return {
      id: env.id,
      name: env.name,
      branch: env.branch,
      path: env.path,
      pluginId: env.pluginId,
      provisionerId: env.provisionerId,
      workspaceId: env.workspaceId,
      workspaceName: env.workspaceName,
      workspacePath: env.workspacePath,
      createdAt: env.createdAt,
      updatedAt: env.updatedAt,
      pathStatus,
      sizeBytes,
      sizeCompleteness,
      inUse,
      claimedByWorkspace,
      boundSessions: env.boundSessions,
      status,
      releaseAvailable,
      risks,
      releaseOptions
    }
  }

  cleanSafeEnvironments(): Promise<LocalStorageCleanSafeResult> {
    return this.cleanupMutex.runExclusive(async () => {
      const candidates = agentWorkspaceEnvironmentService.listUnreferenced()
      let releasedCount = 0
      let failedCount = 0
      let freedBytes = 0

      for (const env of candidates) {
        try {
          const inspection = await workspaceEnvironmentService.inspectRelease(env.id)
          if (!inspection.available || inspection.inUse || inspection.risks.length > 0) continue

          const measure = await measurePaths([{ item: env.id, path: env.path }]).catch(() => ({
            bytes: 0,
            issues: []
          }))
          const options = Object.fromEntries(inspection.options.map((option) => [option.id, option.defaultChecked]))
          await workspaceEnvironmentService.release(env.id, {
            keepFiles: false,
            force: false,
            options
          })
          releasedCount += 1
          freedBytes += measure.bytes
        } catch (error) {
          failedCount += 1
          logger.warn(`Failed to clean safe workspace environment ${env.id}`, { error })
        }
      }

      return { releasedCount, failedCount, freedBytes }
    })
  }

  sweepExpiredEnvironments(retentionDays: number, now = Date.now()): Promise<LocalStorageSweepExpiredResult> {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
      return Promise.resolve({ releasedCount: 0, skippedCount: 0, failedCount: 0, freedBytes: 0 })
    }
    return this.cleanupMutex.runExclusive(async () => {
      const cutoffMs = now - retentionDays * MS_PER_DAY
      const candidates = agentWorkspaceEnvironmentService.listUnreferenced()
      let releasedCount = 0
      let skippedCount = 0
      let failedCount = 0
      let freedBytes = 0

      for (const env of candidates) {
        const createdMs = Date.parse(env.createdAt)
        const updatedMs = Date.parse(env.updatedAt)
        let lastActivityMs = Math.max(
          Number.isFinite(createdMs) ? createdMs : 0,
          Number.isFinite(updatedMs) ? updatedMs : 0
        )

        try {
          const stats = await fs.lstat(env.path)
          if (stats.isSymbolicLink() || !stats.isDirectory()) {
            skippedCount += 1
            continue
          }
          // Include directory mtime so local edits prevent releasing an otherwise old DB row.
          lastActivityMs = Math.max(lastActivityMs, stats.mtimeMs)
        } catch (error) {
          if (!isNodeError(error, 'ENOENT')) {
            skippedCount += 1
            continue
          }
        }

        if (lastActivityMs <= 0 || lastActivityMs > cutoffMs) {
          skippedCount += 1
          continue
        }

        try {
          const inspection = await workspaceEnvironmentService.inspectRelease(env.id)
          if (!inspection.available || inspection.inUse || inspection.risks.length > 0) {
            skippedCount += 1
            continue
          }

          const measure = await measurePaths([{ item: env.id, path: env.path }]).catch(() => ({
            bytes: 0,
            issues: []
          }))
          const options = Object.fromEntries(inspection.options.map((option) => [option.id, option.defaultChecked]))
          await workspaceEnvironmentService.release(env.id, {
            keepFiles: false,
            force: false,
            options
          })
          releasedCount += 1
          freedBytes += measure.bytes
        } catch (error) {
          failedCount += 1
          logger.warn(`Failed to auto-release expired workspace environment ${env.id}`, { error })
        }
      }

      return { releasedCount, skippedCount, failedCount, freedBytes }
    })
  }

  removeOrphanDirectory(targetPath: string): Promise<void> {
    return this.cleanupMutex.runExclusive(async () => {
      const worktreesRoot = application.getPath('feature.plugins.user_assets.worktrees')
      const safeTarget = await assertRemovableManagedChild(worktreesRoot, targetPath, 'worktrees')
      const targetVariants = resolvePathVariantsSafe(safeTarget)
      if (!targetVariants.canonical) {
        throw new IpcError(IpcErrorCode.VALIDATION_FAILED, 'Cannot safely canonicalize target worktree path')
      }

      const activePaths = agentWorkspaceEnvironmentService.listActivePaths()
      const workspacePaths = agentWorkspaceService.listStorageClaims().map((ws) => ws.path)
      const protectedVariants = [...activePaths, ...workspacePaths].map((p) => resolvePathVariantsSafe(p))
      if (overlapsAny(targetVariants, protectedVariants)) {
        throw new IpcError(
          IpcErrorCode.VALIDATION_FAILED,
          'Refusing to remove a tracked or workspace-claimed directory'
        )
      }

      await fs.rm(safeTarget, { recursive: true, force: false })
      await pruneEmptyParents(path.dirname(safeTarget), worktreesRoot)
      logger.info('Removed orphan worktree directory', { path: safeTarget })
    })
  }

  removeClonedRepo(targetPath: string): Promise<void> {
    return this.cleanupMutex.runExclusive(async () => {
      const reposRoot = application.getPath('feature.plugins.user_assets.repos')
      const safeTarget = await assertRemovableManagedChild(reposRoot, targetPath, 'repos')
      if (!(await hasGitMarker(safeTarget))) {
        throw new IpcError(IpcErrorCode.VALIDATION_FAILED, 'Target directory is not a Git repository')
      }
      if (await hasActiveCloneLock(safeTarget)) {
        throw new IpcError(IpcErrorCode.VALIDATION_FAILED, 'Repository is currently being cloned')
      }

      const targetVariants = resolvePathVariantsSafe(safeTarget)
      if (!targetVariants.canonical) {
        throw new IpcError(IpcErrorCode.VALIDATION_FAILED, 'Cannot safely canonicalize target repository path')
      }
      const workspaces = agentWorkspaceService.listStorageClaims()
      const activeEnvs = agentWorkspaceEnvironmentService.listAllActiveWithDetails()
      const protectedVariants = [
        ...workspaces.map((ws) => ws.path),
        ...activeEnvs.map((env) => env.path),
        ...activeEnvs.map((env) => env.workspacePath).filter((p): p is string => Boolean(p))
      ].map((p) => resolvePathVariantsSafe(p))

      if (overlapsAny(targetVariants, protectedVariants)) {
        throw new IpcError(
          IpcErrorCode.VALIDATION_FAILED,
          'Refusing to remove a repository referenced by a workspace or active environment'
        )
      }

      await fs.rm(safeTarget, { recursive: true, force: false })
      await pruneEmptyParents(path.dirname(safeTarget), reposRoot)
      logger.info('Removed unused cloned repository', { path: safeTarget })
    })
  }
}

export const localStorageService = new LocalStorageService()
