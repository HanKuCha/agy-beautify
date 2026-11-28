<div align="center">
  <img src="assets/logo.svg" width="76" height="76" alt="AGY Beautify Logo" />
  <h1>AGY Beautify</h1>
  <p><strong>Google Antigravity 2.0 全能美化、液态玻璃、自动压缩上下文与 Token/美元监控插件</strong></p>
  <p>
    <a href="README.md">简体中文</a> ·
    <a href="README_EN.md">English</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Antigravity-2.0%2B-6366f1?style=flat-square" alt="Antigravity 2.0+" />
    <img src="https://img.shields.io/badge/Version-1.7.0-10b981?style=flat-square" alt="Version 1.7.0" />
    <img src="https://img.shields.io/badge/Dependencies-Zero-38bdf8?style=flat-square" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square" alt="MIT License" />
  </p>
</div>

---

**AGY Beautify** 是一款专为 **Google Antigravity 2.0** 打造的纯原生一站式美化与效率插件：不修改客户端 `app.asar` 与任何安装文件，零第三方依赖，打包不到 100 KB，卸载或关闭开关即可 100% 无损还原。

## 核心功能一览

| 模块 | 功能亮点 |
| --- | --- |
| **液态玻璃 & 深浅色主题** | `跟随系统 / 浅色 / 深色` 一键切换，自动同步 Windows 原生标题栏窗口控件与深浅色壁纸配对；支持 `液态玻璃 / 轻柔磨砂 / 纯净实体` 三种表面材质与阅读护眼玻璃底板 |
| **壁纸工作室** | 内置 5 套浅/深双风格壁纸，支持本地选图、拖拽导入、`Ctrl+V` 粘贴截图、本地路径导入与遮罩微调 |
| **快捷浮窗、左下角状态卡 & 自动压缩** | 左侧栏「设置」上方固定**左下角状态卡片**（支持一键折叠），常驻展示当前上下文占比、可拖拽自动压缩阈值进度条、`⚡ 立即压缩` 按钮与 `5 小时 / 周额度` 实时重置倒计时（支持 `Gemini / Claude` 池切换），压缩完成后立即更新占比；底栏 `✦ xx% · ↻ XhXXm` 胶囊点开可实时切换样式与查看用量 |
| **Gemini 星尘模型滑条** | 自动屏蔽原生冗长下拉菜单，在输入框上方悬浮流动星尘滑条切思考强度，支持一键切模型家族与 `⚡` 加速（`Shift+点击` 开原生菜单） |
| **左侧全屏「Token 与美元监控台」** | 分「总览 / 工具与耗时 / 全部会话」三视图，展示总 Token、美元、缓存节省、14 天趋势、Token/耗时环形图、20 周热力图、实时配额与重置时间、工具/命令/技能排行与可搜索会话卡片 |
| **全界面自动中文汉化 & 右键文件定位** | `v1.6.1` 深度补全顶部菜单栏、设置全分页（常规/应用/外观/快捷键/通知/模型/浏览器/账号/反馈等）、自定义与自动化任务全界面简体中文汉化（跳过对话正文与代码块，关闭即完整还原）；对话内任意文件右键支持打开所在文件夹、默认程序打开、复制路径与在终端打开目录 |
| **一键在线检测与热更新** | 自动检测 GitHub 最新 Release；发现新版本后在浮窗、监控台与侧边栏轻提示，支持 SHA-256 校验、一键原子覆盖与免重启热重载（完整保留个人设置与自定义壁纸） |
| **免 TUN 代理助手（Win & macOS）** | 首次启用自动在桌面生成 `Antigravity (免 TUN).lnk`（Win）/ `.app`（macOS），**`v1.7.0` 新增「同步到开始菜单 / ~/Applications」可选项**（支持 Win 键 / Spotlight 搜启动）；仅开梯子普通「系统代理」并关 TUN 即可畅连，支持直通测速与一键还原 |
| **侧边栏 Office 文档实时预览（v1.7.0 新增）** | **零第三方依赖纯原生解析**：点击对话或文件树中的 **Word (`.docx`) / Excel (`.xlsx`) / PowerPoint (`.pptx`) / `.csv` / `.tsv`** 直接在右侧预览面板渲染，支持中文论文三线表、多工作表切换与搜索、PPT 逐页/连续双模式、白纸/深色阅读切换与**文件改动自动实时刷新**，一键调本机 Office / WPS 打开 |

---

## 实机预览

### 1. 深色 / 浅色液态玻璃主题

