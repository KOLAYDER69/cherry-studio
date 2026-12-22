import fs from 'node:fs/promises'
import path from 'node:path'

import { Mutex } from 'async-mutex'

import { application } from '@application'
import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import {
  type AgentWorkspaceStorageProvider,
  agentWorkspaceStorageProviderToken
} from '@cherrystudio/plugin-sdk/server/agent'
import {
  agentWorkspaceEnvironmentService,
  type AgentWorkspaceEnvironmentDetail,
  containsResolvedPath,
  resolvePathVariantsSafe
} from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { loggerService } from '@logger'
import { workspaceEnvironmentService } from '@main/ai/agents/WorkspaceEnvironmentService'
import { cacheCleanupService, isNodeError, measurePaths } from '@main/services/cacheCleanup'
import { isSameOrInside } from '@main/utils/file'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { localStorageErrorCodes } from '@shared/ipc/errors/localStorage'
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

const ENV_INSPECT_CONCURRENCY = 4
const MS_PER_DAY = 24 * 60 * 60 * 1000
const MAX_ACTIVITY_SCAN_ENTRIES = 25_000

export interface LocalStorageSweepExpiredResult {
  readonly releasedCount: number
  readonly skippedCount: number
  readonly failedCount: number
  readonly freedBytes: number
}

function mapPluginStorageError(error: unknown): never {
  if (error instanceof PluginError) {
    if (error.code === PluginErrorCode.NOT_FOUND) {
      throw new IpcError(localStorageErrorCodes.TARGET_NOT_FOUND, error.message)
    }
    if (error.code === PluginErrorCode.CONFLICT) {
      throw new IpcError(localStorageErrorCodes.TARGET_IN_USE, error.message)
    }
    if (error.code === PluginErrorCode.INVALID_ARGUMENT) {
      throw new IpcError(localStorageErrorCodes.UNSAFE_TARGET, error.message)
    }
  }
  throw error
}

