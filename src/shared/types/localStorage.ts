import * as z from 'zod'

import { WorkspaceEnvironmentReleaseOptionSchema, WorkspaceEnvironmentReleaseRiskSchema } from '../ipc/schemas/agent'
import { CACHE_CLEANUP_GROUPS, CACHE_CLEANUP_SIZE_ACCURACIES, CACHE_CLEANUP_SIZE_COMPLETENESS } from './cacheCleanup'

export const LOCAL_STORAGE_CATEGORY_KEYS = [
  'worktrees',
  'repos',
  'app_data',
  'local_models',
  'dependencies',
  'cache_logs'
] as const

export const LocalStorageCategoryKeySchema = z.enum(LOCAL_STORAGE_CATEGORY_KEYS)
export type LocalStorageCategoryKey = z.infer<typeof LocalStorageCategoryKeySchema>

export const LocalStorageCompletenessSchema = z.enum(['complete', 'partial'])
export type LocalStorageCompleteness = z.infer<typeof LocalStorageCompletenessSchema>

export const LocalStorageCategoryUsageSchema = z.object({
  key: LocalStorageCategoryKeySchema,
  bytes: z.number().int().nonnegative().nullable(),
  completeness: LocalStorageCompletenessSchema
})
export type LocalStorageCategoryUsage = z.infer<typeof LocalStorageCategoryUsageSchema>

export const LocalStorageClonedRepoSchema = z.object({
  name: z.string(),
  displayPath: z.string(),
  path: z.string(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  sizeCompleteness: LocalStorageCompletenessSchema,
  inUse: z.boolean(),
  hasActiveCloneLock: z.boolean(),
  boundWorkspaceCount: z.number().int().nonnegative(),
  boundEnvironmentCount: z.number().int().nonnegative()
})
export type LocalStorageClonedRepo = z.infer<typeof LocalStorageClonedRepoSchema>

export const LocalStorageOverviewSchema = z.object({
  disk: z.object({
    freeBytes: z.number().int().nonnegative().nullable(),
    totalBytes: z.number().int().nonnegative().nullable()
  }),
  categories: z.array(LocalStorageCategoryUsageSchema),
  totalBytes: z.number().int().nonnegative(),
  completeness: LocalStorageCompletenessSchema,
  paths: z.object({
    appDataPath: z.string(),
    worktreesRoot: z.string(),
    reposRoot: z.string(),
    homePath: z.string()
  }),
  clonedRepos: z.array(LocalStorageClonedRepoSchema),
  cacheGroups: z
    .array(
      z.object({
        group: z.enum(CACHE_CLEANUP_GROUPS),
        size: z.object({
          bytes: z.number().int().nonnegative().nullable(),
          accuracy: z.enum(CACHE_CLEANUP_SIZE_ACCURACIES),
          completeness: z.enum(CACHE_CLEANUP_SIZE_COMPLETENESS)
        })
      })
    )
    .optional()
})
export type LocalStorageOverview = z.infer<typeof LocalStorageOverviewSchema>

export const LocalStorageBoundSessionSchema = z.object({
  id: z.string(),
  name: z.string(),
  trashed: z.boolean()
})
export type LocalStorageBoundSession = z.infer<typeof LocalStorageBoundSessionSchema>

export const LOCAL_STORAGE_ENVIRONMENT_STATUSES = [
  'in_use',
  'safe',
  'risky',
  'missing',
  'inaccessible',
  'unavailable'
] as const

export const LocalStorageEnvironmentStatusSchema = z.enum(LOCAL_STORAGE_ENVIRONMENT_STATUSES)
export type LocalStorageEnvironmentStatus = z.infer<typeof LocalStorageEnvironmentStatusSchema>

export const LocalStorageManagedEnvironmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  branch: z.string().nullable(),
  path: z.string(),
  pluginId: z.string(),
  provisionerId: z.string(),
  workspaceId: z.string().nullable(),
  workspaceName: z.string().nullable(),
  workspacePath: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  pathStatus: z.enum(['exists', 'missing', 'inaccessible']),
  sizeBytes: z.number().int().nonnegative().nullable(),
  sizeCompleteness: LocalStorageCompletenessSchema,
  inUse: z.boolean(),
  claimedByWorkspace: z.boolean(),
  boundSessions: z.array(LocalStorageBoundSessionSchema),
  status: LocalStorageEnvironmentStatusSchema,
  releaseAvailable: z.boolean(),
  risks: z.array(WorkspaceEnvironmentReleaseRiskSchema),
  releaseOptions: z.array(WorkspaceEnvironmentReleaseOptionSchema)
})
export type LocalStorageManagedEnvironment = z.infer<typeof LocalStorageManagedEnvironmentSchema>

export const LocalStorageOrphanDirectorySchema = z.object({
  name: z.string(),
  path: z.string(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  sizeCompleteness: LocalStorageCompletenessSchema,
  updatedAt: z.string()
})
export type LocalStorageOrphanDirectory = z.infer<typeof LocalStorageOrphanDirectorySchema>

export const LocalStorageEnvironmentsSnapshotSchema = z.object({
  worktreesRoot: z.string(),
  environments: z.array(LocalStorageManagedEnvironmentSchema),
  orphanDirectories: z.array(LocalStorageOrphanDirectorySchema)
})
export type LocalStorageEnvironmentsSnapshot = z.infer<typeof LocalStorageEnvironmentsSnapshotSchema>

export const LocalStorageCleanSafeResultSchema = z.object({
  releasedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  freedBytes: z.number().int().nonnegative()
})
export type LocalStorageCleanSafeResult = z.infer<typeof LocalStorageCleanSafeResultSchema>

/** Auto-release windows for idle, risk-free managed worktrees, in days (0 = off). */
export const WORKTREE_AUTO_RELEASE_DAYS = [0, 7, 14, 30, 90] as const
export type WorktreeAutoReleaseDays = (typeof WORKTREE_AUTO_RELEASE_DAYS)[number]