<table>
  <tr>
    <td width="50%">
      <img src="docs/screenshots/01_dark_liquid_glass.png" alt="深海液态 · 暗夜模式" />
      <p align="center">深海液态 · 暗夜模式</p>
    </td>
    <td width="50%">
      <img src="docs/screenshots/04_light_liquid_glass.png" alt="液态琉璃 · 浅色模式" />
      <p align="center">液态琉璃 · 浅色模式</p>
    </td>
  </tr>
</table>

### 2. 底栏快捷美化浮窗、配额重置倒计时 & 上下文自动压缩

所有外观开关、材质切换、预设与壁纸均实时生效；下方内置 **上下文压缩卡片**，支持手动 `⚡ 立即压缩` 以及左右拖动圆点设定触发阈值（例如拖到 `70%`，上下文超过 `70%` 且本轮对话结束后自动执行 `/compact`）。切到 **「用量速览」** 标签可实时查看 5 小时/周模型配额、精确重置倒计时，并在底部一键检测 GitHub 新版本。

<table>
  <tr>
    <td width="54%">
      <img src="docs/screenshots/03_quick_studio_compact.png" alt="快捷美化浮窗与上下文自动压缩进度条" />
      <p align="center">快捷美化 & 自动压缩进度条</p>
    </td>
    <td width="46%">
      <img src="docs/screenshots/08_quick_usage_updater.png" alt="用量速览、实时配额重置倒计时与一键更新" />
      <p align="center">用量速览、配额重置倒计时 & 检查更新</p>
    </td>
  </tr>
</table>

### 3. Gemini 星尘模型与思考强度滑条

<p align="center">
  <img src="docs/screenshots/02_gemini_starlight_picker.png" width="560" alt="Gemini 星尘模型滑条" />
</p>

### 4. 左侧全屏「Token 与美元监控台」（三视图）

#### 总览（6 指标卡 + 14 天趋势 + 环形图 + 20 周热力图 + 模型费用排行）
<img src="docs/screenshots/05_monitor_overview.png" alt="监控台总览视图" />

#### 工具与耗时（Token/耗时双环形图 + 工具调用 / 命令执行 / 技能调用排行）
<img src="docs/screenshots/06_monitor_insights.png" alt="监控台工具与耗时视图" />

#### 全部会话（实时搜索 + 工作区筛选 + 排序 + 上下文环形图 + 点击直达会话）
<img src="docs/screenshots/07_monitor_sessions.png" alt="监控台全部会话视图" />

---

## 快速安装

### 方式一：Git Clone 直接安装（推荐）

**Windows (PowerShell)：**
```powershell
git clone https://github.com/hongyanmo/agy-beautify.git "$env:USERPROFILE\.gemini\config\plugins\agy-beautify"
```

**macOS / Linux：**
```bash
git clone https://github.com/hongyanmo/agy-beautify.git ~/.gemini/config/plugins/agy-beautify
```

### 方式二：下载 Release 压缩包手动安装

1. 前往本仓库的 **Releases** 页面下载最新压缩包（如 `agy-beautify-v1.7.0.zip`）。
2. 解压到 Antigravity 插件目录，确保目录结构如下：
   - Windows: `%USERPROFILE%\.gemini\config\plugins\agy-beautify\plugin.json`
   - macOS / Linux: `~/.gemini/config/plugins/agy-beautify/plugin.json`
3. 重启或打开 Antigravity，在左侧 **「自定义 / 插件」** 中启用 **AGY Beautify** 即可生效。

---

## 免 TUN 代理助手（Windows & macOS 均支持，告别 TUN 虚拟网卡）

Antigravity 底层 `language_server` 默认不读取系统代理（Windows WinINet / macOS 系统网络代理），导致很多用户必须开着 Clash / Mihomo / Surge 的 TUN（增强）模式。**AGY Beautify `v1.6.0+`** 内置了零侵入的跨平台免 TUN 代理助手：

- **自动生成桌面启动图标（推荐，零操作）**：
  - **Windows**：首次启用插件会自动在桌面生成 **`Antigravity (免 TUN).lnk`**（无黑框静默启动器，**不修改**原程序与原快捷方式），并在右下角弹出引导卡片；
  - **macOS**：首次启用插件会自动在桌面生成原生 **`Antigravity (免 TUN).app`** 应用包（自动继承 Antigravity 原生图标、零终端弹窗、纯原生 `scutil --proxy` 实时读取系统代理，兼容 ClashX / Clash Verge / Surge `6152` / V2Box 等），同样弹出引导卡片。
