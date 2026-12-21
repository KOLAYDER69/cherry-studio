---
description: VCS 和 GitHub 插件如何声明宿主提供的模块、插件自身的依赖和开发工具
sources:
  - plugins/vcs/package.json
  - plugins/github/package.json
  - packages/plugin-sdk/src/ui/scope.ts
  - packages/ui/src/components/primitives/portal-container.tsx
  - src/main/services/plugins/registerBuiltinPlugins.ts
  - src/renderer/services/plugins/registerBuiltinUiPlugins.ts
  - src/main/features/plugins/PluginManagerService.ts
---

# 插件依赖

[English](README.md) | 中文

给 [VCS](../../../../plugins/vcs/package.json) 或 [GitHub](../../../../plugins/github/package.json) 插件引入模块时，先判断运行时由谁提供。即使应用和插件都用到了同一个库，也不一定要共享实例。

## 选择依赖字段

| 字段 | 适用场景 | 示例 |
| --- | --- | --- |
| `peerDependencies` | 插件接入宿主提供的运行时或上下文。 | `react`、`@cherrystudio/plugin-sdk`、`@cherrystudio/ui` |
| `dependencies` | 插件在内部使用该库，可以自行选择兼容版本。 | `lucide-react`、`swr`、`@tanstack/react-virtual`、`zod` |
| `devDependencies` | 插件在本地开发、类型检查或测试时需要该包。 | TypeScript、Vitest、本地测试用的 React |

宿主提供的这三个 peer 都应设为必需。两个插件的组件都挂载在宿主的 React 树中。如果插件另带一份 SDK，就会创建独立的[插件作用域](../../../../packages/plugin-sdk/src/ui/scope.ts)，导致 `usePluginRpcClient` 等 Hook 无法读取宿主提供的上下文。同理，另带一份 UI 库也会让组件无法读取宿主的 [Portal 上下文](../../../../packages/ui/src/components/primitives/portal-container.tsx)。即使服务端入口可以脱离 UI 运行，UI 入口仍然需要这些依赖。

插件直接导入的库都要在自己的清单中声明，即使应用已经使用了该库。例如，分支选择器自行管理 SWR 缓存和虚拟列表，无需通过 [Plugin SDK](../../../../packages/plugin-sdk/README.md) 暴露这两个库。

在 `package.json` 中声明插件依赖，只导入其 `./contract` 导出。例如，GitHub 将 `@cherrystudio/plugin-vcs/contract` 的公共令牌和辅助函数打入自己的包。相对导入应保留在公开入口所在的目录内。宿主提供共享 SDK。提供方可能已停用或尚未安装，因此在使用时调用 `ctx.getProviders(token)`。构建依赖不会授予权限或触发安装。

## 宿主如何加载插件

应用目前通过静态导入注册 VCS 和 GitHub 的[服务端入口](../../../../src/main/services/plugins/registerBuiltinPlugins.ts)和 [UI 入口](../../../../src/renderer/services/plugins/registerBuiltinUiPlugins.ts)，由[应用构建配置](../../../../electron.vite.config.ts)解析工作区模块。声明 peer 本身不会将模块排除在构建产物之外，也不会提供运行时加载机制。

[插件管理器](../../../../src/main/features/plugins/PluginManagerService.ts)从 `plugin.json` 读取声明式 UI 扩展。已安装的插件包不能要求宿主解析任意 npm 导入。

加载官方原生插件需要显式配置信任客户端。插件自行选择构建工具和源码布局。在 `plugins/github` 下运行 `node --run build`，通过 GitHub 插件的 [Vite 配置](../../../../plugins/github/vite.config.ts)构建插件。在配置文件中从 `@cherrystudio/plugin-cli/vite` 导入 `cherryPlugin`，将 `cherryPlugin()` 添加到插件数组。在插件目录下通过 `--mode server` 或 `--mode ui` 运行 Vite。[适配器](../../../../packages/plugin-cli/src/vite.ts)在打包前按插件的依赖声明检查契约导入，并将 [`@cherrystudio/plugin-sdk/build`](../../../../packages/plugin-sdk/src/shared/hostImports.ts) 的 `allowedImports(side)` 所列模块保留为外部依赖。链接器使用同一份清单，独立于 Vite 运行。

在仓库根目录运行 `node --import tsx scripts/official-plugins/cli.ts pack plugins/github/dist artifacts`，通过 `libnpmpack` 离线封装构建目录。其他工具也可以提供相同布局，每个声明的入口对应一个扁平 ESM 文件，UI 作用域样式可选。[链接器](../../../../src/main/features/plugins/package/official/link.ts)在封装、回验、签名和激活时检查外部模块和 CSS 作用域。[运行时](../../../../src/main/features/plugins/package/official/runtime.ts)将各入口绑定到宿主的模块实例。原生代码以宿主权限运行，导入检查不提供沙箱隔离。

把 UI 样式放在一个 `@scope ([data-cherry-plugin="cherry.github"])` 块中，使用清单中的插件 ID。作用域限制选择器。对于 `@property`、`@keyframes` 和具名 `@layer` 块，用 `@cherrystudio/plugin-cli/vite` 的 `pluginCssPrefix(pluginId)` 为定义和引用加上前缀，例如 `--cherry_github__size` 和 `cherry_github__spin`。后缀可以包含 ASCII 字母、数字和连字符。允许嵌套 `@media`、`@supports`、`@container`、`@starting-style` 和 `@scope`。链接器会拒绝其他 at 规则。

链接器根据宿主导出检查具名导入和默认导入。修改非 Node 宿主模块的导出后，运行 `UPDATE_PLUGIN_EXPORTS=1 pnpm exec vitest run packages/plugin-cli/tests/hostExports.test.ts`，检查[生成的名称清单](../../../../src/main/features/plugins/package/official/hostExports.json)。CI 会将清单与宿主模块进行比对。运行时在执行入口前再次检查绑定。

如果插件包包含 UI，主窗口必须先验证其扩展项，插件管理器才能提交激活结果。每个参与的[窗口注册表](../../../../src/renderer/services/plugins/uiPluginRegistry.ts)独立发布已提交激活代次的扩展项和作用域样式，并在禁用或销毁时移除它们。只要内置 GitHub 插件仍在注册表中，宿主就会拒绝加载官方 GitHub 插件包。
