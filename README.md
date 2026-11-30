<div align="center">
  <img src="assets/logo.svg" width="76" height="76" alt="AGY Beautify Logo" />
  <h1>AGY Beautify</h1>
  <p><strong>Google Antigravity 2.0 模块化全能美化、插件冲突检测、免 TUN/CLI 代理与 Token/首字速度监控套件</strong></p>
  <p>
    <a href="README.md">简体中文</a> ·
    <a href="README_EN.md">English</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Antigravity-2.0%2B-6366f1?style=flat-square" alt="Antigravity 2.0+" />
    <img src="https://img.shields.io/badge/Version-2.0.1-10b981?style=flat-square" alt="Version 2.0.1" />
    <img src="https://img.shields.io/badge/Platform-Win%20%7C%20macOS%20%7C%20Linux-0ea5e9?style=flat-square" alt="Windows | macOS | Linux" />
    <img src="https://img.shields.io/badge/Dependencies-Zero-38bdf8?style=flat-square" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square" alt="MIT License" />
  </p>
</div>

---

**AGY Beautify v2.0.1** 是一款专为 **Google Antigravity 2.0** 打造的纯原生、零侵入模块化美化与效率套件：支持 **Windows / macOS / Linux** 全平台，零第三方依赖，不修改客户端 `app.asar` 与任何程序文件，**零封号风险**；全部 12 项功能均可按需自由勾选 DIY，关闭即零残留，卸载一键还原。

## v2.0.1 热修更新

- **实时样式探针防误报（针对 #6）**：为 Antigravity 首页原生 `[data-testid="home-greeting"]` 毛玻璃组件及 React 挂载的内置 `<style>` 增加白名单，并收紧主题冲突判定规则（仅在命中全局容器或覆写 `--background:` 变量定义时触发，不再因局部组件读取 `var(--background)` 而误报 `inline-style(2830B)`）。
- **已移除/停用插件页面残留识别 & 一键清理**：自动监听 `~/.gemini/config/plugins` 与 `config.json` 实时变更；当外部插件被移除或停用但当前窗口尚未重载、导致其运行时仍在内存中残留时，明确标示为「窗口内存残留」并提供 **「🧹 一键清理残留」**（无需禁用本插件模块或重启客户端）。
- **官方版本号精准识别（`44.9.1` → `2.36.0`）**：优先以只读方式解析 `resources/app.asar` 内的真实客户端版本（而非根目录 Electron 运行时 `version` 文件），并平滑兼容旧版本缓存不误弹升级警告。
- **热重载样式标签去重**：`ensureUtilStyle()` 复用已有 `#agy-beautify-util-style` 节点，避免重复堆积。

## v2.0.0 重磅亮点

- **全功能模块化 DIY & 首次安装 3 步欢迎向导**：首次安装自动零干扰悬停并弹出 3 步液态玻璃向导（① 欢迎介绍与冲突预检 → ② 12 项功能独立勾选与一键方案 → ③ 冲突报告与一键避让），无论你只想用免 TUN、监控台还是美化，都能精准客制化、与其他美化插件和平共存。
- **双层插件冲突检测中心**：自动静态扫描 `~/.gemini/config/plugins`、读取插件启停状态、检测外部底层代理（Windows `version.dll` / `winhttp.dll`、macOS `DYLD_INSERT_LIBRARIES` / `.dylib`、Linux `LD_PRELOAD`）并结合实时页面 DOM 探针，清晰指出「本插件哪个模块 ⚡ 哪款外部插件冲突」并支持一键避让。
- **官方版本状态、安全模式 & 一键彻底卸载**：自动识别三端 Antigravity 官方客户端版本号与核心 DOM 锚点健康度；官方大版本升级遇兼容异常时可一键进入 **「安全模式（全部 12 项静音）」** 或 **「一键彻底卸载」**（自动还原快捷方式与环境变量，零残留）。
- **监控台新增「调用明细」面板（时间 · 速度 · 首字 TTFT）**：新增 10 列可观测性调用日志表（`时间 / 应用 / 供应商 / 模型 / 成本 / 新增输入 / 输出 / 缓存命中 / 速度 tok/s / 首字 TTFT`），顶部展示平均速度、平均首字与 P95 首字，支持搜索、按模型筛选、4 维排序、分页与点击跳转会话。
- **运行中实时思维链与步骤心跳提示**：长任务执行时实时显示当前思考摘要、正在调用的工具与连接心跳，告别“只看运行时间以为掉线”的焦虑。
- **全平台免 TUN 代理 & CLI 代理深度升级（Windows / macOS / Linux）**：
  - **Windows 100% 零 VBS 依赖**：彻底告别 `.vbs` / `wscript.exe`，完美兼容 Windows 11 24H2+；
  - **修复系统代理下云对话不显示**：开启系统代理时 Electron 原生直通，同时自动为 `language_server` 与子进程注入代理与 `[::1]` 环回放行；
  - **智能还原 & 一键修复调试端口**：关闭免 TUN 时默认保留 `--remote-debugging-port=0` 避免汉化/仪表失灵；缺失调试端口时顶部自动弹出修复横幅（Windows 补齐 `.lnk` / Linux 自动生成 `~/.local/share/applications/antigravity.desktop` 覆写 / macOS 一键调试重启与终端命令复制）；
  - **命令行 CLI 代理支持**：支持模式二环境变量同步、一键复制终端代理命令，以及零全局污染的独立包装脚本 `agy-proxy.cmd` / `agy-proxy.sh`。
