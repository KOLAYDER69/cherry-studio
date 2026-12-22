# Agent Note: 存储空间概览、托管 Worktree 清理与定期自动释放

Status: implemented

[English](2026-12-21-local-storage-and-worktree-management.md) | 中文

## Problem

用户此前缺少统一的设置视图来查看 Cherry Studio 本机资产的磁盘占用、检查或清理托管的 Git worktree 与未使用的克隆仓库，也无法在同一页面管理 worktree 存储路径与清理策略。未关联会话的 worktree 只有在会话被彻底清理时才会触发释放，而 Git 插件的 worktree 设置（`worktree.rootDir`、`worktree.branchPrefix`、`worktree.deleteBranchDefault`）分散在插件详情页中。

## Decision

在数据设置顶部新增**数据管理**分组标题，并在其下添加**存储空间**面板（`/settings/data?panel=local_storage`），由宿主侧 `LocalStorageService`、`WorkspaceEnvironmentRetentionService` 以及插件设置槽位共同支撑。

1. **插件归属的 VCS 存储与严格互斥概览**：在 `@cherrystudio/plugin-sdk/server/agent` 新增 `agentWorkspaceStorageProviderToken`，并在 `AgentWorkspaceProvisioner` 增加可选的 `reserveDirectory`（供普通创建路径使用）与 `describeState`。`LocalStorageService.inspectOverview()` 通过 `pathRegistry.ts` 解析静态根目录（`app.userdata.runtime`、`app.userdata.runtime.models`、`app.userdata.toolchain`、`feature.ovms.models`），通过已注册的存储 provider 获取根目录、克隆仓库与孤立目录，宿主不再硬编码 `builtin.vcs` 或解析不透明的 `provisioner_state_json`；以规范化路径从 `repos`、`app_data`、`local_models`、`dependencies` 与缓存统计（`cacheCleanupService.inspectWithOverlap(..., { excludedPaths })`）中统一排除活跃/默认 worktree 路径，并返回 `cacheGroups` 避免概览界面重复计入重叠子目录；同时扣除位于 `app.userdata.data` 内的 `orphaned_data` 与 `legacy_v1` 字节（使用 `isSameOrInside(candidate, container)`）。在 `plugins/vcs` 内，`storageProvider.ts` 支持无限深度命名空间克隆发现（遇到 `.git` 根即停，遍历合法隐藏仓库命名空间并跳过 `.git` / `.cherry-clone-*` 内部目录），检查祖先/后代活跃克隆预占与同级 `.cherry-clone.lock` 锁文件，通过 `git rev-parse --git-common-dir` 解析真实公共 Git 目录后再读取 `worktrees/`，避免无 linked worktree 的已初始化 submodule 被误判占用，孤立目录扫描严格限定在默认根目录内。宿主在普通创建和清理全程持有 `AgentWorkspaceStorageService.reserveEnvironmentPath()`，将插件错误映射为 `src/shared/ipc/errors/localStorage.ts` 错误码，并广播 `app.local_storage.changed`（覆盖 `workspaceId === null` 的分离环境释放）。
2. **托管 Worktree 生命周期界面**：`AgentWorkspaceEnvironmentService.listAllActiveWithDetails()` 返回未释放环境及其所属工作区信息与关联会话（含回收站会话），保持 `provisioner_state_json` 不透明；展示标签通过 `provisioner.describeState()` 获取。「存储空间」首页将 `cache_logs` 直接就地拆分为单行子项（`#setting-data-local-storage-clear-cache`），支持按行清除（`legacy_v1` 使用永久删除确认弹窗，切换子页时状态正常重置，全部缓存分组完成前保留总计兜底值，优先采用去重后的 `overview.cacheGroups`，并在收到 `agent.workspace.environment.changed`、`app.local_storage.changed` 与 `plugin.storage_cleared` 时合并防乱序刷新）；点击「托管 Worktree」进入二级子页面（`/settings/data?panel=local_storage&view=worktrees`），集中承载自动释放策略、环境与孤立目录列表、仅释放真实存在无风险目录的安全批量清理、缺失目录严格仅清记录（`keepFiles: true`）、`WorkspaceEnvironmentReleaseModal` 以及插件贡献的设置与管理槽位。
3. **聚合插件归属的 Worktree 设置**：`@cherrystudio/plugin-sdk/ui` 的 `localStorageSettingsSlot` 支持 `schema` 与可选自定义 `component`，由共享的 `PluginSchemaFieldRow` / `PluginSchemaSettingsSection` 承载（带代次与单键写入修订号回滚保护、并发保存未完成前延后回读，并通过 `onStorageCleared` 通知父级刷新）。`plugins/vcs` 将 `worktree.rootDir`、`worktree.branchPrefix`、`worktree.deleteBranchDefault` 注册到 `localStorageSettingsSlot`，`VcsSettingsCard` 提供直达 Worktree 子页的入口。
4. **定期自动释放空闲 Worktree**：新增偏好设置 `data.local_storage.worktree_auto_release_days`（`0 | 7 | 14 | 30 | 90`，默认 `0` 关闭）以及生命周期管理的 `WorkspaceEnvironmentRetentionService`（`Phase.WhenReady`，`@DependsOn(['PluginManagerService'])`）。服务在启动时、每 12 小时以及偏好变更时调用 `localStorageService.sweepExpiredEnvironments(readPolicy)`；通过代次计数作废关闭或被覆盖的排队扫描，并在获取 `cleanupMutex` 后及异步 `measurePaths` 完成、即将准入释放前再次读取实时策略。准入条件要求目录真实存在且非符号链接、无关联会话、未被工作区占用、数据库时间戳与两阶段递归目录快照校验（`mtime`/`ctime`/`size`，覆盖 `node_modules` 内被忽略文件，超限或出错均保守跳过）均早于阈值、且以 `unattended: true` 调用 `inspectRelease` / `release`，确保插件保守保留被忽略文件（`worktree.risk.ignored_files`）并在删除前再次复核。
5. **侧边栏分组、搜索与多语言**：在「本地数据」与「存储空间」上方添加 `settings.data.divider.data_management` 分组标题并局部使用 `first:pt-2` 与左侧「设置」标题对齐，将清除缓存入口与搜索锚点从 `BasicDataSettings` 迁移至 `LocalStorageSettings`（`#setting-data-local-storage-clear-cache`），注册设置搜索条目（`local-storage-overview`、`local-storage-worktrees`、`local-storage-auto-release`、`local-storage-repos`、`local-storage-clear-cache`），并在渲染进程及 `plugins/vcs` 的全部 18 个语言文件中同步完成翻译。

