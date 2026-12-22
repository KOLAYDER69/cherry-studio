# Agent Note: 存储空间概览、托管 Worktree 清理与定期自动释放

Status: implemented

[English](2026-12-21-local-storage-and-worktree-management.md) | 中文

## Problem

用户此前缺少统一的设置视图来查看 Cherry Studio 本机资产的磁盘占用、检查或清理托管的 Git worktree 与未使用的克隆仓库，也无法在同一页面管理 worktree 存储路径与清理策略。未关联会话的 worktree 只有在会话被彻底清理时才会触发释放，而 Git 插件的 worktree 设置（`worktree.rootDir`、`worktree.branchPrefix`、`worktree.deleteBranchDefault`）分散在插件详情页中。

## Decision

在数据设置顶部新增**数据管理**分组标题，并在其下添加**存储空间**面板（`/settings/data?panel=local_storage`），由宿主侧 `LocalStorageService`、`WorkspaceEnvironmentRetentionService` 以及插件设置槽位共同支撑。

1. **互不重叠的存储概览与安全删除**：`LocalStorageService.inspectOverview()` 通过 `pathRegistry.ts` 解析静态根目录（`app.userdata.runtime`、`app.userdata.runtime.models`、`app.userdata.toolchain`、`feature.ovms.models`），输出磁盘剩余空间及六个严格互斥的分类（`worktrees`、`repos`、`app_data`、`local_models`、`dependencies`、`cache_logs`）——从 `dependencies` 中排除 `Runtime/trace` 与 Toolchain 下载缓存，将 OVMS 可执行文件/工具归入 `dependencies` 而非 `local_models`，并通过 `cacheCleanupService.inspectWithOverlap()` 扣除位于 `app.userdata.data` 内的孤立文件与知识库残留。克隆仓库发现支持最多 32 层命名空间并在 `.git` 根停止下钻；删除前结合 `AgentWorkspaceStorageService.reserveEnvironmentPath()`、活跃克隆锁、符号链接/根目录校验以及 Git `commonDir` / `.git` 指针归属校验，避免误删仍被保留 worktree 依赖的共享仓库。删除冲突抛出 `src/shared/ipc/errors/localStorage.ts` 中的领域错误码。未登记孤立目录扫描严格限定在 Cherry Studio 默认托管根目录（`~/.cherrystudio/worktrees`）内，并排除持有活跃预占的路径。
2. **托管 Worktree 生命周期界面**：`AgentWorkspaceEnvironmentService.listAllActiveWithDetails()` 返回未释放环境及其所属工作区信息、分支、`repoRoot`、`commonDir` 与关联会话（含回收站会话）。「存储空间」首页将「可清理缓存与日志」直接就地拆分为各子项（`#setting-data-local-storage-clear-cache`），与上方存储概览行共用同一套对齐格式并支持按行清除（`legacy_v1` 使用明确的永久删除确认弹窗，切换子页时清理中状态始终能正确重置，缓存未全部完成前总计保留兜底值，刷新请求合并且带序号防乱序）；点击「托管 Worktree」行进入二级子页面（`/settings/data?panel=local_storage&view=worktrees`），集中承载自动释放策略、托管环境与孤立目录列表、状态分类（`in_use`、`safe`、`risky`、`missing`、`inaccessible`、`unavailable`）、安全批量清理（仅释放真实存在的无风险目录）、缺失目录严格仅清记录（`keepFiles: true`）、`WorkspaceEnvironmentReleaseModal` 风险确认强制释放以及插件贡献的 Git worktree 设置。
3. **聚合插件归属的 Worktree 设置**：在 `@cherrystudio/plugin-sdk/ui` 新增 `localStorageSettingsSlot`，并从 `PluginSettingsDetail` 抽离共享的 `PluginSchemaFieldRow` / `PluginSchemaSettingsSection`（补充 `plugin.storage_cleared` 监听以刷新 generation）。`plugins/vcs` 将 `worktree.rootDir`、`worktree.branchPrefix`、`worktree.deleteBranchDefault` 迁移至 `localStorageSettingsSlot`，在 `VcsSettingsCard` 添加 `onOpenLocalStorage` 快捷入口；`LocalStorageService` 从 `builtin.vcs` 读取并展示自定义 `worktree.rootDir`，同时保持孤立目录扫描仅限默认根目录。
4. **定期自动释放空闲 Worktree**：新增偏好设置 `data.local_storage.worktree_auto_release_days`（`0 | 7 | 14 | 30 | 90`，默认 `0` 关闭）以及生命周期管理的 `WorkspaceEnvironmentRetentionService`（`Phase.WhenReady`，`@DependsOn(['PluginManagerService'])`）。服务在启动时、每 12 小时以及偏好变更时调用 `localStorageService.sweepExpiredEnvironments(readPolicy)`；通过代次计数在关闭或策略被覆盖时立即作废排队中的扫描，并在获取 `cleanupMutex` 后及每次释放前重新读取实时策略。准入条件要求目录真实存在且非符号链接、无关联会话、未被工作区占用、数据库时间戳与递归目录条目 `mtime`（覆盖嵌套的 `.env` 等被忽略文件）均早于阈值、且 `inspectRelease` 返回可用、未占用且零风险；不会自动强制删除任何有风险改动。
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

- AC1 — `LocalStorageService.test.ts` 验证六分类严格互斥统计（含 OVMS 模型/工具拆分与 `appDataOverlapBytes`）、深层克隆发现、`builtin.vcs` 命名空间查询、预占与分离 worktree `commonDir`/`.git` 指针保护、`localStorageErrorCodes` 以及仅限默认根目录的孤立目录扫描。
- AC2 — `AgentWorkspaceEnvironmentService.listDetails.test.ts`、`app.test.ts` 与 `LocalStorageSettings.test.tsx` 验证环境详情查询、IPC 处理器、状态筛选、仅释放真实存在目录的安全批量清理、缺失目录严格仅清记录（`keepFiles: true`）、切换子页后的清理状态恢复、`legacy_v1` 永久删除确认、缓存加载期间保留总计兜底值及风险确认强制释放。
- AC3 — `LocalStorageSettings.test.tsx`、`PluginsSettings.test.tsx`、`LocalStorageService.test.ts` 与 `plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts` 验证 `localStorageSettingsSlot` 渲染、通过 `builtin.vcs` 处理自定义 `worktree.rootDir` 及插件独立边界。
- AC4 — `LocalStorageService.test.ts` 与 `WorkspaceEnvironmentRetentionService.test.ts` 验证 `0` 天跳过、递归嵌套被忽略文件 `mtime` 保护、跳过缺失/有风险/占用/不可用/符号链接环境、单条失败容错、等待 `cleanupMutex` 时关闭偏好对排队扫描的作废及偏好变更订阅。
- AC5 — `dataPanels.test.ts`、`BasicDataSettings.test.tsx`、`LocalStorageSettings.test.tsx`、`settingsSearchIndex.test.ts`、`pnpm i18n:check` 及实时 Electron CDP 截图（`storage-overview.png`、`worktree-settings.png`）验证「数据管理」侧边栏分组标题、迁移后的清除缓存锚点、搜索锚点、18 语言翻译与对齐布局。