- **日常使用只需 2 步**：
  1. 代理软件只需开启普通 **「系统代理」**，**可以放心关闭 TUN / 增强模式**；
  2. 点击弹窗/面板里的 **「⚡ 重启进入免 TUN 模式」**，或以后直接双击桌面 **`Antigravity (免 TUN)`** 图标启动即可畅连。
- **首次启动前就想免 TUN？（未打开 Antigravity 时一键生成桌面图标）**：
  - **Windows (PowerShell)**：
    ```powershell
    node "$env:USERPROFILE\.gemini\config\plugins\agy-beautify\sidecars\beautify_hub\setup_notun.mjs"
    ```
  - **macOS (Terminal)**：
    ```bash
    node ~/.gemini/config/plugins/agy-beautify/sidecars/beautify_hub/setup_notun.mjs
    ```
- **两种模式 & 随时一键还原**：
  - **模式一（默认推荐）**：专属免 TUN 启动器（Windows 生成 `.lnk` 并可选备份接管官方快捷方式；macOS 生成原生 `.app`），仅对 Antigravity 生效、零污染其他软件；
  - **模式二（可选）**：同步用户级/会话级环境变量（Windows 写入用户级环境变量；macOS 通过 `launchctl setenv` 同步，让 Dock / 聚焦搜索直接启动原图标也能免 TUN）；
  - 在 `AGY Beautify 侧边栏 → 代理功能` 中随时可点击 **「🖥 生成/修复桌面图标」**、**「🔍 测试代理连通性」**（同时显示真实往返 RTT 与冷建连耗时）或 **「↩ 一键还原」**。

### 后续如何更新（v1.5.0+）

- **自动一键更新（推荐）**：从 `v1.5.0` 起内置 GitHub Release 更新器。有新版本发布时，底栏快捷浮窗、监控台顶栏与侧边栏 **「代理功能」** 面板底部都会出现更新提示，点击 **「一键更新」** 即可自动下载、SHA-256 校验、覆盖并热重载生效，**你的个人配置与自定义壁纸完全保留**。
- **手动检查更新**：点开底栏 `✦` 浮窗 →「用量速览」底部的 **「检查更新」**，或在侧边栏控制台中点击 **「检查更新」**。

---

## 目录结构

```text
agy-beautify/
├── plugin.json                      # Antigravity 插件清单
├── assets/logo.svg                  # 插件图标
├── skills/agy-beautify/SKILL.md     # Agent 技能描述
├── sidecars/beautify_hub/
│   ├── sidecar.json                 # Sidecar 注册配置
│   ├── server.mjs                   # 侧边栏控制台服务与 CDP 桥接
│   ├── injector.mjs                 # 页面实时注入引擎（液态玻璃/星尘滑条/浮窗/监控台/自动压缩/汉化/右键）
│   ├── telemetry.mjs                # 本地 SQLite 会话解析（Token/美元/耗时/工具/命令/技能/热力图）
│   ├── settings.mjs                 # 设置持久化、预设方案与壁纸管理
│   ├── i18n_dict.mjs                # 简体中文界面词典
│   ├── office_preview.mjs           # 零依赖 Office 文档实时解析引擎（Word/Excel/PPT/CSV）
│   ├── path_utils.mjs               # 跨平台本地路径解析与文件管理器定位
│   ├── updater.mjs                  # GitHub Release 检测、SHA-256 校验与原子热更新引擎
│   ├── proxy_bridge.mjs             # 免 TUN 代理助手（自动生成桌面快捷方式、系统代理探测、专属无黑框启动器、一键备份还原与测速）
│   ├── setup_notun.mjs              # 独立脚本：未打开 Antigravity 前也能一键生成桌面「Antigravity (免 TUN)」快捷方式
│   ├── ui_html.mjs & ui_script.mjs  # 侧边栏美化控制台界面
│   └── beautify.test.mjs            # Node 原生单元测试
└── docs/screenshots/                # README 预览截图
```

---

## 运行单元测试

本插件使用 Node.js 内置测试模块，无需安装任何依赖：

```bash
node --test sidecars/beautify_hub/beautify.test.mjs
```

---

## 隐私与安全说明

- **100% 本地离线**：监控台展示的所有 Token、美元费用、工具调用、命令统计与会话记录，均直接只读解析自你本机的 Antigravity SQLite 文件，**不会向任何第三方服务器发送数据**。
- **零侵入可逆**：不修改 Antigravity 客户端安装目录或 `app.asar`；关闭插件开关或删除插件文件夹即可完全恢复原生界面。
- **费用说明**：监控台中的美元费用基于主流模型公开 API 单价结合本机真实 Token 消耗记录计算，便于直观感知用量与缓存节省。

---

## License

[MIT License](LICENSE)
