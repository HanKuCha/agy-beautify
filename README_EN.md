<div align="center">
  <img src="assets/logo.svg" width="76" height="76" alt="AGY Beautify Logo" />
  <h1>AGY Beautify</h1>
  <p><strong>All-in-One Liquid Glass Theme, Auto-Compact Context & Token/USD Monitor Plugin for Google Antigravity 2.0</strong></p>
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

**AGY Beautify** is a zero-dependency, non-invasive native plugin for **Google Antigravity 2.0**. It never modifies `app.asar` or your Antigravity installation — disable or remove the folder anytime for a 100% clean revert.

## Key Features

- **Liquid Glass Engine & Native Titlebar Sync**: Instant `Auto / Light / Dark` switch with automatic Windows `titleBarOverlay` & opposite-tone wallpaper pairing, `Liquid Glass / Frosted / Solid` surface materials, curated light & dark wallpapers, custom image upload (picker, drag-drop, `Ctrl+V`, or local path), and a Reading Glass backdrop.
- **Bottom-Left Sidebar Dock, Quick Studio, Quota Reset Countdown & Auto-Compact (`/compact`)**: Pinned right above `Settings` in the left sidebar (collapsible to a slim single-row bar), showing live context %, a draggable **auto-compact threshold bar (`40%–95%`, default `80%`)**, one-click `⚡ Compact Now`, and real-time **5h / Weekly Quota & Reset Countdowns** (`Gemini / Claude` pool switcher) with instant post-`/compact` refresh; plus the bottom-bar `✦ xx% · ↻ XhXXm` Quick Studio pill for `<20ms` theme/glass/wallpaper switching.
- **Gemini Starlight Model & Effort Slider**: Replaces the tall native dropdown with a sleek Liquid Glass stardust effort slider directly above the composer (`Shift+Click` opens the native menu anytime).
- **Full-Pane Token & USD Monitor (`监控台`)**: Native sidebar entry opening a 3-tab analytics dashboard:
  - **Overview**: 6 KPI cards (Tokens, USD + RMB, Cache Savings, Tool Calls, Active Time, Sessions), 14-day trend bar chart, SVG Token/Timing donut chart, 20-week interactive activity heatmap, per-model cost breakdown, and live **5h / Weekly Quota & Reset Time** cards.
  - **Tools & Timings**: Side-by-side Token & Latency donuts, Top 10 Tool Calls (with duration), Top 10 Shell Commands, and Skills / Workspace breakdown.
  - **All Sessions**: Live search, workspace filters, 4 sort modes, circular SVG context gauges, and click-to-jump navigation.
- **Full-UI Auto Chinese (`zh-CN`) & Right-Click Reveal File**: `v1.6.1` expands localization across the top menu bar, all Settings tabs, Customizations, Automations, and tooltip attributes (cleanly skipping chat responses/code blocks and restoring on toggle off), alongside right-click `Open in Folder`, `Open`, `Copy Path`, and `Open in Terminal` on any file reference.
- **Built-in One-Click GitHub Release Updater**: Automatically checks `hongyanmo/agy-beautify` Releases, verifies SHA-256, atomically swaps plugin files with rollback protection, and hot-reloads in place without touching user settings or custom wallpapers.
- **Zero-Dependency Side-Panel Office Preview (`v1.7.0`)**: Clicking `.docx`, `.xlsx`, `.pptx`, `.csv`, or `.tsv` links in chat or the file tree renders them directly inside Antigravity's right-hand File Viewer (instead of *"Preview is not available"*) — supports Word headings/outline/three-line tables/embedded images with White Paper & Dark Reader modes, multi-sheet Excel/CSV grids with search & copy, responsive PowerPoint slide decks with speaker notes, **automatic live refresh when files change on disk**, and one-click launch in native Office/WPS.
- **No-TUN Proxy Bridge (`Win & macOS`)**: Automatically creates a dedicated **`Antigravity (免 TUN)`** desktop launcher (`.lnk` on Windows, native `.app` on macOS) with an **optional Start Menu / `~/Applications` shortcut toggle (`v1.7.0`)** for instant Start/Spotlight search, live HTTP CONNECT latency testing, and one-click clean revert.

## No-TUN Proxy Bridge (Windows & macOS — No TUN / Enhanced Mode Required)

1. **Auto-Generated Desktop Launcher**: After installing and enabling AGY Beautify, it automatically creates **`Antigravity (免 TUN).lnk`** (Windows) or a native zero-terminal **`Antigravity (免 TUN).app`** bundle (macOS, using `scutil --proxy` and native `.icns` icon) on your Desktop with a one-time onboarding banner.
2. **Everyday Usage**: Turn **OFF** TUN / Enhanced mode in Clash / Mihomo / Surge / v2rayN (keep only normal **System Proxy** enabled), then launch via the Desktop **`Antigravity (免 TUN)`** icon or click **Restart in No-TUN Mode** in Quick Studio / Sidecar.
3. **Need No-TUN Before First Launch?**:
   - Windows (PowerShell): `node "$env:USERPROFILE\.gemini\config\plugins\agy-beautify\sidecars\beautify_hub\setup_notun.mjs"`
   - macOS (Terminal): `node ~/.gemini/config/plugins/agy-beautify/sidecars/beautify_hub/setup_notun.mjs`
4. **Clean Revert Anytime**: Click **Restore** in `AGY Beautify → Proxy` to remove the desktop launcher and restore backed-up shortcuts or user/session env vars (`HKCU\Environment` on Windows, `launchctl` on macOS).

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

1. Download the latest `agy-beautify-v1.7.0.zip` from **Releases**.
2. Extract it into `~/.gemini/config/plugins/` so `plugin.json` lives at `~/.gemini/config/plugins/agy-beautify/plugin.json`.
3. Enable **AGY Beautify** in Antigravity's **Customizations / Plugins** panel.
4. From `v1.5.0` onward, click **Check Updates / One-Click Update** in Quick Studio, Monitor, or the Sidecar panel whenever a new GitHub Release is published.

## Tests

```bash
node --test sidecars/beautify_hub/beautify.test.mjs
```

## Privacy

100% local and offline. All token, USD, tool, and session analytics are read strictly in read-only mode from your local Antigravity SQLite files — nothing is ever sent to any external server.

## License

[MIT License](LICENSE)
