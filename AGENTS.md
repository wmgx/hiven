# hiven 项目指令

本文件补充全局 AGENTS.md，适用于本仓库（hiven）根目录。

## 语言与产物

- 默认使用中文回复和写文档。
- 文档放在 `doc/`（已忽略，不提交到本仓库）：现行规范放 `doc/current/`，迭代历史按阶段放 `doc/history/`，入口是 `doc/INDEX.md`。
- 临时文件放在 `temp/`，任务结束后删除无保留价值的中间文件。

## 产品方向（2026-10-17 用户拍板）

- 定位：**更懂你的 macOS 全能 launcher**，与 AI 融合。详见 `README.md`。
- 「懂」只来自当下上下文（前台应用、选中、剪贴板、浏览器当前页）、内容识别、AI 意图理解、用户明确设定的偏好；不做后台行为观察。
- AI 原则：本地确定性优先；AI 只做理解与兜底，不阻塞首帧和本地结果；AI 可选；发送内容事先可见；不自动执行有副作用的操作。
- macOS 是唯一平台；Windows、Linux/X11 相关代码已按用户拍板移除，不再为其它平台新增分支。
- 明确不做：工作流/自动化编排、文件全局搜索、第三方插件市场（暂不）。新增能力不得越过这些边界。

## 插件系统边界

hiven framework 是 plugin host，不是具体工具能力集合。

Framework 只负责：

```text
plugin registry / command / renderer / surface window lifecycle
launcher controller / ranking / context snapshot / foreground providers
editor primitive、Monaco instance lifecycle、decorations bridge、共享结果编辑器
OutputActions / AiSendGate / host.notify / imageAnalysis (macOS Vision OCR)
useShortcuts / useSurfaceActions / @hiven/plugin-ui 统一 UI 原语
settings / permissions / storage / clipboard / desktop control
```

Framework 不应包含：

```text
diff API
compare API
DiffSurface
CompareRenderer
TextDiffRenderer
JSON / Markdown / AST / code semantic 逻辑
line diff / semantic diff 算法
dual-pane diff layout
具体插件的 toolbar、fallback、展示文案或产品策略
```

判断口径：

```text
如果一个概念带有 diff、compare、JSON、Markdown、AST、code semantic 等产品语义，
默认不属于 framework。
```

例外（2026-10-27 用户拍板）：文本结果的**展示格式**可以由插件声明为 Markdown（`ctx.output.text(v, { format: 'markdown' })`），宿主统一渲染（`LauncherMarkdown`，基于语法树生成元素、不插入 HTML、链接不可跳转）。这只是展示格式，复制/粘贴仍用原文；Markdown 的转换、清理等产品能力仍属于插件。

同理（2026-11-18 用户拍板）：插件可声明文本结果的**高亮语言**（`ctx.output.text(v, { language: 'json' })`，任意 Monaco language id）。宿主只把 id 交给 launcher 常驻共享的结果编辑器做高亮，对所有语言一视同仁，不解析、不格式化、不校验、不自动识别内容类型；格式化等语义仍属于插件。结果编辑器内的编辑/选区只作用于宿主标准文本结果的交付文本。

## Diff 能力原则

Diff 是插件产品，不是 framework 能力。

- **打包按产品内聚，不是「一个能力一个插件」**：判断口径是「产品上该在一起就在一起」。实际 `text-diff` 就是**一个插件**，内部由 `TextDiffSurface.tsx` 在 `text` / `json-semantic` 模式间切换（JSON 两侧都可解析时才启用语义模式，否则回落文本行 diff），并**没有**独立的 `json-diff`、`markdown-diff` 插件——同一产品的多个模式/能力归同一插件，只有真正独立、互不相关的产品才各自成插件。
- 同理浏览器相关能力（开 URL、quick-open 规则、活标签、历史、聚焦）合并为**一个浏览器插件**：由 `web-open` 吸收 `browser-tabs`，扩展 / bridge 依赖的部分做成可选能力层。
- `core.diff` 不应变成 JSON-aware 默认入口；JSON parse、semantic diff、array compare mode、key order、invalid JSON fallback、JSON toolbar 和展示文案都属于**插件侧产品语义**，不在 framework。
- 插件之间仍不运行时依赖：跨插件不 import 彼此内部实现（共享纯算法走 kit，见下）。
- 多个插件共享的纯算法可以下沉到 kit，例如 `diff-kit`，但 kit 不是插件，也不是 framework API。