- **上下文自动压缩防重修复（Fixes #4）**：修复主智能体派发后台子智能体或异步任务耗时超过 60 秒时，自动压缩向 Queued Messages 连续塞入两次 `/compact` 的问题（结合队列检测、后台子智能体忙碌态识别与 SQLite `completedCompactCount` 严格防重）。
- **macOS 深度沉浸、表格防溢出、浅色模式与 `tok/s` 高亮升级**：修复 macOS 卡片边到边沉浸与宽 Markdown 表格溢出、完善浅色模式对比度，并在左下角状态卡新增醒目分色 **`tok/s` 输出速率条**。

---

## 12 项独立模块一览（支持自由 DIY）

| 分类 | 模块 | 功能亮点 |
| --- | --- | --- |
| **视觉美学** | **🎨 液态玻璃与壁纸美化** | `跟随系统 / 浅色 / 深色` 一键切换，自动同步标题栏与浅/深壁纸配对；`液态玻璃 / 轻柔磨砂 / 纯净实体` 材质、宽表防溢出、支持选图/拖拽/`Ctrl+V / ⌘V` 与 `~/` 路径导入；关闭即 100% 零样式残留 |
| **视觉美学** | **🔤 全界面自动汉化** | 覆盖顶部菜单、设置全分页、自定义与自动化任务的实时简体中文汉化（跳过对话正文与代码块，关闭即刻还原英文） |
| **交互增强** | **✦ Gemini 星尘模型滑条** | 输入框正上方悬浮星尘滑条切思考深度与模型家族（`Shift+点击` 开原生菜单） |
| **交互增强** | **🧠 运行中实时思维链** | 长任务执行时实时展示思考摘要、当前调用工具与心跳计时，防止误判掉线 |
| **效率控制** | **⚡ 上下文自动压缩** | 手动一键 `/compact` + 可拖拽阈值自动压缩，内置子智能体与排队队列四层防重 |
| **效率控制** | **📊 左下角配额与状态卡** | 固定在左侧栏「设置」上方（可折叠），展示上下文占用、醒目 **`tok/s` 速率条**与 `5 小时 / 周额度` 重置倒计时 |
| **效率控制** | **📈 左侧全屏监控台** | 四视图：**总览 / 调用明细（时间·速度·首字 TTFT） / 工具与耗时 / 全部会话**，全本地只读解析 SQLite |
| **效率控制** | **💊 底栏快捷胶囊** | 底栏 `✦ xx% · tok/s` 浮窗，快切深浅色/液态玻璃/壁纸，内置 `🧩 模块 / ⚠ 冲突` 直达入口 |
| **办公文档** | **📄 侧边栏 Office 实时预览** | 零依赖纯原生渲染 Word (`.docx`) / Excel (`.xlsx`) / PowerPoint (`.pptx`) / `.csv` / `.tsv`，支持三线表、多工作表搜索与改动自动刷新 |
| **系统工具** | **📂 文件右键定位** | 跨平台右键打开所在文件夹（Win Explorer / macOS Finder / Linux D-Bus 与多文件管理器回退）、默认程序打开、复制路径与多终端打开目录 |
| **网络系统** | **🌐 跨平台免 TUN & CLI 代理** | 支持 Windows / macOS / Linux 桌面与应用菜单免 TUN 启动器、云对话原生直通、CLI 代理包装脚本与直通测速 |
| **维护更新** | **🔄 GitHub 一键热更新** | 自动检测 GitHub Release（macOS/Linux 自动走系统代理）、SHA-256 校验、原子覆盖与免重启热重载 |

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

### 4. 左侧全屏「Token 与美元监控台」（总览 / 调用明细 / 工具与耗时 / 全部会话）

<img src="docs/screenshots/05_monitor_overview.png" alt="监控台总览视图" />
<img src="docs/screenshots/06_monitor_insights.png" alt="监控台工具与耗时视图" />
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

1. 前往本仓库 **Releases** 页面下载最新安装包 **`agy-beautify-v2.0.1.zip`**。
2. 解压到 Antigravity 插件目录，确保清单路径正确：
   - Windows: `%USERPROFILE%\.gemini\config\plugins\agy-beautify\plugin.json`
   - macOS / Linux: `~/.gemini/config/plugins/agy-beautify/plugin.json`
3. 打开 Antigravity 并在左侧 **「自定义 / 插件」** 中启用 **AGY Beautify**，首次启动会自动弹出 **3 步模块化 DIY 欢迎向导**。

