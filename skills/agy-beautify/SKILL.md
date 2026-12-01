---
name: agy-beautify
description: 管理与控制 AGY Beautify 全能模块化美化套件（首次安装欢迎与 13 项功能模块自主 DIY 向导、外部 DeepSeek Harness CLI 子代理编排与会话级硬开关控制窗、智能插件冲突检测与一键避让、运行中实时思维链与心跳提示、Linux/macOS/Windows 全平台免 TUN 代理助手、侧边栏 Word/Excel/PPT/CSV 文档实时预览、左侧导航栏 Token 与美元费用监控台、快捷浮窗实时切换液态玻璃/深浅色/壁纸/主题字体、配额重置倒计时与高亮 tok/s 速率、上下文一键与自定义阈值自动压缩、Gemini 星尘模型滑条、全界面中文汉化、文件右键定位与 GitHub Release 一键热更新）。当用户提到美化包、模块化、DIY 模块、外部子代理、DeepSeek Harness、dsh、插件冲突检测、欢迎向导、思维链、Linux 适配、免 TUN、代理、开始菜单快捷方式、侧边栏预览 Word/Excel/PPT、监控台、美元费用、液态玻璃、深色浅色、换壁纸、字体、自动压缩上下文、配额重置时间、Gemini 模型滑条、检查更新或汉化时触发。
---

# AGY Beautify（Antigravity 模块化全能美化与效率套件）

将 13 项核心能力全部拆分为独立可勾选的零入侵模块，内置首次安装欢迎/DIY 向导、插件冲突检测引擎与 DeepSeek Harness CLI 外部子代理编排控制台，支持与其他美化、汉化或效率插件和平共存。

## 快捷入口

- **外部 CLI 子代理编排（DeepSeek Harness / `dsh`）**：内嵌会话级硬开关控制窗（附属于当前对话底栏 `🤖 DSH` 按钮 + 侧边栏「子代理」页），自动识别本机 DeepSeek Harness 桌面内置 CLI 与已登录账号（零弹窗、免全局安装、免填 API Key 亦可复用登录态）。开启后通过 `PreInvocation` Hook + `agy-dsh-subagent` MCP 工具（`dsh_run` / `dsh_status` / `dsh_stop` / `dsh_info`）让主模型按需把重度代码调研、批量编写与长链路排错派发给 DeepSeek CLI 以节省主模型 Token；关闭后由 `PreToolUse` Hook 与 MCP 双层硬拦截，仅允许 Antigravity 内置子代理。支持只读/工作区可写/自动三档权限上限、流式日志与一键强杀进程树。

- **全功能模块化 DIY & 首次安装欢迎向导**：首次安装自动弹出 3 步液态玻璃向导（① 欢迎介绍与冲突预检 → ② 13 项功能模块 DIY 勾选与一键方案 → ③ 插件冲突检测报告与一键避让）；关闭「外观美化」等任意模块即彻底移除对应样式注入与事件监听，实现零残留共存。
- **官方版本状态 & 一键安全模式/卸载**：自动识别 Windows / macOS / Linux 官方客户端版本与页面 DOM 锚点健康状态；遇到官方大版本更新异常可一键进入「安全模式」（13 项模块全部静音）或「一键彻底卸载」（自动还原快捷方式/环境变量、零残留）。
- **插件冲突检测中心**：自动静态扫描 `~/.gemini/config/plugins`、读取插件启停状态、检测外部底层代理（Windows `version.dll`/`winhttp.dll`、macOS `DYLD_INSERT_LIBRARIES`/`.dylib`、Linux `LD_PRELOAD`）并结合实时页面 DOM 探针，精准列出「本插件模块 ⚡ 外部插件」冲突对照、技术证据与一键避让开关。
- **运行中实时思维链与心跳提示**：长任务执行时实时展示当前思考摘要、正在调用的工具与连接心跳，避免只看计时器以为掉线。
- **侧边栏 Office 文档实时预览**：点击对话或文件树中的 `.docx` / `.xlsx` / `.pptx` / `.csv` / `.tsv` 文档时，纯原生零依赖渲染，文件变动自动刷新。
- **跨平台免 TUN 代理与 CLI 代理（Windows / macOS / Linux）**：零 VBS 依赖、不改 `app.asar`，系统代理开启时云对话原生直通；自动生成桌面与应用菜单入口，支持智能关闭保留调试端口、一键修复调试端口与命令行 `agy` CLI 代理包装脚本（`agy-proxy.cmd` / `agy-proxy.sh`）。
- **左下角状态卡片**：固定在左侧栏「设置」上方，展示实时上下文占用、可拖拽自动压缩阈值、醒目分色 **`tok/s` 输出速率条**，以及 `5 小时 / 周额度` 配额重置倒计时。
- **底栏 `✦ xx%` 快捷浮窗**：实时切换深浅色、液态玻璃/轻柔磨砂/纯净实体、预设与壁纸，并内置 **`🧩 模块 / ⚠ 冲突`** 快捷入口直达 DIY 与冲突管理弹窗。
- **左侧导航栏「监控台」**：展示总 Token、美元、缓存节省、14 天趋势、热力图、工具 TOP 10 与全部会话统计。
- **侧边栏控制台**：[AGY Beautify](sidecar://agy-beautify/beautify_hub/)
- **管理插件开关**：[AGY Beautify](customization://agy-beautify)