Kit 准入规则：

```text
1. 需要 framework 对象 -> 不进 kit。
2. 持有运行时状态或副作用 -> 不进 kit。
3. 只服务一个插件的一种产品策略 -> 不进 kit，留在插件内部。
```

允许的依赖方向：

```text
plugins -> workspace public API
plugins -> kits
workspace/framework -> 不依赖 plugins
kits -> 不依赖 workspace/framework，也不依赖 plugins
```

相关决策文档：

```text
doc/current/diff-plugin-boundary-decision.md
```

## 插件目录与协议

- 插件以目录包为基本单位，目录约定优先于冗余 manifest 配置。
- 插件入口使用固定入口文件约定，例如 `index.tsx`、`index.ts`、`index.jsx`、`index.js`、`index.mjs`；不要让 manifest 承担过多 entry/source/migration 逻辑。
- 旧脚本迁移应释放为普通 installed plugin directory，不保留用户可见的 legacy/migration 特殊语义。
- 不要长期依赖旧 command adapter；first-party 插件应显式迁移到当前 launcher/tool 协议。
- first-party 插件也要按外部插件约束实现：通过 host API / SDK 使用能力，不允许直接跨目录 import workspace/framework 内部实现。
- 如果插件缺少能力，应扩展公共 SDK/API，而不是让插件共享或引用 host 私有代码。
- 插件行为、命令、参数或 UI 发生变化时，必须同步更新版本并确保实际释放目录加载到新版本。

## 多语言与用户可见文案

- 所有用户可见文案必须走系统 i18n / locale 能力，不允许 hardcode。
- command title、description、参数 label/hint、参数选项、choice 文案、插件卡片标题、空状态、错误提示、toolbar 文案都必须支持中英文。
- Global Launcher、快捷编辑器 ⌘K 命令面板、插件页面、设置页必须使用同一套多语言管线。
- 新增或修改 first-party 插件时，必须同时补齐对应 locale key，并验证当前 locale 下展示正确。
- 禁止在插件或 framework 中直接写死中文/英文作为最终 UI 文案；临时调试文案不得进入提交。
- 原生托盘菜单文案（`src-tauri/src/lib.rs` 的 `desktop_tray_text()`）因 webview 未加载时读不到应用内 locale，允许按系统环境变量硬编码中英文双语，是唯一被认可的原生层文案例外；新增其它原生 UI 文案不得援引此例外。

## Launcher / Command 交互

- Global Launcher 是唯一全局命令入口；快捷编辑器内的 ⌘K 命令面板是唯一第二宿主（输出默认写回当前草稿），二者共享 launcher item / controller 语义，但 I/O 路径必须分离。
- 没有持久主窗口；Global Launcher 打开与关闭都不应改变原前台应用状态。
- 命令四类：直答 / 变换（命令态）/ 窗口（行尾 `↗`）/ 系统；列表行只用 `↗` 标识打开窗口去向。
- 键位：↵ 主动作；⌘↵ 在窗口编辑器内等同 ↵；⇧↵ 粘贴到前台；⌘K 更多动作；⇥ 进入次级；Esc 退一层，根层直接关闭；空输入下 ⌫ 从右往左删除输入行元素。
- 剪贴板一律不自动挂 Object Block，只通过顶部提示行（按 ⇥ 用它）或推荐动作进入；打字不自动转 Block，粘贴含换行或折行超过 4 行才转 Block。
- 输入永远在 launcher 顶部同一行：搜索词、命令 token、材料 Block、参数灰值块（`ValueChip`）；下方只放候选或结果。
- 参数、choices、动态输出必须由统一 launcher controller 承载；禁止回退到旧表单、native select 或额外弹窗。
- 输出按钮、AI 发送披露与确认、全局通知必须统一使用宿主 SDK（`OutputActions` / `AiSendGate` / `host.notify`），插件不自绘。
- 破坏性系统操作（重启、关机、关闭窗口、结束进程）必须经过确认帧，⌘数字不能越过确认帧。
- 视图尺寸统一宽度 728，插件页面统一高度 640；列表与命令态高度随内容排版。
- IME composition 必须全局处理，中文输入法 Enter 上屏不能触发命令确认。

## hiven Diff/UI 历史偏好

