#!/usr/bin/env node
/**
 * Standalone helper to generate the Desktop "Antigravity (免 TUN).lnk" shortcut
 * right after downloading AGY Beautify from GitHub (even before launching Antigravity once).
 */
import { createProxyBridge } from './proxy_bridge.mjs';
import { createSettingsStore, getConfigDir } from './settings.mjs';

const store = createSettingsStore();
const bridge = createProxyBridge({
  configDir: getConfigDir(),
  getSettings: () => store.read(),
});

const includeStartMenu = process.argv.includes('--start-menu');
const next = store.update({
  noTunEnabled: true,
  noTunShortcutBootstrapped: true,
  ...(includeStartMenu ? { noTunStartMenuShortcut: true } : {}),
});
const res = await bridge.ensureDesktopShortcut(next);

if (!res.ok) {
  console.error('[AGY Beautify] 生成免 TUN 桌面快捷方式失败：', res.error || '未知错误');
  process.exit(1);
}

const px = res.status?.effectiveProxy?.url || '系统代理（启动时自动检测）';
console.log('[AGY Beautify] 已成功生成桌面快捷方式：', res.desktopShortcut);
if (res.startMenuShortcut) {
  console.log('[AGY Beautify] 已同步生成开始菜单/应用程序入口：', res.startMenuShortcut);
}
console.log('[AGY Beautify] 当前探测到的本地代理：', px);
console.log('[AGY Beautify] 使用方法：保留梯子普通「系统代理」并关闭 TUN 模式，双击桌面的「Antigravity (免 TUN)」图标启动即可！（加参数 --start-menu 可同步创建开始菜单快捷方式）');
