# hiven 架构总览（当前运行时权威定义）

**状态：** active
**最近更新：** 2026-11-28（Wave 2 收口）

## 一句话定位

面向 macOS 的上下文感知全能 Launcher 插件宿主：Global Launcher 是唯一全局入口（快捷编辑器内 ⌘K 面板为唯一第二宿主）；框架保持领域无关，具体产品语义（Diff、JSON、剪贴板历史、浏览器标签、CSV、便签、翻译、汇率等）全部内聚于插件；AI 仅作意图理解与兜底，不阻塞首帧与本地确定性结果。

## 运行时窗口拓扑

| 窗口标识 | 入口与原生归属模块 | 职责边界与 IPC 守卫等级 |
| :--- | :--- | :--- |
| `launcher` | 全局热键 / 托盘（`src-tauri/src/launcher_window.rs`） | Global Launcher + 宿主系统页面（统一宽 728，页面高 640）；唯一可调用 `require_launcher_window` 命令的窗口 |
| `quick-editor` | 独立编辑器窗口（`src-tauri/src/surface_windows.rs`） | Monaco 快捷编辑器（多草稿与内嵌 ⌘K 命令面板）；与 `launcher` 共同构成宿主窗口（`require_host_window`） |
| `plugin-surface:<source>:<pluginId>:<surfaceId>` | 插件独立窗口（`src-tauri/src/surface_windows.rs`） | 宿主统一外壳（`SurfaceShell`、`OutputActions`、`AiSendGate`、`HostModal`），不预加载 Monaco；仅可调用 `require_app_surface_window`、自身窗口控制（`require_own_plugin_surface_or_host`）及自身命名空间存储（`require_plugin_namespace_access`） |
| `toast-hud` | 宿主全局通知（`src-tauri/src/toast_hud.rs`） | 非激活轻量提示浮窗（由 `ipc_guard.rs` 严禁调用任何宿主/插件 IPC） |

已彻底下线旧版持久主工作台窗口、Pinned Runner 外壳、`PanelV2`、`Scoped*Registry`、后台被动自学习模块、`FluxText` 历史迁移与 Linux/X11 全栈代码。

## 单向分层与所有权

```text
1. utils / runtimeEnv   零依赖基础层（`src/utils/runtimeEnv.ts` 统一区分 `hasTauriBridge` 与 `isNativeDesktopRuntime`；零 store/workspace 反向依赖）
2. kits                 100% 纯算法模块（`content`, `hash`, `raster` 含 `canvasToPngBytes`, `textTransforms`, `jsonLossless`）— 零宿主状态、零框架导入
3. ui-foundation        语义设计 Token（`src/styles/theme.css` + 模块化 `src/styles/*`，零 #hex / rgb / <12px / uppercase 泄漏）+ `src/components/ui/*`（`HostModal`）+ 宿主内部原语 `src/ui/*` + 插件契约 `@hiven/plugin-ui`（宿主代码不反向依赖 `src/plugin-ui.tsx`）
4. host-runtime         `src/workspace/`（`pluginRegistry`、`pluginRuntime` + `pluginPackageLoader`、`pluginClipboard` + `pluginClipboardWatcher`、`editor/` Monaco 生命周期、`ai/textStream.ts` 统一 AI 文本流、`pluginStorage` 含 `savePngBytes`、`crossWindowPersist.ts` 统一跨窗持久化、权限、埋点）
5. launcher-domain      `src/launcher/` + `src/surfaces/`（排序、命令控制器、`display.ts` 统一本地化投影含 `resolveDisplayKindLabel`、共享结果编辑器、`SettingsContent` / `PluginsContent` / `PluginSettingsSchemaRenderer` / `PluginSurfaceRenderer` 模块化视图）
6. plugins              19 个内置目录包插件（全员 kebab-case、入口 <= 305 行、统一 `lazySurface()` 与 `locales/*.json` 双语词表、声明式 `keepOpenOnPaste` 等能力）
7. native-backend       Tauri v2 Rust 模块群（`ipc_guard`, `macos_ffi`, `launcher_window`, `surface_windows`, `paste_handoff`, `rotating_log`, `macos_panel`, `hotkeys`, `desktop_bridge/{commands,tests}`, `plugin_storage/{mod,db,kv,usage,blob}`, `ai_openai`, …；`lib.rs` <= 600 行）
```

全仓 `src/` 通过 TypeScript AST Tarjan 强连通分量检查强制保持 **零运行时循环依赖**。

## 插件公共 SDK 契约

| 包别名 | 消费方 | 暴露边界 |
| :--- | :--- | :--- |
| `@hiven/plugin` | 全部插件 | `definePlugin`、只读宿主 Hooks（`useSettings` / `useLocale` / `useT`）、标准 AI 流式辅助（`runAiTextStream` / `AiTextStreamError`）、纯算法 Kits（`content` / `hash` / `raster` / `textTransforms`）、`desktopTargets`、事件总线与受权限管控的宿主能力（含 `savePngBytes`） |
| `@hiven/plugin-ui` | 含 UI 的插件 | 统一交互与布局原语（`Button`、`ValueChip`、`CommandInput`、`RowList`、`TextEditor`、`ConfirmDialog`、`OutputActions`、`AiSendGate`、`lazySurface` 等） |
| `@hiven/plugin-ui/icons` | 含图标的插件 | 受控 Lucide 图标白名单导出 |

公共 SDK 严禁暴露具体产品语义或宿主私有 Store；宿主自身组件使用 `src/ui/*` 与 `src/components/ui/*`，禁止反向导入 `src/plugin-ui.tsx`。

## 安全与权限纵深防线

1. **插件最小权限**：前端按插件 manifest 权限快照鉴权（未声明默认拒绝，`shell.run` 默认列入内置插件自动授权黑名单），`plugin_http_shell.rs` 在原生层对 `plugin-surface:*` 做 manifest 权限复核，并对非插件窗口强制回落 `require_host_window_label`。
2. **原生窗口身份五级守卫（`src-tauri/src/ipc_guard.rs`）**：全仓 100% `#[tauri::command]` 强制绑定 `WebviewWindow`/`Webview` 且通过前后端双向注册门禁；`toast-hud` 全局禁调；`plugin-surface:*` 强制插件存储命名空间隔离与自身窗口生命周期隔离（`require_own_plugin_surface_or_host`），严禁跨插件修改/打开他人独立窗口或调用宿主桌面控制命令。
3. **网络与凭据安全**：插件 HTTP 实施 DNS 重绑定 / SSRF 校验；`ai_openai.rs` 禁用跨站自动重定向以防 `Bearer` API Key 泄漏，落盘/上屏错误统一脱敏。

## 自动化防回归门禁（Quality Gate）

```bash
npm run test:quality-gate
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml --lib -- --test-threads=1
```

门禁覆盖：`tsc` 双项目类型检查、`check:architecture`（AST 循环依赖、层级边界、CSS/TSX Token 零泄漏、核心文件体积上限、插件 manifest/双语对称性、Rust IPC 100% 窗口守卫与前后端双向注册一致）、`check:reachability`、`eslint . --max-warnings=0`（0 errors / 0 warnings）、全量 196 项单测与契约测试、`vite build`、`test:startup-source-graph` 及 Rust 全量 `clippy` 与单元测试。