---

## 免 TUN 代理 & CLI 代理（Windows / macOS / Linux 全支持）

Antigravity 底层 `language_server` 默认不读取系统代理，**AGY Beautify v2.0.0** 提供零侵入、零 VBS 依赖的三端免 TUN 方案：

- **桌面与应用菜单免 TUN 入口**：
  - **Windows**：纯原生 PowerShell 静默启动器（**零 `.vbs` 依赖**，支持 Win11 24H2+），自动生成 `Antigravity (免 TUN).lnk`（可选同步开始菜单）；
  - **macOS**：自动生成原生无终端 `Antigravity (免 TUN).app`（自动继承原生图标、`scutil --proxy` 实时探测系统代理，可选同步 `~/Applications`）；
  - **Linux**：自动生成标准 Freedesktop `Antigravity (免 TUN).desktop`（自动兼容 GNOME `gsettings` / KDE Plasma `kioslaverc`，自动设置 GNOME 桌面信任并可选同步 `~/.local/share/applications`）。
- **日常使用只需 2 步**：
  1. 代理软件保留普通 **「系统代理」**，**放心关闭 TUN / 增强模式**；
  2. 点击 **「⚡ 重启进入免 TUN 模式」**，或以后直接双击桌面 **`Antigravity (免 TUN)`** 图标即可畅连（系统代理模式下云对话原生直通）。
- **命令行 `agy` CLI 代理**：
  - 开启 **模式二** 同步用户/会话环境变量后新开终端即自动生效；
  - 若不想影响全局终端，可在 `侧边栏 → 代理功能` 一键复制单次代理命令，或直接调用零污染独立包装脚本：
    - Windows：`"%USERPROFILE%\.gemini\config\agy-beautify\proxy-launcher\agy-proxy.cmd" agy`
    - macOS / Linux：`~/.gemini/config/agy-beautify/proxy-launcher/agy-proxy.sh agy`
- **未打开 Antigravity 前一键生成桌面入口**：
  ```bash
  node ~/.gemini/config/plugins/agy-beautify/sidecars/beautify_hub/setup_notun.mjs
  ```

---

## 目录结构

```text
agy-beautify/
├── plugin.json                      # Antigravity 插件清单
├── assets/logo.svg                  # 插件图标
├── skills/agy-beautify/SKILL.md     # Agent 技能描述
├── sidecars/beautify_hub/
│   ├── sidecar.json                 # Sidecar 注册配置
│   ├── server.mjs                   # 侧边栏服务、安全模式、一键卸载与 CDP 桥接
│   ├── injector.mjs                 # 页面实时注入引擎（12 模块 DIY/向导/液态玻璃/调用明细/思维链/防重压缩/汉化/右键）
│   ├── conflict_detector.mjs        # 双层插件冲突检测与官方客户端版本/DOM 锚点健康自检
│   ├── telemetry.mjs                # 本地只读 SQLite 解析（Token/美元/逐次调用日志/TTFT/速度/思维链/热力图）
│   ├── settings.mjs                 # 模块开关持久化、预设方案与壁纸管理
│   ├── i18n_dict.mjs                # 简体中文界面词典
│   ├── office_preview.mjs           # 零依赖 Office 文档实时解析引擎（Word/Excel/PPT/CSV）
│   ├── path_utils.mjs               # 三端本地路径解析、文件定位与多终端启动
│   ├── updater.mjs                  # GitHub Release 检测、SHA-256 校验与原子热更新引擎
│   ├── proxy_bridge.mjs             # 三端免 TUN 与 CLI 代理桥接（零 VBS/云对话直通/CDP 修复/备份还原）
│   ├── setup_notun.mjs              # 独立脚本：未打开 Antigravity 前一键生成桌面免 TUN 入口
│   ├── ui_html.mjs & ui_script.mjs  # 侧边栏控制台界面（外观/模块冲突/用量仪表/代理功能/右键定位）
│   └── beautify.test.mjs            # Node 原生单元测试（18 项全覆盖）
└── docs/screenshots/                # README 预览截图
```

---

## 运行单元测试

本插件使用 Node.js 内置测试模块，无需安装任何依赖：

```bash
node --test sidecars/beautify_hub/beautify.test.mjs
```

---

## 隐私与账号安全说明

- **零封号风险**：严格遵循官方插件/Sidecar 机制，**不修改** Antigravity 可执行文件与 `app.asar`、**不注入**任何 DLL/dylib、不读取或外传账号 Token/Cookie/API Key；配额仅通过官方本机回环接口低频缓存读取，不伪造高频接口请求。
- **100% 本地离线**：监控台所有 Token、美元、首字耗时、工具调用与会话数据均只读解析自本机 Antigravity SQLite 文件，绝不上传第三方服务器。
- **随时一键还原/卸载**：支持「一键安全模式」或「一键彻底卸载」，自动还原快捷方式与环境变量，零残留。

---

## License

[MIT License](LICENSE)
