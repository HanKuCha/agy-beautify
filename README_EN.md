<div align="center">
  <img src="assets/logo.svg" width="76" height="76" alt="AGY Beautify Logo" />
  <h1>AGY Beautify</h1>
  <p><strong>Modular Liquid Glass Theme, Plugin Conflict Detector, Cross-Platform No-TUN/CLI Proxy & Token/TTFT Monitor for Google Antigravity 2.0</strong></p>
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

**AGY Beautify v2.0.1** is a zero-dependency, non-invasive, fully modular native plugin for **Google Antigravity 2.0** across **Windows, macOS, and Linux**. It never patches `app.asar` or client binaries, carries zero account-ban risk, and lets you enable or disable every single one of its 12 modules with zero CSS/event residue.

## What's New in v2.0.1

- **Eliminate Live Style Probe False Positives (ref #6)**: Whitelists Antigravity's native `[data-testid="home-greeting"]` and React-owned internal `<style>` nodes, and tightens theme conflict matching to require actual global selectors or CSS variable assignments (`--background:`) rather than scoped components reading `var(--background)`.
- **Real-Time Plugin Watch & 1-Click Orphaned DOM Residue Cleanup**: Automatically watches `~/.gemini/config/plugins` and `config.json` changes; when a removed/disabled plugin still leaves a zombie runtime in an un-reloaded Antigravity window, clearly labels it as window memory residue and offers **1-Click Residue Cleanup** without disabling your module or restarting Antigravity.
- **Accurate Official Client Version Detection (`2.36.0` vs Electron `44.9.1`)**: Reads Antigravity's real app version read-only from `resources/app.asar` `package.json` ahead of the Electron runtime `version` file, with smooth migration from legacy `44.9.1` cached state.
- **Hot-Reload Style Deduplication**: Reuses and deduplicates `#agy-beautify-util-style` across runtime reloads.

## What's New in v2.0.0

- **12-Module DIY & 3-Step First-Run Welcome Wizard**: Brand-new installations pause cleanly with zero interference until you pick your modules in a Liquid Glass wizard (Welcome & conflict pre-scan → 12 independent checkboxes + 1-click profiles → Conflict report & 1-click avoid). Disabling Appearance removes 100% of styles/wallpapers/titlebar overrides so you can freely coexist with other theme plugins.
- **Dual-Layer Plugin Conflict Detection Center**: Combines static inspection of `~/.gemini/config/plugins` (respecting `config.json` enabled/disabled state), environment proxy library checks (Windows `version.dll` / `winhttp.dll`, macOS `DYLD_INSERT_LIBRARIES` / `.dylib`, Linux `LD_PRELOAD`), and a live DOM injection probe with 1-click conflict avoidance.
- **Official Antigravity Version Status, Safe Mode & 1-Click Safe Uninstall**: Detects installed official client version across Windows/macOS/Linux plus live DOM anchor health; includes 1-click **Safe Mode** (silences all 12 modules) and **1-Click Safe Uninstall** (restores shortcuts/env vars and removes plugin files cleanly).
- **Monitor Per-Request Call Logs (`调用明细`)**: New 10-column observability table (`Time | App | Provider | Model | Cost | New Input | Output | Cache Hit | Speed tok/s | TTFT`) with Avg Speed, Avg TTFT & P95 TTFT KPI cards, model/search filters, 4 sort modes, pagination, click-to-jump to conversation, plus a 6-row preview card on Overview.
- **Live Chain-of-Thought & Running Tool Heartbeat**: Streams current thinking summary, active tool call, and heartbeat indicator during long-running turns so you never wonder whether the agent stalled.
- **Zero-VBS Cross-Platform No-TUN & CLI Proxy (Windows / macOS / Linux)**:
  - Eliminated all VBScript (`.vbs` / `wscript.exe`) for full Windows 11 24H2+ compatibility;
  - Fixed Cloud Conversations sync under System Proxy via native WinINet / CFNetwork / GNOME / KDE passthrough and `[::1]` loopback bypass;
  - Smart restore preserves `--remote-debugging-port=0` by default (preventing translation/dashboard loss), paired with an auto-shown CDP Repair banner (Windows `.lnk`, Linux `~/.local/share/applications/antigravity.desktop` override, macOS signed-app restart & command copy);
  - Built-in CLI proxy support via user/session env sync, 1-click terminal commands, and zero-pollution `agy-proxy.cmd` / `agy-proxy.sh` wrappers.
- **Subagent-Safe Auto-Compact Deduplication (Fixes #4)**: 4-layer protection inspecting `[data-testid="queued-messages-card"]` (`queuedUserInputs` / `pendingUserInputs`), active background subagent/task spinners, SQLite `hasPendingCompact`, and `completedCompactCount` prevents duplicate `/compact` submissions even when background subagents run for several minutes.
- **macOS Edge-to-Edge Immersion, Table Overflow Containment, Light Mode Fixes & Prominent `tok/s` Dock**: Fixes wide Markdown table overflow and Light Mode contrast on macOS/Windows/Linux, and highlights live output speed (`tok/s`) inside the bottom-left sidebar dock.

## Installation

### Option 1: Git Clone

**Windows (PowerShell):**
```powershell
git clone https://github.com/hongyanmo/agy-beautify.git "$env:USERPROFILE\.gemini\config\plugins\agy-beautify"
```

**macOS / Linux:**
```bash
git clone https://github.com/hongyanmo/agy-beautify.git ~/.gemini/config/plugins/agy-beautify
```

### Option 2: Release ZIP

1. Download **`agy-beautify-v2.0.1.zip`** from **Releases**.
2. Extract into `~/.gemini/config/plugins/` so `plugin.json` lives at `~/.gemini/config/plugins/agy-beautify/plugin.json`.
3. Enable **AGY Beautify** in Antigravity's **Customizations / Plugins** panel and customize your modules in the Welcome Wizard.

## Tests

```bash
node --test sidecars/beautify_hub/beautify.test.mjs
```

## Privacy & Safety

- **100% Local & Read-Only**: All Token, USD, TTFT, speed, tool, and session analytics are read locally from Antigravity's SQLite files — nothing is ever sent to any external server.
- **Zero-Invasion & Reversible**: Never modifies Antigravity binaries, `app.asar`, or credentials; supports 1-click Safe Mode and 1-click clean uninstall.

## License

[MIT License](LICENSE)
