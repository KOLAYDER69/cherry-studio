# Agent Note: Agent 会话 Fork 前置可用性

Status: implemented

[English](2026-11-03-agent-session-fork-availability.md) | 中文

## 问题

Issue #23361 中，Fork 入口可以点击，却注定失败：`legacy_history`、`history_changed` 和 `not_turn_boundary` 三个守卫要到点击后才说明失败原因。`src/renderer/pages/agents/messages/agentSessionFork.ts` 的旧实现只根据消息角色和状态判定可用性。

## 决策

主进程只读探针返回可用、附带既有原因的不可用或未知。每次 `ai.agent.session.fork_availability` 请求最多接收 200 个候选，按输入顺序去重，并复用真实 Fork 的 `prepareForkSource` 和 `prepareForkGroup`。

Claude 探针跳过 JSONL 空白行，比较两次读取的已提交前缀，允许在末尾追加内容。若更早的继承检查点之前已有 `content-replacement`，SDK 会将其移至末尾，导致继承前缀丢失该记录。探针先检查 `history_changed`，再对这种情况返回 `unsupported_checkpoint`。

`pi-durable` 用 `DurableForkCheckpointSchema` 校验检查点，要求后端和会话一致。探针通过 `openDurableStorage(store, 'ro')` 只读打开存储，用 `storage.conversation` 确认会话存在，再用限定会话范围的 `storage.entry` 检查所选条目及祖先是否可见。已绑定的存储文件或会话缺失时返回 `history_missing`，条目不可见或晚于所选条目时返回 `history_changed`。存储暂时不可读时，未判定的候选保持未知。

渲染层按事件重验，每次请求限时三秒。未知状态允许点击，不显示禁用原因。点击后由真实 Fork 报告失败。消息菜单或对话框提交失败后会重新探测，取消除外。真实 Fork 契约、失败原因、持久化和发布语义保持不变。

## 考虑过的替代方案

- 将可用性加入消息 DataApi 响应会越过数据层只读 SQLite 的边界。
- 在 `ai.agent.session.fork` 上增加 `dryRun` 会改变既有契约。
- 渲染层从公开消息的 anchor 自行计算不可行：`publicMessageData` 已剔除 anchor，已提交前缀的校验也必须读取原生文件。
- 固定每五秒轮询会反复重读整个文件，成本不可接受。
- 禁用所有未知项会让一次探针故障阻止原本可成功的 Fork。
- 原生菜单解释行留待后续处理；展示限制见下文。

## 影响

每批请求内，Claude 通常对每个文件读取两次，Pi 按后端共享只读存储并按会话缓存条目可见性。请求之间不共享缓存。

没有用户交互时，外部修复不会自动反映；下一次窗口 focus、消息事件或新页面会触发重验。

`menu.presentation_mode=native` 时，菜单转换会丢失 description：原生菜单只有灰显而没有原因文案，cherry 菜单则显示真实 tooltip。

## 验证

- 回归验证 — 共享 IPC schema 测试集（`src/shared/ipc/schemas/__tests__/ai.test.ts`）通过 34 项测试。
- 回归验证 — 主进程六个测试集通过 124 项测试，覆盖 IPC、源会话准备、驱动注册、Claude 探测与执行以及 `src/main/ai/runtime/piDurable/__tests__/piForkAvailability.test.ts`。Claude 用例覆盖五种空白行布局、替换记录顺序和祖先缺失。
- 回归验证 — `src/renderer/pages/agents/messages/__tests__/` 下覆盖 Fork 判定、重验和消息适配器的三个渲染层测试集通过 59 项测试。对话框和消息菜单动作测试集通过 49 项测试，包括失败和取消路径。
- 回归验证 — 在 macOS 上，`tests/e2e/smoke/agentSessionForkAvailability.test.ts` 创建子会话，移走持久存储数据库并触发工作区复制失败。无需焦点事件，Cherry 菜单就会禁用 Fork 并提示历史缺失。恢复文件并重新聚焦后，Fork 再次可用。