## Alternatives considered

- **扫描自定义 `worktree.rootDir` 中的孤立目录**：已否决。用户指定的目录可能包含无关文件夹，孤立目录扫描必须限定在 Cherry Studio 默认托管根目录内。
- **自动释放未登记孤立目录或有风险的 worktree**：已否决。未提交/未推送改动和未登记目录内容无法在无人值守情况下确认安全。
- **将自动释放天数仅存放在 `plugins/vcs` 设置中**：已否决。宿主偏好设置（`data.local_storage.worktree_auto_release_days`）可统一适用于所有 `AgentWorkspaceProvisioner` 插件，并直接接入 `PreferenceService.subscribeChange`。
- **将 Git worktree 设置继续留在插件详情页**：已否决。用户期望在同一存储空间视图中集中管理目录、分支前缀、默认删分支策略与清理规则。

## Consequences

- `data.local_storage.worktree_auto_release_days` 默认为 `0`，既有用户在主动开启前不会触发后台自动删除。
- 所有手动与定时清理操作统一通过 `LocalStorageService.cleanupMutex` 串行执行，避免并发文件系统或释放竞态。
- `LocalStorageSettings` 通过共享的 `CacheCleanupOptionList`、`useCacheCleanupChecklist` 与 `useCacheCleanupRunner` 内联承接清除缓存表单（与 `ClearCachePopup` 复用同一套逻辑，已从 `BasicDataSettings` 移除），并与 `BasicDataSettings` 复用 `DataSettingsSelect`。
- 环境释放后会广播 `agent.workspace.environment.changed`，后台清理完成后界面会自动刷新。

## Verification

- AC1 — `plugins/vcs/src/server/__tests__/storageProvider.test.ts`、`CacheCleanupService.test.ts` 与 `LocalStorageService.test.ts` 验证「保留文件」释放并删工作区后的真实 Git linked worktree 保护、无限深度克隆发现、真实 `orphaned_data`/`legacy_v1` `appDataOverlapBytes` 计算、自定义 worktree 目录从 `repos` 排除、OVMS 模型/工具拆分、预占锁与 `localStorageErrorCodes` 映射。
- AC2 — `AgentWorkspaceEnvironmentService.listDetails.test.ts`、`WorkspaceEnvironmentService.test.ts`、`app.test.ts` 与 `LocalStorageSettings.test.tsx` 验证不透明状态下的环境详情、普通创建 `reserveDirectory`、分离环境释放广播 `app.local_storage.changed`、在子页等待异步清理结束后的状态恢复、`legacy_v1` 永久删除确认、总计兜底值及风险确认。
- AC3 — `PluginSchemaFieldRow.test.tsx`、`LocalStorageSettings.test.tsx`、`PluginsSettings.test.tsx` 与 `plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts` 验证 `localStorageSettingsSlot`、`plugin.storage_cleared` 编辑修订保护与父级失效刷新及插件独立边界。
- AC4 — `LocalStorageService.test.ts` 与 `WorkspaceEnvironmentRetentionService.test.ts` 验证 `0` 天跳过、递归 `node_modules` 被忽略文件 `mtime` 保护、统计体积期间关闭策略取消释放、跳过缺失/有风险/占用/不可用/符号链接环境及等待 `cleanupMutex` 时的排队作废。
- AC5 — `dataPanels.test.ts`、`BasicDataSettings.test.tsx`、`LocalStorageSettings.test.tsx`、`settingsSearchIndex.test.ts`、`pnpm i18n:check` 及实时 Electron CDP 截图（`storage-overview.png`、`worktree-settings.png`）验证「数据管理」侧边栏分组标题、迁移后的清除缓存锚点、搜索锚点、18 语言翻译与对齐布局。
