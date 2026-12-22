# Agent Note: Local storage overview, managed worktree cleanup, and scheduled auto-release

Status: implemented

English | [中文](2026-12-21-local-storage-and-worktree-management.zh.md)

## Problem

Users had no single settings view to see how much disk space Cherry Studio's local assets consume, inspect or clean up managed Git worktrees and unused cloned repositories, or configure worktree storage alongside cleanup controls. Unreferenced worktrees accumulated indefinitely unless a session was permanently purged, and the Git plugin's worktree settings (`worktree.rootDir`, `worktree.branchPrefix`, `worktree.deleteBranchDefault`) lived separately under the plugin detail page.

## Decision

Add a **Local storage** panel (`/settings/data?panel=local_storage`) under a new **Data Management** top divider in Data Settings, backed by host-owned `LocalStorageService`, `WorkspaceEnvironmentRetentionService`, and a plugin-contributed settings slot.

1. **Non-overlapping storage overview and safe removal**: `LocalStorageService.inspectOverview()` reports disk free space and six disjoint categories (`worktrees`, `repos`, `app_data`, `local_models`, `dependencies`, `cache_logs`). Cloned repo discovery skips active clone locks, symlink segments, non-Git directories, and repos referenced by any workspace or active environment before removal. Untracked orphan worktree scanning stays strictly inside the Cherry-owned default worktrees root (`~/.cherrystudio/worktrees`), never arbitrary custom directories.
2. **Managed worktree lifecycle UI**: `AgentWorkspaceEnvironmentService.listAllActiveWithDetails()` returns unreleased environments with parent workspace metadata, branch, and bound sessions (active and trashed). The primary **Local storage** page expands the `cache_logs` overview entry directly inside Storage Overview (`#setting-data-local-storage-clear-cache`) into individual per-category cache and log rows with per-row Clear actions, while clicking the **Managed worktrees** row opens the secondary Worktrees sub-page (`/settings/data?panel=local_storage&view=worktrees`) containing auto-release retention, the managed worktree and orphan directory list, status classification (`in_use`, `safe`, `risky`, `missing`, `inaccessible`, `unavailable`), safe batch cleanup, risk-confirmed release via `WorkspaceEnvironmentReleaseModal`, and plugin-contributed Git worktree settings.
3. **Consolidated plugin-owned worktree settings**: Introduce `localStorageSettingsSlot` in `@cherrystudio/plugin-sdk/ui` and extract shared `PluginSchemaFieldRow` / `PluginSchemaSettingsSection` from `PluginSettingsDetail`. `plugins/vcs` moves `worktree.rootDir`, `worktree.branchPrefix`, and `worktree.deleteBranchDefault` into `localStorageSettingsSlot`, adds an `onOpenLocalStorage` shortcut in `VcsSettingsCard`, and `LocalStorageService` displays and measures the configured `worktree.rootDir` while preserving default-root-only orphan scanning.
4. **Scheduled idle auto-release**: Add preference `data.local_storage.worktree_auto_release_days` (`0 | 7 | 14 | 30 | 90`, default `0` = off) and lifecycle-managed `WorkspaceEnvironmentRetentionService` (`Phase.WhenReady`, `@DependsOn(['PluginManagerService'])`). It runs on startup, every 12 hours, and on preference change, calling `localStorageService.sweepExpiredEnvironments(retentionDays)`. Eligibility requires zero bound sessions, no workspace claim, `max(createdAt, updatedAt, directoryMtime)` older than the cutoff, and `inspectRelease` reporting available, not in use, and zero risks; risky environments are never force-deleted automatically.
5. **Sidebar grouping, search, and localization**: Add the `settings.data.divider.data_management` top divider above Basic Data and Local Storage with `first:pt-2` alignment matching the left Settings header, move the clear-cache row and search anchor from `BasicDataSettings` into `LocalStorageSettings` (`#setting-data-local-storage-clear-cache`), register settings search entries (`local-storage-overview`, `local-storage-worktrees`, `local-storage-auto-release`, `local-storage-repos`, `local-storage-clear-cache`), and sync translations across all 18 locales for renderer and `plugins/vcs`.

## Alternatives considered

- **Scan orphan directories inside custom `worktree.rootDir`**: rejected because a user-selected directory can hold unrelated folders; orphan scanning stays confined to Cherry Studio's default managed root.
- **Auto-release untracked orphan directories or risky worktrees**: rejected because uncommitted/unpushed work and untracked contents cannot be verified safe for unattended deletion.
- **Store auto-release days only in `plugins/vcs` settings**: rejected because a host `Preference` (`data.local_storage.worktree_auto_release_days`) applies uniformly to every `AgentWorkspaceProvisioner` plugin and integrates directly with `PreferenceService.subscribeChange`.
- **Keep Git worktree settings only on the plugin page**: rejected because users expect storage root, branch prefix, default branch deletion policy, and cleanup controls in one cohesive Local Storage view.

## Consequences

- `data.local_storage.worktree_auto_release_days` defaults to `0`, so existing installations see no unattended deletion until the user opts in.
- All manual and scheduled cleanup actions serialize through `LocalStorageService.cleanupMutex` to prevent overlapping filesystem or release races.
- `LocalStorageSettings` renders the Clear Cache checklist inline via the shared `CacheCleanupOptionList` / `useCacheCleanupChecklist` / `useCacheCleanupRunner` helpers (also backing `ClearCachePopup` and removed from `BasicDataSettings`) and reuses `DataSettingsSelect` alongside `BasicDataSettings`.
- Releasing environments emits `agent.workspace.environment.changed`, keeping the Storage UI automatically refreshed when background sweeps free space.

## Verification

- AC1 — `LocalStorageService.test.ts` verifies non-overlapping 5-category sizing, cloned repo lock/binding/non-Git guards, symlink escape rejection, and default-root-only orphan scanning.
- AC2 — `AgentWorkspaceEnvironmentService.listDetails.test.ts`, `app.test.ts`, and `LocalStorageSettings.test.tsx` verify environment detail queries, IPC handlers, status filtering, safe batch cleanup, and force-release risk confirmation.
- AC3 — `LocalStorageSettings.test.tsx`, `PluginsSettings.test.tsx`, `LocalStorageService.test.ts`, and `plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts` verify `localStorageSettingsSlot` rendering, custom `worktree.rootDir` handling, and standalone plugin boundaries.
- AC4 — `LocalStorageService.test.ts` and `WorkspaceEnvironmentRetentionService.test.ts` verify `0`-day no-op, directory `mtime` protection, skipping risky/in-use/unavailable/symlinked environments, partial error resilience, startup/interval sweeps, and preference-change subscription.
- AC5 — `dataPanels.test.ts`, `BasicDataSettings.test.tsx`, `LocalStorageSettings.test.tsx`, `settingsSearchIndex.test.ts`, `pnpm i18n:check`, and live Electron CDP captures (`storage-overview.png`, `worktree-settings.png`) verify the Data Management sidebar divider, moved clear-cache anchor, search anchors, 18-locale translations, and aligned layout.
