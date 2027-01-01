# hiven

**更懂你的 macOS 全能 launcher。** 一个热键唤起，搜应用、切窗口、算一下、查一下、处理手上的内容；AI 负责听懂你想做什么，把你带到对的能力上。

交互参考 Raycast / Alfred，不同在于：hiven 先看你**当下手上是什么、正在做什么**，再决定给你什么。

<p align="center"><img src="assets/screenshots/launcher.png" width="640" alt="在 launcher 中搜索「文本」，列出文本对比、行排序等工具"></p>

| 剪贴板历史 | 文本对比 |
|---|---|
| ![剪贴板历史：左侧列表，右侧预览](assets/screenshots/clipboard-history.png) | ![文本对比：两栏显示差异](assets/screenshots/text-diff.png) |

## 安装

1. 在 [Releases](https://github.com/wmgx/hiven/releases/latest) 下载安装包：Apple 芯片选 `aarch64.dmg`，Intel 选 `x64.dmg`。
2. 打开 dmg，把 Hiven 拖进「应用程序」。
3. 首次打开如果被 macOS 拦下，到「系统设置 → 隐私与安全性」中允许打开。应用使用自签名证书，未经 Apple 公证。
4. 按 <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>Space</kbd> 唤起，快捷键可在设置中修改。

自动粘贴、切换窗口和搜索前台应用菜单需要「辅助功能」权限；不授权时，结果会改为复制到剪贴板。后续版本可在应用内更新。

## 「懂你」从哪里来

| 来源 | 含义 |
|------|------|
| 当下上下文 | 前台应用、选中文本、剪贴板、浏览器当前页 |
| 内容识别 | JSON、URL、时间戳、JWT、Base64… 识别出来就直接给出可用动作 |
| 意图理解（AI） | 自然语言或模糊输入，由 AI 映射到已有能力并带上参数 |
| 你明确设定的偏好 | 收藏、别名、默认参数、快捷键 |

## AI 融合原则

1. **本地确定性优先**：能本地算出来的（计算、换算、格式化、应用搜索）不走 AI。
2. **AI 做理解和兜底，不做主路径**：本地无结果或输入是自然语言时才调用，且不阻塞首帧和本地结果。
3. **AI 是可选的**：不配置任何 AI，hiven 仍是完整可用的 launcher。
4. **发出去的内容可见**：哪些内容会发给 AI，在调用前就清楚。
5. **不替你执行有副作用的操作**：AI 只推荐，粘贴、删除、打开外部应用由你确认触发。

## 产品形态

```text
系统托盘（唯一常驻入口）
  → 全局热键打开 Global Launcher
  → 搜索 / 参数 / 结果（同一 launcher 会话）
  → host surface 原地展开：快捷编辑器 · 设置 · 插件管理
  → 插件独立 surface 窗口（Diff、剪贴板历史、翻译…）
```

没有持久主窗口。唤起和关闭不改变原前台应用状态。

## 主要能力

- **启动与切换** — 应用（含别名）、窗口、进程、前台应用菜单命令、系统命令
- **即时结果** — 算式、单位换算、汇率换算、时间与时区、URL
- **内容处理** — 编解码、格式化、JSON/CSV/YAML、行工具、正则、Hash、文本对比（含集合模式）、共享结果编辑器（支持语法高亮与编辑后交付）
- **剪贴板历史** — 后台记录、图片 Vision OCR 入库搜索、历史项回到 launcher 继续处理
- **备忘录与浏览器** — 随手记备忘录；打开网址、站点搜索、浏览器标签与历史
- **AI** — 翻译、摘要、Diff 解释、正则生成；可配置多个 OpenAI 兼容服务（自填地址与 API Key）
- **快捷编辑器** — Monaco 编辑器，支持多草稿拆分、⌘K 命令面板与 detach
- **插件** — 能力以插件目录交付；中英 i18n；内置 16 个官方插件

## 明确不做

- 工作流 / 自动化编排
- 文件全局搜索
- 第三方插件分发与市场（插件能力保留，暂不开放）
- Windows / Linux 支持（只面向 macOS）
- 截图标注、窗口布局管理、云同步账号
- 把 host 做成 code-review IDE

## 性能底线

launcher 是高频入口：唤起首帧 p90 < 120ms；本地结果不等待任何网络或 AI 请求。

## 技术栈

| 层 | 技术 |
|----|------|
| 前端 | React 19 + TypeScript + Tailwind + Zustand |
| 桌面 | Tauri v2 |
| 编辑 | Monaco（Quick Editor） |
| 发布 | GitHub Actions + Tauri Updater |

**目标平台：** macOS（arm64 / x64）。不支持 Windows 和 Linux。

## 开发

```bash
npm install
npm run tauri dev
```

质量门禁（PR / main）：

```bash
npm run test:quality-gate
```

## 构建

先安装前端依赖（`npm ci`）。原生构建还需要 Rust/Cargo 和 Xcode Command Line Tools，见 [Tauri v2 环境准备](https://v2.tauri.app/start/prerequisites/)。

### 前端产物

```bash
npm run build
```

仅构建 `dist/` 中的前端资源，不编译 Rust，也不生成桌面可执行文件或安装包。

### 本机原生可执行文件

```bash
npm run build:desktop:native        # release
npm run build:desktop:native:debug  # debug
```

两者均由 Tauri 先执行前端构建，再编译原生程序；`--no-bundle` 跳过应用包、安装包与更新包生成，也不会自动启动应用。

默认产物为 `src-tauri/target/release/hiven` 或 `src-tauri/target/debug/hiven`；设置了 `CARGO_TARGET_DIR` 等 Cargo 配置时，以构建日志中的产物路径为准。

### macOS 应用包与发布

```bash
npm run build:desktop
npm run build:desktop:debug
```

这两个原有命令固定生成 macOS `.app` / `.dmg`，沿用现有签名配置，并关闭 updater artifacts。本机只检查原生构建时，使用上面的 `build:desktop:native` 系列。

正式发布仍由 [Build & Release](.github/workflows/build.yml) 按 macOS arm64 / x64 矩阵生成发布与更新产物。

### 验证范围

原生构建通过只说明编译与链接成功，不代表 GUI、全局快捷键、系统托盘或前台应用交互已经验收，这些需要在桌面端另行验证。

## 文档

- 产品定位：`PRODUCT.md`
- 运行时架构：`ARCHITECTURE.md`
- 设计体系与规范：`DESIGN.md`
- 开发红线与验证：`AGENTS.md`

## 致谢

- [Boop](https://boop.okat.best/) — 最初的文本工具灵感  
- [Tauri](https://tauri.app/) — 跨平台桌面框架  