- Diff 在产品上首先是文本工具，不是代码审查工具，也不是 code diff。
- 如果需要自建 UI，可以由插件自建；不要因此把双栏 diff 体验吸收到 framework。
- 不要把 Monaco/code editor 的实现细节泄漏成 `CodeDiff`、`CompareRenderer` 等框架概念。
- 如果视觉体验继续迭代，先明确插件边界，再改 UI。

## 验证要求

- 只为重要逻辑编写单元测试，不为 UI 编写单元测试。
- 禁止新增源码字符串断言测试（读取 `.ts/.tsx/.rs/.css` 源码文本再用 `assert.match` / `includes` / 正则断言）；需要验证行为就 import 模块真实调用，需要约束目录边界就放进 `scripts/check-architecture.mjs`。

修改 diff、插件系统、workspace renderer 或 UI 后，至少执行：

```bash
git status --short --ignored
npm run check:architecture
git diff --check
npm run build
```

如果执行 `npm run lint`，需注意当前仓库可能存在历史 lint 问题或 ignored worktree 干扰；最终结论要区分历史问题和本次新增问题。

涉及 UI、页面跳转或插件交互的改动，统一优先通过 web validation 页面做真实浏览器验证，检查实际 DOM、画面、控制台错误和交互结果，不以构建通过代替验证。浏览器通过 desktop bridge 复用桌面的主题、语言、剪贴板历史、插件数据及受支持的原生能力；可以用多个 Tab 并行验证，但同源存储和桌面数据是共享的，执行写入、删除、粘贴、打开外部应用等有副作用操作前必须保持保守。

仅当能力依赖桌面窗口生命周期、全局快捷键、系统托盘、前台应用切换，或 browser bridge 尚未覆盖时，才补充桌面端验证，并明确记录未能通过 web 验证的范围。

## 埋点 / Telemetry（Agent 自助）

用户反馈「卡 / 慢 / 行为不对」时，**先读埋点再猜代码**，不要盲改。

### 数据落盘（always-on）

```text
~/.local/hiven/logs/launcher-perf.ndjson
```

- 前端 + native 共用同一 NDJSON；约 5MB 软轮转（`.ndjson.1`）。
- 样本字段：`ts, source, kind, label, durationMs, slow, jank, openId, details`
- **`kind`**：`behavior`（用户行为）/ `latency`（时延）/ `perf`（内部诊断）
- 每次热键 open → `openId` 会话 → close 结束

### 事件目录（节选）

| kind | label | 含义 |
|------|-------|------|
| behavior | `behavior:launcher.open` / `.close` | 打开 / 关闭（含 reason） |
| behavior | `behavior:launcher.query_change` | 输入（280ms debounce） |
| behavior | `behavior:launcher.item_select` | 选中命令/应用 |
| latency | `latency:launcher.item_execute` | 执行耗时 |
| latency | `latency:launcher.first_paint` | 唤起到首帧 |
| behavior | `behavior:clipboard.block_attach` | Object Block 挂上 |
| behavior | `behavior:object_action.execute` | Object 推荐动作 |
| behavior | `behavior:surface.open` | 打开插件 surface |
| latency | `latency:paste` | 粘贴耗时 |

API：`src/workspace/telemetry`（`trackBehavior` / `trackLatency` / `measureLatency`）。

### Agent 工作流

```bash
# 1. 请用户复现 2～3 次完整操作（打开→输入→执行→关闭）
# 2. 拉最近 open 会话（含 behavior 漏斗 + latencies）
npm run telemetry -- --last 5
# 或
npm run perf:launcher -- --last 5

# 机器可读
npm run telemetry -- --last 5 --json

# 大日志只看尾部
npm run telemetry -- --tail 3000 --last 5
```

判读优先级：

1. **`first-paint` ≥ 120ms** → 唤起 jank（remount / setState / rehydrate）。
2. **`max-execute` 高** → 命令/插件执行慢。
3. **`behavior` trail** → 还原用户路径（open→query→select→execute→close）。
4. **`rank-items×` 很高** → open 路径重复 re-rank。
5. **`event-gap` 大** → webview 唤醒慢。

DevTools：`window.__hivenLauncherPerf.opens()` / `.dump()` / `.logPath()`。

契约：`npm run test:launcher-perf-report`（报告解析）。

文档：`doc/current/launcher-perf-telemetry.md`。