async function resolveCanonicalSafe(targetPath: string): Promise<string | null> {
  try {
    return await fs.realpath(targetPath)
  } catch {
    return null
  }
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

async function inspectEnvironmentPathStatus(targetPath: string): Promise<'exists' | 'missing' | 'inaccessible'> {
  try {
    const stats = await fs.lstat(targetPath)
    if (stats.isSymbolicLink() || !stats.isDirectory()) return 'inaccessible'
    return 'exists'
  } catch (error) {
    return isNodeError(error, 'ENOENT') ? 'missing' : 'inaccessible'
  }
}

async function hasRecentWorktreeActivity(rootPath: string, cutoffMs: number): Promise<'idle' | 'recent' | 'uncertain'> {
  const stack: string[] = [rootPath]
  const snapshot: Array<{ entryPath: string; mtimeMs: number; ctimeMs: number; size: number }> = []
  let visited = 0
  while (stack.length > 0) {
    const current = stack.pop()!
    let stats
    try {
      stats = await fs.lstat(current)
    } catch {
      return 'uncertain'
    }
    visited += 1
    // Exceeding the scan budget fails closed so ignored files (including inside node_modules) are never auto-deleted.
    if (visited > MAX_ACTIVITY_SCAN_ENTRIES) return 'uncertain'
    if (stats.mtimeMs > cutoffMs) return 'recent'
    snapshot.push({ entryPath: current, mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, size: stats.size })
    if (stats.isSymbolicLink() || !stats.isDirectory()) continue
    let entries
    try {
      entries = await fs.readdir(current)
    } catch {
      return 'uncertain'
    }
    for (const entry of entries) {
      stack.push(path.join(current, entry))
    }
  }
  // Re-verify every visited entry so in-place edits performed during pass 1 are caught before release admission.
  for (const entry of snapshot) {
    let stats
    try {
      stats = await fs.lstat(entry.entryPath)
    } catch {
      return 'uncertain'
    }
    if (
      stats.mtimeMs > cutoffMs ||
      stats.mtimeMs !== entry.mtimeMs ||
      stats.ctimeMs !== entry.ctimeMs ||
      stats.size !== entry.size
    ) {
      return 'recent'
    }
  }
  return 'idle'
}

interface StorageProviderEntry {
  readonly pluginId: string
  readonly provider: AgentWorkspaceStorageProvider
}

function getStorageProviders(): StorageProviderEntry[] {
  try {
    return [...application.get('PluginRegistryService').getProviderEntries(agentWorkspaceStorageProviderToken)]
  } catch {
    return []
  }
}

async function resolveStorageRoots(): Promise<{
  defaultWorktreesRoot: string
  activeWorktreesRoot: string
  reposRoot: string
  providers: StorageProviderEntry[]
}> {
  const fallbackWorktrees = application.getPath('feature.plugins.user_assets.worktrees')
  const fallbackRepos = application.getPath('feature.plugins.user_assets.repos')
  const providers = getStorageProviders()
  if (providers.length === 0) {
    return {
      defaultWorktreesRoot: fallbackWorktrees,
      activeWorktreesRoot: fallbackWorktrees,
      reposRoot: fallbackRepos,
      providers
    }
  }

  const registry = application.get('PluginRegistryService')
  for (const entry of providers) {
    try {
      const roots = await registry.runPluginOperation(entry.pluginId, (ctx) => entry.provider.getRoots(ctx))
      return {
        defaultWorktreesRoot: roots.defaultEnvironmentsRoot,
        activeWorktreesRoot: roots.activeEnvironmentsRoot,
        reposRoot: roots.reposRoot ?? fallbackRepos,
        providers
      }
    } catch (error) {
      logger.warn('Failed to resolve workspace storage roots from plugin provider', {
        pluginId: entry.pluginId,
        error
      })
    }
  }

  return {
    defaultWorktreesRoot: fallbackWorktrees,
    activeWorktreesRoot: fallbackWorktrees,
    reposRoot: fallbackRepos,
    providers
  }
}

export class LocalStorageService {
  private readonly cleanupMutex = new Mutex()

  async inspectOverview(): Promise<LocalStorageOverview> {
    const appUserData = application.getPath('app.userdata')
    const appDataDir = application.getPath('app.userdata.data')
    const runtimeDir = application.getPath('app.userdata.runtime')
    const runtimeModelsDir = application.getPath('app.userdata.runtime.models')
    const toolchainDir = application.getPath('app.userdata.toolchain')
    const traceDir = application.getPath('feature.trace')
    const miseCacheDir = application.getPath('feature.binary.data.cache')
    const npmCacheDir = application.getPath('feature.binary.data.npm_cache')
    const aubeCacheDir = application.getPath('feature.binary.data.aube_metadata_cache')
    const homePath = application.getPath('sys.home')
    const ovmsDir = application.getPath('feature.ovms')
    const ovmsModelsDir = application.getPath('feature.ovms.models')
    const { defaultWorktreesRoot, activeWorktreesRoot, reposRoot, providers } = await resolveStorageRoots()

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

    // Exclude active/default worktree destinations from all other categories so custom roots are never double-counted.
    const worktreeExcludedPaths = new Set(worktreeTargets.map((target) => path.resolve(target.path)))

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

    const workspacePaths = workspaces.map((ws) => ws.path)
    const environmentPaths = activeEnvs.map((env) => env.path)
    const environmentParentPaths = activeEnvs.map((env) => env.workspacePath).filter((p): p is string => Boolean(p))
    const registry = application.get('PluginRegistryService')

    const reposPromise = Promise.all(
      providers.map((entry) =>
        registry
          .runPluginOperation(entry.pluginId, (ctx) =>
            entry.provider.listRepos({ workspacePaths, environmentPaths, environmentParentPaths }, ctx)
          )
          .catch((error: unknown) => {
            logger.warn('Failed to list managed repositories from plugin provider', {
              pluginId: entry.pluginId,
              error
            })
            return []
          })
      )
    ).then((batches): LocalStorageClonedRepo[] =>
      batches
        .flat()
        .map((repo) => ({
          name: repo.name,
          displayPath: repo.displayPath,
          path: repo.path,
          sizeBytes: repo.sizeBytes,
          sizeCompleteness: repo.sizeCompleteness,
          inUse: repo.inUse,
          hasActiveCloneLock: repo.hasActiveCloneLock,
          boundWorkspaceCount: repo.boundWorkspaceCount,
          boundEnvironmentCount: Math.max(repo.boundEnvironmentCount, repo.linkedWorktreeCount)
        }))
        .sort((a, b) => a.path.localeCompare(b.path))
    )

    const [
      disk,
      worktreesMeasure,
      reposMeasure,
      clonedRepos,
      appDataMeasure,
      localModelsMeasure,
      dependenciesMeasure,
      cacheInspection
    ] = await Promise.all([
      diskPromise,
      measurePaths(worktreeTargets),
      measurePaths([{ item: 'repos_root', path: reposRoot, excludedPaths: worktreeExcludedPaths }]),
      reposPromise,
      measurePaths([{ item: 'app_data', path: appDataDir, excludedPaths: worktreeExcludedPaths }]),
      measurePaths([
        { item: 'runtime_models', path: runtimeModelsDir, excludedPaths: worktreeExcludedPaths },
        { item: 'ovms_models', path: ovmsModelsDir, excludedPaths: worktreeExcludedPaths }
      ]),
      measurePaths([
        {
          item: 'toolchain',
          path: toolchainDir,
          excludedPaths: new Set([
            path.resolve(miseCacheDir),
            path.resolve(npmCacheDir),
            path.resolve(aubeCacheDir),
            ...worktreeExcludedPaths
          ])
        },
        {
          item: 'runtime',
          path: runtimeDir,
          excludedPaths: new Set([path.resolve(runtimeModelsDir), path.resolve(traceDir), ...worktreeExcludedPaths])
        },
        {
          item: 'ovms_tools',
          path: ovmsDir,
          excludedPaths: new Set([path.resolve(ovmsModelsDir), ...worktreeExcludedPaths])
        }
      ]),
      cacheCleanupService.inspectWithOverlap(['normal_cache', 'site_data', 'orphaned_data', 'logs', 'legacy_v1'], {
        excludedPaths: worktreeExcludedPaths
      })
    ])

    let cacheBytes = 0
    let cacheIssueCount = 0
    for (const entry of cacheInspection.results) {
      if (entry.size.bytes === null || entry.size.completeness === 'partial') cacheIssueCount += 1
      if (entry.size.bytes !== null) cacheBytes += entry.size.bytes
    }
    const netAppDataBytes = Math.max(0, appDataMeasure.bytes - cacheInspection.appDataOverlapBytes)

    const categories: LocalStorageCategoryUsage[] = [
      toCategoryUsage('worktrees', worktreesMeasure.bytes, worktreesMeasure.issues.length),
      toCategoryUsage('repos', reposMeasure.bytes, reposMeasure.issues.length),
      toCategoryUsage('app_data', netAppDataBytes, appDataMeasure.issues.length),
      toCategoryUsage('local_models', localModelsMeasure.bytes, localModelsMeasure.issues.length),
      toCategoryUsage('dependencies', dependenciesMeasure.bytes, dependenciesMeasure.issues.length),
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
      clonedRepos,
      cacheGroups: cacheInspection.results
    }
  }

  async listEnvironments(): Promise<LocalStorageEnvironmentsSnapshot> {
    const { activeWorktreesRoot, providers } = await resolveStorageRoots()
    const details = agentWorkspaceEnvironmentService.listAllActiveWithDetails()
    const workspaces = agentWorkspaceService.listStorageClaims()

    const environments = await mapWithConcurrency(details, ENV_INSPECT_CONCURRENCY, (env) =>
      this.inspectSingleEnvironment(env)
    )

    const excludedPaths = [...details.map((env) => env.path), ...workspaces.map((ws) => ws.path)]
    const registry = application.get('PluginRegistryService')
    const storageService = application.get('AgentWorkspaceStorageService')

    const orphanPathSets = await Promise.all(
      providers.map((entry) =>
        registry
          .runPluginOperation(entry.pluginId, (ctx) => entry.provider.scanOrphanDirectories({ excludedPaths }, ctx))
          .catch((error: unknown) => {
            logger.warn('Failed to scan orphan directories via plugin provider', {
              pluginId: entry.pluginId,
              error
            })
            return []
          })
      )
    )
    const orphanPaths = [...new Set(orphanPathSets.flat())]
      .filter((orphanPath) => !storageService.hasOverlappingReservation(orphanPath))
      .sort((a, b) => a.localeCompare(b))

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
    const pathStatus = await inspectEnvironmentPathStatus(env.path)
    let sizeBytes: number | null = pathStatus === 'missing' ? 0 : null
    let sizeCompleteness: LocalStorageCompleteness = pathStatus === 'inaccessible' ? 'partial' : 'complete'

    if (pathStatus === 'exists') {
      const measure = await measurePaths([{ item: env.id, path: env.path }])
      sizeCompleteness = measure.issues.length > 0 ? 'partial' : 'complete'
      sizeBytes = sizeCompleteness === 'partial' && measure.bytes === 0 ? null : measure.bytes
    }

    const branch = await workspaceEnvironmentService
      .describeEnvironmentLabel(env.id, env.pluginId, env.provisionerId)
      .catch(() => null)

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
      branch,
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
          if ((await inspectEnvironmentPathStatus(env.path)) !== 'exists') continue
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

  sweepExpiredEnvironments(
    retentionDaysOrPolicy: number | (() => number),
    now = Date.now()
  ): Promise<LocalStorageSweepExpiredResult> {
    const readRetentionDays =
      typeof retentionDaysOrPolicy === 'function' ? retentionDaysOrPolicy : () => retentionDaysOrPolicy
    const initialDays = readRetentionDays()
    if (!Number.isFinite(initialDays) || initialDays <= 0) {
      return Promise.resolve({ releasedCount: 0, skippedCount: 0, failedCount: 0, freedBytes: 0 })
    }
    return this.cleanupMutex.runExclusive(async () => {
      const liveDaysOnStart = readRetentionDays()
      if (!Number.isFinite(liveDaysOnStart) || liveDaysOnStart <= 0) {
        return { releasedCount: 0, skippedCount: 0, failedCount: 0, freedBytes: 0 }
      }
      const candidates = agentWorkspaceEnvironmentService.listUnreferenced()
      let releasedCount = 0
      let skippedCount = 0
      let failedCount = 0
      let freedBytes = 0

      for (const env of candidates) {
        const liveDays = readRetentionDays()
        if (!Number.isFinite(liveDays) || liveDays <= 0) break
        const cutoffMs = now - liveDays * MS_PER_DAY

        const createdMs = Date.parse(env.createdAt)
        const updatedMs = Date.parse(env.updatedAt)
        const rowActivityMs = Math.max(
          Number.isFinite(createdMs) ? createdMs : 0,
          Number.isFinite(updatedMs) ? updatedMs : 0
        )

        if (rowActivityMs <= 0 || rowActivityMs > cutoffMs) {
          skippedCount += 1
          continue
        }

        if ((await inspectEnvironmentPathStatus(env.path)) !== 'exists') {
          skippedCount += 1
          continue
        }

        // Recursively inspect nested entries so recently edited ignored files prevent auto-release.
        if ((await hasRecentWorktreeActivity(env.path, cutoffMs)) !== 'idle') {
          skippedCount += 1
          continue
        }

        try {
          const inspection = await workspaceEnvironmentService.inspectRelease(env.id, undefined, { unattended: true })
          if (!inspection.available || inspection.inUse || inspection.risks.length > 0) {
            skippedCount += 1
            continue
          }

          const measure = await measurePaths([{ item: env.id, path: env.path }]).catch(() => ({
            bytes: 0,
            issues: []
          }))

          // Final live-policy and filesystem-activity gate immediately before release admission.
          const finalLiveDays = readRetentionDays()
          if (!Number.isFinite(finalLiveDays) || finalLiveDays <= 0) break
          const finalCutoffMs = now - finalLiveDays * MS_PER_DAY
          if (rowActivityMs > finalCutoffMs) {
            skippedCount += 1
            continue
          }
          if ((await hasRecentWorktreeActivity(env.path, finalCutoffMs)) !== 'idle') {
            skippedCount += 1
            continue
          }
          const admitLiveDays = readRetentionDays()
          if (!Number.isFinite(admitLiveDays) || admitLiveDays <= 0) break
          if (rowActivityMs > now - admitLiveDays * MS_PER_DAY) {
            skippedCount += 1
            continue
          }

          const options = Object.fromEntries(inspection.options.map((option) => [option.id, option.defaultChecked]))
          await workspaceEnvironmentService.release(env.id, {
            keepFiles: false,
            force: false,
            options,
            unattended: true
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
      if (await pathContainsActiveUserData(targetPath)) {
        throw new IpcError(localStorageErrorCodes.UNSAFE_TARGET, 'Refusing to remove directory containing userData')
      }
      const providers = getStorageProviders()
      if (providers.length === 0) {
        throw new IpcError(localStorageErrorCodes.UNSAFE_TARGET, 'No workspace storage provider is available')
      }
      let releaseReservation: () => void
      try {
        releaseReservation = application
          .get('AgentWorkspaceStorageService')
          .reserveEnvironmentPath(path.resolve(targetPath))
      } catch {
        throw new IpcError(
          localStorageErrorCodes.TARGET_IN_USE,
          'Target directory is currently in use by another operation'
        )
      }
      try {
        const protectedPaths = [
          ...agentWorkspaceEnvironmentService.listActivePaths(),
          ...agentWorkspaceService.listStorageClaims().map((ws) => ws.path)
        ]
        const registry = application.get('PluginRegistryService')
        const entry = providers[0]
        try {
          await registry.runPluginOperation(entry.pluginId, (ctx) =>
            entry.provider.removeOrphanDirectory({ path: targetPath, protectedPaths }, ctx)
          )
        } catch (error) {
          mapPluginStorageError(error)
        }
        application.get('IpcApiService').broadcast('app.local_storage.changed', { reason: 'orphan_removed' })
      } finally {
        releaseReservation()
      }
    })
  }

  removeClonedRepo(targetPath: string): Promise<void> {
    return this.cleanupMutex.runExclusive(async () => {
      if (await pathContainsActiveUserData(targetPath)) {
        throw new IpcError(localStorageErrorCodes.UNSAFE_TARGET, 'Refusing to remove directory containing userData')
      }
      const providers = getStorageProviders()
      if (providers.length === 0) {
        throw new IpcError(localStorageErrorCodes.UNSAFE_TARGET, 'No workspace storage provider is available')
      }
      let releaseReservation: () => void
      try {
        releaseReservation = application
          .get('AgentWorkspaceStorageService')
          .reserveEnvironmentPath(path.resolve(targetPath))
      } catch {
        throw new IpcError(localStorageErrorCodes.TARGET_IN_USE, 'Repository is currently in use by another operation')
      }
      try {
        const workspaces = agentWorkspaceService.listStorageClaims()
        const activeEnvs = agentWorkspaceEnvironmentService.listAllActiveWithDetails()
        const protectedPaths = [
          ...workspaces.map((ws) => ws.path),
          ...activeEnvs.map((env) => env.path),
          ...activeEnvs.map((env) => env.workspacePath).filter((p): p is string => Boolean(p))
        ]
        const registry = application.get('PluginRegistryService')
        const entry = providers[0]
        try {
          await registry.runPluginOperation(entry.pluginId, (ctx) =>
            entry.provider.removeRepo({ path: targetPath, protectedPaths }, ctx)
          )
        } catch (error) {
          mapPluginStorageError(error)
        }
        application.get('IpcApiService').broadcast('app.local_storage.changed', { reason: 'repo_removed' })
      } finally {
        releaseReservation()
      }
    })
  }
}

export const localStorageService = new LocalStorageService()
