import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { detectOfficialAntigravityVersion, readPackageVersionFromAsar, scanPluginConflicts } from './conflict_detector.mjs';
import { translateUiText } from './i18n_dict.mjs';
import {
  evaluateAutoCompactGuard,
  inspectQueuedItemIsCompact,
  isForeignThemeStyle,
  resolveDevToolsPortFile,
} from './injector.mjs';
import { isOfficePreviewable, previewOfficeFile, statOfficeFile } from './office_preview.mjs';
import {
  buildExplorerSelectArgs,
  buildLinuxRevealCommand,
  buildLinuxTerminalCommand,
  posixPathToFileUrl,
  resolveRevealTarget,
  uriOrPathToLocal,
} from './path_utils.mjs';
import {
  buildPosixCliProxySh,
  buildPosixLauncherSh,
  buildWindowsLauncherPs1,
  DEFAULT_NO_PROXY,
  detectActiveTunAdapter,
  detectRunningProcessProxy,
  ensureCdpArgs,
  ensureDesktopShortcutOnly,
  normalizeProxyUrl,
  patchDesktopExecWithCdp,
  readLinuxUserEnvState,
  repairLinuxCdpDesktopEntry,
  repairWindowsCdpShortcuts,
  restoreLinuxCdpDesktopEntry,
  syncLinuxDesktopEntries,
  syncLinuxUserEnv,
  syncMacDesktopApp,
  syncWindowsShortcuts,
  testProxyConnectivity,
  writeLauncherFiles,
} from './proxy_bridge.mjs';
import {
  createSettingsStore,
  DEFAULT_SETTINGS,
  deleteCustomWallpaper,
  getPresetPatch,
  importWallpaperFromLocalPath,
  listWallpapers,
  MODULE_PROFILES,
  MODULES_CATALOG,
  ONBOARDING_VERSION,
  PRESETS,
  resolveWallpaperDataUri,
  saveCustomWallpaper,
} from './settings.mjs';
import {
  createTelemetryEngine,
  detectModelProvider,
  estimatePostCompactContext,
  estimateRequestCostUsd,
  extractPrimaryCommand,
  extractThoughtFromStepPayload,
  formatToolStepLabel,
  normalizeModelFamily,
  parseQuotaGroups,
} from './telemetry.mjs';
import { applyUpdateFromZip, compareSemver, pickReleaseZipAsset } from './updater.mjs';
import { createSidebarScript } from './ui_script.mjs';

test('i18n dictionary translates exact and patterned Antigravity UI strings', () => {
  assert.equal(translateUiText('New Conversation'), '新建对话');
  assert.equal(translateUiText('Workspace'), '工作区');
  assert.equal(translateUiText('View'), '查看');
  assert.equal(translateUiText('Window'), '窗口');
  assert.equal(translateUiText('Interface Layout'), '界面布局');
  assert.equal(translateUiText('Software Engineering'), '软件工程');
  assert.equal(
    translateUiText('When toggled on, Antigravity collects usage data to help Google enhance performance and features.'),
    '开启后，Antigravity 将收集使用数据以帮助 Google 改进性能与功能。',
  );
  assert.equal(
    translateUiText('You have used some of your 5-hour limit, it will fully refresh in 4 hours, 2 minutes.'),
    '你已使用部分 5 小时额度，将在 4 小时 2 分钟后完全重置。',
  );
  assert.equal(translateUiText('Worked for 18s'), '已工作 18s');
  assert.equal(translateUiText('3 files changed'), '已变更 3 个文件');
  assert.equal(translateUiText('4/5 steps'), '4/5 步骤');
  assert.equal(translateUiText('Unrelated arbitrary code foo()'), null);
});

test('wallpapers provide curated light/dark themes (without gta6) and support upload, path import and delete', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-beautify-wp-'));
  try {
    const builtIns = listWallpapers(dir);
    assert.ok(!builtIns.some(w => w.id === 'gta6'));
    assert.ok(builtIns.some(w => w.id === 'liquid-prism-light' && w.tone === 'light'));
    assert.ok(builtIns.some(w => w.id === 'sakura-mist-light' && w.tone === 'light'));
    assert.ok(builtIns.some(w => w.id === 'deep-ocean-glass' && w.tone === 'dark'));
    assert.ok(builtIns.some(w => w.id === 'gemini-aurora' && w.tone === 'dark'));
    assert.ok(resolveWallpaperDataUri('deep-ocean-glass', dir).startsWith('data:image/svg+xml;base64,'));

    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const customId = saveCustomWallpaper('my-bg.png', png1x1, dir);
    assert.equal(customId, 'custom:my-bg.png');
    assert.ok(resolveWallpaperDataUri(customId, dir).startsWith('data:image/png;base64,'));
    assert.equal(deleteCustomWallpaper(customId, dir), true);
    assert.equal(resolveWallpaperDataUri(customId, dir), '');

    const srcFile = join(dir, 'local_sample.png');
    writeFileSync(srcFile, Buffer.from(png1x1, 'base64'));
    const importedId = importWallpaperFromLocalPath(srcFile, join(dir, 'custom_store'));
    assert.equal(importedId, 'custom:local_sample.png');
    assert.ok(resolveWallpaperDataUri(importedId, join(dir, 'custom_store')).startsWith('data:image/png;base64,'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings store persists Liquid Glass, sidebar monitor, presets and migrates legacy gta6', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-beautify-cfg-'));
  try {
    const cfgPath = join(dir, 'settings.json');
    const store = createSettingsStore(cfgPath);
    const init = store.read();
    assert.equal(init.geminiModelPicker, true);
    assert.equal(init.autoChinese, true);
    assert.equal(init.wallpaperId, 'deep-ocean-glass');
    assert.equal(init.showSidebarMonitor, true);
    assert.equal(init.showSidebarDock, true);
    assert.equal(init.sidebarDockCollapsed, false);
    assert.equal(init.themeMode, 'dark');
    assert.equal(init.glassStyle, 'liquid');
    assert.equal(init.autoCompactEnabled, false);
    assert.equal(init.autoCompactThreshold, 80);

    // Auto-compact threshold clamping check
    store.update({ autoCompactEnabled: true, autoCompactThreshold: 70 });
    assert.equal(store.read().autoCompactEnabled, true);
    assert.equal(store.read().autoCompactThreshold, 70);
    store.update({ autoCompactThreshold: 10 });
    assert.equal(store.read().autoCompactThreshold, 40);
    store.update({ autoCompactThreshold: 120 });
    assert.equal(store.read().autoCompactThreshold, 95);

    // Legacy gta6 migration check
    store.update({ wallpaperId: 'gta6', activePreset: 'gta-neon' });
    assert.equal(store.read().wallpaperId, 'deep-ocean-glass');
    assert.equal(store.read().activePreset, 'liquid-dark');

    assert.ok(PRESETS.length >= 5);
    const lightPreset = getPresetPatch('liquid-light');
    assert.equal(lightPreset.themeMode, 'light');
    store.update(lightPreset);
    store.recordReveal({ path: 'C:\\a.py', folder: 'C:\\', name: 'a.py' });
    const reloaded = createSettingsStore(cfgPath).read();
    assert.equal(reloaded.themeMode, 'light');
    assert.equal(reloaded.activePreset, 'liquid-light');
    assert.equal(reloaded.recentReveals[0].path, 'C:\\a.py');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('path_utils resolves Windows file URIs and explorer select args cleanly', () => {
  assert.equal(
    uriOrPathToLocal('file:///c%3A/Users/demo/my%20doc.md#L10-L20', { platform: 'win32' }),
    'C:\\Users\\demo\\my doc.md',
  );
  assert.deepEqual(buildExplorerSelectArgs('C:\\My Dir\\a.txt'), ['/select,"C:\\My Dir\\a.txt"']);
  const res = resolveRevealTarget('C:\\Work\\missing.txt', {
    platform: 'win32',
    statImpl: p => {
      if (p === 'C:\\Work') return { isDirectory: () => true };
      throw new Error('ENOENT');
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.fallback, true);
  assert.equal(res.folderPath, 'C:\\Work');
});

test('telemetry engine estimates USD cost, cache savings, achievements and reads real local DBs', () => {
  assert.equal(normalizeModelFamily('Gemini 4 Neon (XHigh)'), 'Gemini 4 Neon');
  const cost = estimateRequestCostUsd({ modelDisplayName: 'Gemini 4 Neon (XHigh)', uncachedIn: 1_000_000, cachedIn: 2_000_000, totalOut: 100_000 });
  assert.equal(Math.round(cost.totalUsd * 100) / 100, 4.5); // 2.5 + 0.5 + 1.5
  assert.equal(Math.round(cost.savedUsd * 100) / 100, 4.5); // 2M * (2.5 - 0.25)

  const engine = createTelemetryEngine();
  const dash = engine.getUsageDashboard();
  assert.ok(dash.scannedConversations >= 1);
  assert.equal(dash.daily14.length, 14);
  assert.equal(dash.heatmap.length, 140);
  assert.ok(dash.totals.all.tokens > 0);
  assert.ok(dash.totals.all.costUsd > 0);
  assert.ok(dash.totals.all.toolCalls >= 0);
  assert.ok(typeof dash.totals.all.timings?.totalSec === 'number');
  assert.ok(Array.isArray(dash.totals.all.topTools));
  assert.ok(Array.isArray(dash.totals.all.topCommands));
  assert.ok(Array.isArray(dash.byWorkspace));
  assert.ok(Array.isArray(dash.conversations));
  assert.ok(dash.achievement.title.length > 0);
  assert.ok(Array.isArray(dash.topConversations));

  const parsedQuotas = parseQuotaGroups({
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.7, resetTime: '2026-12-03T07:20:03Z' },
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.66, resetTime: '2026-11-26T17:20:03Z' },
          ],
        },
      ],
    },
  });
  assert.equal(parsedQuotas.length, 1);
  assert.equal(parsedQuotas[0].windows[0].window, '5h');
  assert.equal(parsedQuotas[0].windows[0].label, '5 小时');
  assert.equal(parsedQuotas[0].windows[0].resetTime, '2026-11-26T17:20:03Z');
  assert.equal(parsedQuotas[0].windows[1].window, 'weekly');
});

test('updater compares semver, picks release zip assets, and applies atomic verified zip updates', async () => {
  assert.equal(compareSemver('1.5.0', '1.4.0'), 1);
  assert.equal(compareSemver('v1.10.0', '1.9.9'), 1);
  assert.equal(compareSemver('v1.4.0', '1.4.0'), 0);
  assert.equal(compareSemver('1.3.9', '1.4.0'), -1);

  const asset = pickReleaseZipAsset({
    tag_name: 'v1.5.0',
    assets: [
      { name: 'notes.txt', browser_download_url: 'https://example.com/notes.txt' },
      {
        name: 'agy-beautify-v1.5.0.zip',
        browser_download_url: 'https://example.com/agy-beautify-v1.5.0.zip',
        size: 102400,
        digest: 'sha256:' + 'a'.repeat(64),
      },
    ],
  });
  assert.equal(asset.name, 'agy-beautify-v1.5.0.zip');
  assert.equal(asset.sha256, 'a'.repeat(64));

  // End-to-end atomic zip update test inside an isolated temp sandbox
  const { execFileSync } = await import('node:child_process');
  const { createHash } = await import('node:crypto');
  const { existsSync, mkdirSync, readFileSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'agy-beautify-upd-test-'));
  try {
    const installedDir = join(root, 'installed');
    mkdirSync(join(installedDir, 'sidecars', 'beautify_hub'), { recursive: true });
    writeFileSync(join(installedDir, 'plugin.json'), JSON.stringify({ name: 'agy-beautify', version: '1.4.0' }));
    writeFileSync(join(installedDir, 'sidecars', 'beautify_hub', 'server.mjs'), '// v1.4.0\n');

    const pkgSrc = join(root, 'pkg', 'agy-beautify');
    mkdirSync(join(pkgSrc, 'sidecars', 'beautify_hub'), { recursive: true });
    writeFileSync(join(pkgSrc, 'plugin.json'), JSON.stringify({ name: 'agy-beautify', version: '1.5.0' }));
    writeFileSync(join(pkgSrc, 'sidecars', 'beautify_hub', 'server.mjs'), '// v1.5.0 updated\n');

    const zipPath = join(root, 'agy-beautify-v1.5.0.zip');
    if (process.platform === 'win32') {
      execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', 'Compress-Archive -Path $env:SRC -DestinationPath $env:DST -Force'],
        { env: { ...process.env, SRC: pkgSrc, DST: zipPath }, windowsHide: true },
      );
    } else {
      execFileSync('zip', ['-qr', zipPath, 'agy-beautify'], { cwd: join(root, 'pkg') });
    }
    const sha = createHash('sha256').update(readFileSync(zipPath)).digest('hex');

    // Wrong SHA-256 must fail before touching installedDir
    await assert.rejects(
      () => applyUpdateFromZip({ zipPath, pluginDir: installedDir, expectedSha256: '0'.repeat(64) }),
      /SHA-256/,
    );
    assert.equal(JSON.parse(readFileSync(join(installedDir, 'plugin.json'), 'utf8')).version, '1.4.0');

    // Valid SHA-256 upgrades files cleanly and removes .update-in-progress lock
    const res = await applyUpdateFromZip({ zipPath, pluginDir: installedDir, expectedSha256: sha });
    assert.equal(res.ok, true);
    assert.equal(res.version, '1.5.0');
    assert.equal(JSON.parse(readFileSync(join(installedDir, 'plugin.json'), 'utf8')).version, '1.5.0');
    assert.equal(readFileSync(join(installedDir, 'sidecars', 'beautify_hub', 'server.mjs'), 'utf8'), '// v1.5.0 updated\n');
    assert.equal(existsSync(join(installedDir, '.update-in-progress')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('proxy_bridge normalizes proxy URLs, detects TUN/env state, generates launchers, and backs up/restores shortcuts cleanly', async () => {
  // Guard against unescaped newlines/tokens inside sidecar script template literal
  assert.doesNotThrow(() => new Function(createSidebarScript()));
  assert.equal(normalizeProxyUrl('127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(normalizeProxyUrl('http=127.0.0.1:7890;https=127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(normalizeProxyUrl('socks5://127.0.0.1:10808/'), 'socks5://127.0.0.1:10808');
  assert.equal(normalizeProxyUrl('http://127.0.0.1:7897; rm -rf /'), '');
  assert.equal(normalizeProxyUrl('not-a-proxy'), '');

  const tunYes = detectActiveTunAdapter({ Mihomo: [{ family: 'IPv4', address: '198.18.0.1', internal: false }] });
  assert.equal(tunYes.active, true);
  const tunNo = detectActiveTunAdapter({ WLAN: [{ family: 'IPv4', address: '192.168.1.5', internal: false }] });
  assert.equal(tunNo.active, false);

  const runYes = detectRunningProcessProxy({ HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: DEFAULT_NO_PROXY, NODE_USE_ENV_PROXY: '1' });
  assert.equal(runYes.injected, true);
  assert.equal(runYes.proxyUrl, 'http://127.0.0.1:7897');
  assert.equal(runYes.nodeUseEnvProxy, true);
  assert.equal(detectRunningProcessProxy({}).injected, false);

  // Dead local port connectivity check must fail gracefully without throwing
  const failProbe = await testProxyConnectivity('http://127.0.0.1:1', 'daily-cloudcode-pa.googleapis.com', 1200);
  assert.equal(failProbe.ok, false);

  // Isolated sandbox test for launcher file generation + Windows shortcut wrap & byte-accurate restore
  const { existsSync, mkdirSync, readFileSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const root = mkdtempSync(join(tmpdir(), 'agy-beautify-proxy-test-'));
  try {
    const cfgDir = join(root, 'cfg');
    const fakeExe = join(root, 'Antigravity.exe');
    writeFileSync(fakeExe, 'mock');
    const built = writeLauncherFiles({
      configDir: cfgDir,
      settings: { noTunEnabled: true, noTunSource: 'auto', noTunProxyUrl: 'http://127.0.0.1:7897', noTunNoProxy: DEFAULT_NO_PROXY },
      antigravityExe: fakeExe,
    });
    assert.equal(existsSync(built.cfgPath), true);
    assert.equal(existsSync(built.entryPath), true);
    const savedCfg = JSON.parse(readFileSync(built.cfgPath, 'utf8'));
    assert.equal(savedCfg.enabled, true);
    assert.equal(savedCfg.proxyUrl, 'http://127.0.0.1:7897');

    if (process.platform === 'win32') {
      const fakeDesktop = join(root, 'Desktop');
      mkdirSync(fakeDesktop, { recursive: true });
      const fakeLnk = join(fakeDesktop, 'Antigravity.lnk');
      execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut($env:LNK); $s.TargetPath = $env:EXE; $s.Arguments = $env:ARG; $s.Save()',
        ],
        { env: { ...process.env, LNK: fakeLnk, EXE: fakeExe, ARG: '--remote-debugging-port=0' }, windowsHide: true },
      );

      // Non-invasive first-run bootstrap: creates ONLY "Antigravity (免 TUN).lnk" with --agy-force-notun without mutating official Antigravity.lnk
      const bootRes = await ensureDesktopShortcutOnly({
        configDir: cfgDir,
        antigravityExe: fakeExe,
        vbsPath: built.entryPath,
        shortcutTargets: [fakeLnk],
        desktopDir: fakeDesktop,
      });
      assert.equal(bootRes.ok, true);
      assert.equal(bootRes.created, true);
      assert.equal(bootRes.preservedArgs, '--remote-debugging-port=0');
      assert.equal(existsSync(join(fakeDesktop, 'Antigravity (免 TUN).lnk')), true);
      const untouchedTarget = execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', '(New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK).TargetPath'],
        { env: { ...process.env, LNK: fakeLnk }, encoding: 'utf8', windowsHide: true },
      ).trim();
      assert.equal(untouchedTarget.toLowerCase(), fakeExe.toLowerCase());
      const deskArgs = execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', '(New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK).Arguments'],
        { env: { ...process.env, LNK: join(fakeDesktop, 'Antigravity (免 TUN).lnk') }, encoding: 'utf8', windowsHide: true },
      ).trim();
      assert.match(deskArgs, /--agy-force-notun/);

      // Wrap shortcut (ZERO VBScript — pure PowerShell WindowStyle=7!)
      const wrapRes = await syncWindowsShortcuts({
        enable: true,
        configDir: cfgDir,
        antigravityExe: fakeExe,
        ps1Path: built.entryPath,
        shortcutTargets: [fakeLnk],
        desktopDir: fakeDesktop,
      });
      assert.equal(wrapRes.ok, true);
      assert.equal(existsSync(join(fakeDesktop, 'Antigravity (免 TUN).lnk')), true);
      assert.equal(existsSync(join(built.launcherDir, 'shortcut_backup.json')), true);
      assert.equal(existsSync(join(built.launcherDir, 'launch_antigravity_notun.vbs')), false);
      assert.equal(existsSync(join(built.launcherDir, 'agy-proxy.cmd')), true);
      assert.equal(wrapRes.preservedArgs, '--remote-debugging-port=0');

      const wrappedTarget = execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', '(New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK).TargetPath'],
        { env: { ...process.env, LNK: fakeLnk }, encoding: 'utf8', windowsHide: true },
      ).trim();
      assert.match(wrappedTarget, /powershell\.exe$/i);
      assert.ok(!/wscript\.exe/i.test(wrappedTarget), 'must never depend on deprecated VBScript wscript.exe');

      // Smart Restore (keepDebugPort: true) preserves --remote-debugging-port=0 so i18n/dashboard keep working!
      const smartRestore = await syncWindowsShortcuts({
        enable: false,
        configDir: cfgDir,
        desktopDir: fakeDesktop,
        keepDebugPort: true,
      });
      assert.equal(smartRestore.ok, true);
      assert.equal(existsSync(join(fakeDesktop, 'Antigravity (免 TUN).lnk')), false);
      const smartRestoredArgs = execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', '(New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK).Arguments'],
        { env: { ...process.env, LNK: fakeLnk }, encoding: 'utf8', windowsHide: true },
      ).trim();
      assert.match(smartRestoredArgs, /--remote-debugging-port=0/);

      // Full Clean Restore (keepDebugPort: false) removes backup cleanly
      const restoreRes = await syncWindowsShortcuts({
        enable: false,
        configDir: cfgDir,
        desktopDir: fakeDesktop,
        keepDebugPort: false,
      });
      assert.equal(restoreRes.ok, true);
      assert.equal(existsSync(join(fakeDesktop, 'Antigravity (免 TUN).lnk')), false);
      assert.equal(existsSync(join(built.launcherDir, 'shortcut_backup.json')), false);

      const restoredTarget = execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', '(New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK).TargetPath'],
        { env: { ...process.env, LNK: fakeLnk }, encoding: 'utf8', windowsHide: true },
      ).trim();
      assert.equal(restoredTarget.toLowerCase(), fakeExe.toLowerCase());

      // Dedicated CDP repair helper (no No-TUN, just adds --remote-debugging-port=0)
      const emptyLnk = join(root, 'OfficialEmpty.lnk');
      execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', '$ws=New-Object -ComObject WScript.Shell; $s=$ws.CreateShortcut($env:LNK); $s.TargetPath=$env:EXE; $s.Arguments=""; $s.Save()'],
        { env: { ...process.env, LNK: emptyLnk, EXE: fakeExe }, windowsHide: true },
      );
      const repCdp = await repairWindowsCdpShortcuts({ configDir: cfgDir, antigravityExe: fakeExe, shortcutTargets: [emptyLnk], desktopDir: fakeDesktop });
      assert.equal(repCdp.ok, true);
      const repairedArgs = execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', '(New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK).Arguments'],
        { env: { ...process.env, LNK: emptyLnk }, encoding: 'utf8', windowsHide: true },
      ).trim();
      assert.match(repairedArgs, /--remote-debugging-port=0/);
    }

    // Cloud-safe Windows PS1 & POSIX SH launcher verification
    const winPs1 = buildWindowsLauncherPs1();
    assert.match(winPs1, /if \(-not \$fromSys\)/);
    assert.match(winPs1, /--proxy-bypass-list=localhost;127\.0\.0\.1;\[::1\];<local>/);
    assert.match(winPs1, /--remote-debugging-port=0/);
    assert.deepEqual(ensureCdpArgs(['--foo']), ['--remote-debugging-port=0', '--foo', '--remote-debugging-address=127.0.0.1']);

    // macOS pure-bash launcher & native .app desktop bundle creation + clean removal
    const posixSh = buildPosixLauncherSh();
    assert.match(posixSh, /scutil --proxy/);
    assert.match(posixSh, /--agy-force-notun/);
    assert.match(posixSh, /FROM_SYS/);
    assert.match(posixSh, /6152/);
    assert.ok(!posixSh.includes('exec node -e'), 'macOS launcher must not depend on node in Finder PATH');

    const macDesk = join(root, 'MacDesktop');
    const fakeMacAppRes = join(root, 'FakeMacApp', 'Contents', 'Resources');
    const fakeMacBin = join(root, 'FakeMacApp', 'Contents', 'MacOS', 'Antigravity');
    mkdirSync(macDesk, { recursive: true });
    mkdirSync(fakeMacAppRes, { recursive: true });
    mkdirSync(join(root, 'FakeMacApp', 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(fakeMacAppRes, 'electron.icns'), 'mock-icns');
    writeFileSync(fakeMacBin, '#!/bin/sh\n');

    const macRes = syncMacDesktopApp({
      enable: true,
      antigravityExe: fakeMacBin,
      shPath: '/tmp/launch_antigravity_notun.sh',
      desktopDir: macDesk,
    });
    assert.equal(macRes.ok, true);
    assert.equal(macRes.created, true);
    assert.equal(macRes.iconCopied, true);
    assert.equal(existsSync(join(macRes.desktopShortcut, 'Contents', 'Info.plist')), true);
    assert.equal(existsSync(join(macRes.desktopShortcut, 'Contents', 'Resources', 'AppIcon.icns')), true);
    const macLauncher = readFileSync(join(macRes.desktopShortcut, 'Contents', 'MacOS', 'launcher'), 'utf8');
    assert.match(macLauncher, /--agy-force-notun/);

    const macDel = syncMacDesktopApp({ enable: false, desktopDir: macDesk });
    assert.equal(macDel.ok, true);
    assert.equal(macDel.removed, true);
    assert.equal(existsSync(macRes.desktopShortcut), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('telemetry immediately reflects post-/compact context drop before the next user turn', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdirSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'agy-beautify-compact-test-'));

  const encodeVarint = n => {
    const out = [];
    let v = BigInt(n);
    while (v >= 0x80n) {
      out.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    out.push(Number(v));
    return Buffer.from(out);
  };
  const pbVarint = (fn, val) => Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(val)]);
  const pbBytes = (fn, buf) => {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
    return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(b.length), b]);
  };
  const makeGenRow = ({ uncachedIn, cachedIn, replyTokens, maxCtx, stepIdx }) => {
    const usage = Buffer.concat([
      pbVarint(2, uncachedIn),
      pbVarint(3, replyTokens),
      pbVarint(5, cachedIn),
      pbVarint(10, replyTokens),
    ]);
    const m10 = pbVarint(4, maxCtx);
    const m9 = pbBytes(10, m10);
    const m1 = Buffer.concat([pbBytes(4, usage), pbBytes(9, m9), pbBytes(21, 'Gemini 4 Neon (XHigh)')]);
    return Buffer.concat([pbBytes(1, m1), pbVarint(2, stepIdx)]);
  };

  try {
    const convDir = join(root, 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, 'conv-compact-demo.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, metadata blob, step_payload blob);
      CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob);
    `);

    // Turn 1: fresh baseline (~28K)
    db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (1, 14, 3), (2, 15, 3)').run();
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(
      makeGenRow({ uncachedIn: 28_500, cachedIn: 0, replyTokens: 500, maxCtx: 512_000, stepIdx: 2 }),
    );
    // Turn N: grew to 340K (~66.5%)
    db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (10, 15, 3)').run();
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (1, ?)').run(
      makeGenRow({ uncachedIn: 3_000, cachedIn: 337_000, replyTokens: 1_000, maxCtx: 512_000, stepIdx: 10 }),
    );

    const engine = createTelemetryEngine({ conversationDirs: [convDir] });
    const before = engine.getConversationMetrics('conv-compact-demo');
    assert.equal(before.compacted, false);
    assert.ok(before.contextPct > 60 && before.contextPct < 70);

    // User triggers /compact -> step 12 (step_type=23, status=3) completes, NO new gen_metadata row yet!
    const compactMeta = pbBytes(9, Buffer.concat([pbVarint(3, 5165), pbVarint(9, 71), pbVarint(10, 5094)]));
    const compactPayload = pbBytes(30, pbBytes(5, '<summary>Compacted context</summary>'.repeat(100)));
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (11, 14, 3, NULL, NULL), (12, 23, 3, ?, ?)').run(
      compactMeta,
      compactPayload,
    );

    const immediatelyAfter = engine.getConversationMetrics('conv-compact-demo');
    assert.equal(immediatelyAfter.compacted, true);
    assert.ok(immediatelyAfter.usedContext > 30_000 && immediatelyAfter.usedContext < 40_000);
    assert.ok(immediatelyAfter.contextPct < 10, `expected <10% right after compact, got ${immediatelyAfter.contextPct}%`);

    // Next user turn produces actual gen_metadata row -> seamlessly switches back to server-reported tokens
    db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (13, 14, 3), (14, 15, 3)').run();
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (2, ?)').run(
      makeGenRow({ uncachedIn: 36_800, cachedIn: 0, replyTokens: 900, maxCtx: 512_000, stepIdx: 14 }),
    );
    const nextTurn = engine.getConversationMetrics('conv-compact-demo');
    assert.equal(nextTurn.compacted, false);
    assert.equal(nextTurn.usedContext, 37_700);

    // Direct helper check
    const est = estimatePostCompactContext({ firstGenCtx: 28_500, maxContext: 512_000, prevUsedContext: 340_000, compactMetaBuf: compactMeta });
    assert.equal(est, 28_500 + 5094);
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Helper: minimal valid Deflate ZIP builder for OOXML unit tests
function buildTestZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
    const compBuf = deflateRawSync(dataBuf);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, compBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + compBuf.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

test('office_preview parses docx (with three-line tables & headings), xlsx (sheets/merges/dates), pptx (slides/notes), csv and legacy files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-office-test-'));
  try {
    assert.equal(isOfficePreviewable('file:///c:/demo/report.docx'), true);
    assert.equal(isOfficePreviewable('file:///c:/demo/deck.pptx'), true);
    assert.equal(isOfficePreviewable('file:///c:/demo/sheet.xlsx'), true);
    assert.equal(isOfficePreviewable('file:///c:/demo/index.js'), false);

    // 1. Word (.docx) with heading + academic three-line table + gridSpan
    const docxPath = join(dir, '三线表测试.docx');
    const docxZip = buildTestZip({
      'word/styles.xml': `<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`,
      'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>底盘选型对比</w:t></w:r></w:p>
        <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>关键结论</w:t></w:r><w:r><w:t>：采用三线表排版</w:t></w:r></w:p>
        <w:tbl>
          <w:tblPr><w:tblBorders>
            <w:top w:val="single" w:sz="12" w:color="000000"/>
            <w:bottom w:val="single" w:sz="12" w:color="000000"/>
            <w:left w:val="none"/><w:right w:val="none"/><w:insideV w:val="none"/><w:insideH w:val="none"/>
          </w:tblBorders></w:tblPr>
          <w:tr><w:trPr><w:tblHeader/></w:trPr>
            <w:tc><w:tcPr><w:tcBorders><w:bottom w:val="single" w:sz="6" w:color="000000"/></w:tcBorders></w:tcPr><w:p><w:r><w:t>型号</w:t></w:r></w:p></w:tc>
            <w:tc><w:tcPr><w:tcBorders><w:bottom w:val="single" w:sz="6" w:color="000000"/></w:tcBorders></w:tcPr><w:p><w:r><w:t>载重</w:t></w:r></w:p></w:tc>
          </w:tr>
          <w:tr>
            <w:tc><w:p><w:r><w:t>WAVE ROVER</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>4.5 kg</w:t></w:r></w:p></w:tc>
          </w:tr>
        </w:tbl>
      </w:body></w:document>`,
    });
    writeFileSync(docxPath, docxZip);
    const docRes = previewOfficeFile(docxPath);
    assert.equal(docRes.ok, true);
    assert.equal(docRes.kind, 'docx');
    assert.equal(docRes.stats.tables, 1);
    assert.equal(docRes.outline.length, 1);
    assert.equal(docRes.outline[0].text, '底盘选型对比');
    assert.match(docRes.html, /<h1[^>]*>底盘选型对比<\/h1>/);
    assert.match(docRes.html, /border-top:1\.50pt solid #000000/);
    assert.match(docRes.html, /border-left:none/);
    assert.match(docRes.html, /WAVE ROVER/);

    // 2. Excel (.xlsx) with shared strings, mergeCells, date & percentage formats
    const xlsxPath = join(dir, '预算表.xlsx');
    const xlsxZip = buildTestZip({
      'xl/workbook.xml': `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="总览" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      'xl/sharedStrings.xml': `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>项目名称</t></si><si><t>AGY Beautify</t></si></sst>`,
      'xl/styles.xml': `<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts><font/></fonts><fills><fill/></fills><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="10"/></cellXfs></styleSheet>`,
      'xl/worksheets/sheet1.xml': `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>日期</t></is></c><c r="C1" t="inlineStr"><is><t>命中率</t></is></c></row>
          <row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" s="1"><v>45658</v></c><c r="C2" s="2"><v>0.938</v></c></row>
        </sheetData>
        <mergeCells><mergeCell ref="A3:C3"/></mergeCells>
      </worksheet>`,
    });
    writeFileSync(xlsxPath, xlsxZip);
    const xlRes = previewOfficeFile(xlsxPath);
    assert.equal(xlRes.ok, true);
    assert.equal(xlRes.kind, 'xlsx');
    assert.equal(xlRes.sheets.length, 1);
    assert.equal(xlRes.sheets[0].name, '总览');
    assert.equal(xlRes.sheets[0].rows[0][0].v, '项目名称');
    assert.equal(xlRes.sheets[0].rows[1][0].v, 'AGY Beautify');
    assert.equal(xlRes.sheets[0].rows[1][1].v, '2025-01-01');
    assert.equal(xlRes.sheets[0].rows[1][2].v, '93.8%');

    // 3. PowerPoint (.pptx) with 16:9 slide, shape text & speaker notes
    const pptxPath = join(dir, '方案汇报.pptx');
    const pptxZip = buildTestZip({
      'ppt/presentation.xml': `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
      'ppt/_rels/presentation.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`,
      'ppt/slides/slide1.xml': `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="609600" y="685800"/><a:ext cx="10972800" cy="1371600"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:rPr b="1" sz="3600"/><a:t>第一页核心亮点</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      'ppt/slides/_rels/slide1.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
      'ppt/notesSlides/notesSlide1.xml': `<?xml version="1.0"?><p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>这里重点介绍免 TUN 功能</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
    });
    writeFileSync(pptxPath, pptxZip);
    const pptRes = previewOfficeFile(pptxPath);
    assert.equal(pptRes.ok, true);
    assert.equal(pptRes.kind, 'pptx');
    assert.equal(pptRes.slides.length, 1);
    assert.match(pptRes.slides[0].elements[0].html, /第一页核心亮点/);
    assert.match(pptRes.slides[0].notes, /这里重点介绍免 TUN 功能/);

    // 4. CSV + Legacy .doc + statOfficeFile
    const csvPath = join(dir, '数据.csv');
    writeFileSync(csvPath, '\ufeff名称,数值,说明\n"A,1",42,"正常"\n', 'utf8');
    const csvRes = previewOfficeFile(csvPath);
    assert.equal(csvRes.ok, true);
    assert.equal(csvRes.kind, 'xlsx');
    assert.equal(csvRes.sheets[0].rows[1][0].v, 'A,1');

    const legacyPath = join(dir, 'old.doc');
    writeFileSync(legacyPath, 'legacy binary placeholder');
    const legRes = previewOfficeFile(legacyPath);
    assert.equal(legRes.ok, true);
    assert.equal(legRes.kind, 'legacy');

    const st = statOfficeFile(docxPath);
    assert.equal(st.ok, true);
    assert.ok(st.size > 0 && st.mtimeMs > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('proxy_bridge Start Menu / ~/Applications shortcut option creates and removes cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-startmenu-test-'));
  try {
    const deskDir = join(dir, 'Desktop');
    const smDir = join(dir, 'StartMenu');
    const appsDir = join(dir, 'Applications');
    mkdirSync(deskDir, { recursive: true });
    mkdirSync(smDir, { recursive: true });
    mkdirSync(appsDir, { recursive: true });

    // Cross-platform macOS .app bundle test (works on Windows & macOS!)
    const fakeSh = join(dir, 'launch.sh');
    writeFileSync(fakeSh, '#!/bin/bash\n', 'utf8');
    const macOn = syncMacDesktopApp({
      enable: true,
      shPath: fakeSh,
      desktopDir: deskDir,
      includeStartMenu: true,
      appsDir,
    });
    assert.equal(macOn.ok, true);
    assert.equal(existsSync(join(deskDir, 'Antigravity (免 TUN).app')), true);
    assert.equal(existsSync(join(appsDir, 'Antigravity (免 TUN).app')), true);
    assert.ok(macOn.startMenuShortcut.endsWith('Antigravity (免 TUN).app'));

    const macSmOff = syncMacDesktopApp({
      enable: true,
      shPath: fakeSh,
      desktopDir: deskDir,
      includeStartMenu: false,
      appsDir,
    });
    assert.equal(macSmOff.ok, true);
    assert.equal(existsSync(join(deskDir, 'Antigravity (免 TUN).app')), true);
    assert.equal(existsSync(join(appsDir, 'Antigravity (免 TUN).app')), false);

    // Windows isolated Desktop + StartMenu shortcut test
    if (process.platform === 'win32') {
      const fakeExe = join(dir, 'Antigravity.exe');
      const fakeVbs = join(dir, 'launch_antigravity_notun.vbs');
      writeFileSync(fakeExe, '');
      writeFileSync(fakeVbs, '');
      const onRes = await ensureDesktopShortcutOnly({
        configDir: dir,
        antigravityExe: fakeExe,
        vbsPath: fakeVbs,
        shortcutTargets: [],
        desktopDir: deskDir,
        includeStartMenu: true,
        startMenuDir: smDir,
      });
      assert.equal(onRes.ok, true);
      assert.equal(existsSync(join(deskDir, 'Antigravity (免 TUN).lnk')), true);
      assert.equal(existsSync(join(smDir, 'Antigravity (免 TUN).lnk')), true);

      const offSm = await ensureDesktopShortcutOnly({
        configDir: dir,
        antigravityExe: fakeExe,
        vbsPath: fakeVbs,
        shortcutTargets: [],
        desktopDir: deskDir,
        includeStartMenu: false,
        startMenuDir: smDir,
      });
      assert.equal(offSm.ok, true);
      assert.equal(existsSync(join(deskDir, 'Antigravity (免 TUN).lnk')), true);
      assert.equal(existsSync(join(smDir, 'Antigravity (免 TUN).lnk')), false);

      // Re-enable then disable all via syncWindowsShortcuts(enable: false) -> both removed
      await ensureDesktopShortcutOnly({
        configDir: dir,
        antigravityExe: fakeExe,
        vbsPath: fakeVbs,
        shortcutTargets: [],
        desktopDir: deskDir,
        includeStartMenu: true,
        startMenuDir: smDir,
      });
      const restored = await syncWindowsShortcuts({
        enable: false,
        configDir: dir,
        desktopDir: deskDir,
        startMenuDir: smDir,
      });
      assert.equal(restored.ok, true);
      assert.equal(existsSync(join(deskDir, 'Antigravity (免 TUN).lnk')), false);
      assert.equal(existsSync(join(smDir, 'Antigravity (免 TUN).lnk')), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Linux platform adaptation: .desktop launchers, environment.d sync, CDP port resolution, reveal & terminal helpers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-linux-test-'));
  try {
    // 1. Linux .desktop Desktop + Application Menu launchers
    const deskDir = join(dir, 'Desktop');
    const appsDir = join(dir, 'applications');
    const envDir = join(dir, 'environment.d');
    const fakeSh = join(dir, 'launch_antigravity_notun.sh');
    writeFileSync(fakeSh, '#!/usr/bin/env bash\n', 'utf8');

    const on = syncLinuxDesktopEntries({
      enable: true,
      shPath: fakeSh,
      desktopDir: deskDir,
      includeStartMenu: true,
      appsDir,
    });
    assert.equal(on.ok, true);
    assert.equal(existsSync(join(deskDir, 'Antigravity (免 TUN).desktop')), true);
    assert.equal(existsSync(join(appsDir, 'antigravity-notun.desktop')), true);
    const desktopTxt = readFileSync(join(deskDir, 'Antigravity (免 TUN).desktop'), 'utf8');
    assert.match(desktopTxt, /\[Desktop Entry\]/);
    assert.match(desktopTxt, /--agy-force-notun/);
    assert.match(desktopTxt, /StartupWMClass=antigravity/);

    // Disable application menu copy only
    const offMenu = syncLinuxDesktopEntries({
      enable: true,
      shPath: fakeSh,
      desktopDir: deskDir,
      includeStartMenu: false,
      appsDir,
    });
    assert.equal(offMenu.ok, true);
    assert.equal(existsSync(join(deskDir, 'Antigravity (免 TUN).desktop')), true);
    assert.equal(existsSync(join(appsDir, 'antigravity-notun.desktop')), false);

    // Disable all
    const offAll = syncLinuxDesktopEntries({ enable: false, desktopDir: deskDir, appsDir });
    assert.equal(offAll.ok, true);
    assert.equal(existsSync(join(deskDir, 'Antigravity (免 TUN).desktop')), false);

    // 2. Linux environment.d sync & clean restore
    const envOn = await syncLinuxUserEnv({
      enable: true,
      configDir: dir,
      proxyUrl: 'http://127.0.0.1:7897',
      envDir,
    });
    assert.equal(envOn.ok, true);
    const envState = readLinuxUserEnvState({ envDir });
    assert.equal(envState.synced, true);
    assert.equal(envState.httpsProxy, 'http://127.0.0.1:7897');

    const envOff = await syncLinuxUserEnv({ enable: false, configDir: dir, envDir });
    assert.equal(envOff.ok, true);
    assert.equal(readLinuxUserEnvState({ envDir }).synced, false);

    // 3. POSIX launcher includes Linux GNOME/KDE system proxy reader
    const sh = buildPosixLauncherSh();
    assert.match(sh, /read_linux_os_proxy/);
    assert.match(sh, /org\.gnome\.system\.proxy/);
    assert.match(sh, /kreadconfig6/);

    // 4. Linux CDP port file discovery & reveal/terminal builders
    const foundPort = resolveDevToolsPortFile({
      platform: 'linux',
      env: { XDG_CONFIG_HOME: '/home/demo/.config' },
      home: '/home/demo',
      existsImpl: p => p.replace(/\\/g, '/') === '/home/demo/.config/antigravity/DevToolsActivePort',
    });
    assert.equal(foundPort.replace(/\\/g, '/'), '/home/demo/.config/antigravity/DevToolsActivePort');

    const revDbus = buildLinuxRevealCommand(
      { isDirectory: false, targetPath: '/home/demo/report.docx', folderPath: '/home/demo' },
      { hasCommand: cmd => cmd === 'dbus-send', env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' } },
    );
    assert.equal(revDbus.command, 'dbus-send');
    assert.ok(revDbus.args.some(a => a.includes('ShowItems')));
    assert.ok(revDbus.args.some(a => a === 'array:string:file:///home/demo/report.docx'));

    const termKitty = buildLinuxTerminalCommand('/home/demo/proj', { hasCommand: cmd => cmd === 'kitty' });
    assert.equal(termKitty.command, 'kitty');
    assert.deepEqual(termKitty.args, ['--directory', '/home/demo/proj']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('telemetry live chain-of-thought extraction parses running thoughts & tool calls', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = mkdtempSync(join(tmpdir(), 'agy-thought-test-'));
  const encodeVarint = n => {
    const out = [];
    let v = BigInt(n);
    while (v >= 0x80n) { out.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
    out.push(Number(v));
    return Buffer.from(out);
  };
  const pbVarint = (fn, val) => Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(val)]);
  const pbBytes = (fn, buf) => {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
    return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(b.length), b]);
  };
  try {
    const convDir = join(root, 'conversations');
    mkdirSync(convDir, { recursive: true });
    const db = new DatabaseSync(join(convDir, 'conv-thought-demo.db'));
    db.exec(`
      CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, metadata blob, step_payload blob);
      CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob);
    `);

    const nowSec = Math.floor(Date.now() / 1000);
    const tsMeta = pbBytes(1, pbVarint(1, nowSec));
    const thoughtPayload = pbBytes(20, pbBytes(3, '正在分析 Linux 与 macOS 浅色模式样式溢出问题...'));
    const toolMeta = Buffer.concat([
      tsMeta,
      pbBytes(4, Buffer.concat([
        pbBytes(2, 'run_command'),
        pbBytes(3, JSON.stringify({ CommandLine: 'node --test beautify.test.mjs', toolSummary: '执行单元测试' })),
      ])),
    ]);

    db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (1, 14, 3, ?, NULL)').run(tsMeta);
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (2, 15, 3, ?, ?)').run(tsMeta, thoughtPayload);
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (3, 132, 2, ?, NULL)').run(toolMeta);

    const parsedThought = extractThoughtFromStepPayload(thoughtPayload);
    assert.match(parsedThought.thought, /浅色模式样式溢出/);
    assert.equal(formatToolStepLabel({ name: 'read_file', targetPath: '/a/b/injector.mjs' }).label, '读取文件 injector.mjs');

    const engine = createTelemetryEngine({ conversationDirs: [convDir] });
    const metrics = engine.getConversationMetrics('conv-thought-demo');
    assert.equal(metrics.activity.running, true);
    assert.equal(metrics.activity.phase, 'tool');
    assert.match(metrics.activity.thoughtText, /浅色模式样式溢出/);
    assert.equal(metrics.activity.activeTool.label, '执行单元测试');
    assert.equal(metrics.activity.recentSteps.length, 1);
    assert.equal(metrics.activity.recentSteps[0].status, 'running');
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('modular catalog covers all 12 independent feature toggles and onboarding persistence', () => {
  assert.equal(MODULES_CATALOG.length, 12);
  const keys = new Set(MODULES_CATALOG.map(m => m.settingKey));
  assert.equal(keys.size, 12);
  for (const m of MODULES_CATALOG) {
    assert.ok(m.settingKey in DEFAULT_SETTINGS, `DEFAULT_SETTINGS should include ${m.settingKey}`);
  }
  assert.ok(MODULE_PROFILES.some(p => p.id === 'efficiency' && p.patch.appearanceEnabled === false));

  const dir = mkdtempSync(join(tmpdir(), 'agy-mod-settings-'));
  try {
    const fp = join(dir, 'settings.json');
    const store = createSettingsStore(fp);
    assert.equal(store.existedAtStart, false);
    const init = store.read();
    assert.equal(init.onboardingCompleted, false);
    assert.equal(init.appearanceEnabled, true);
    assert.equal(init.contextCompactEnabled, true);
    assert.equal(init.noTunModuleEnabled, true);

    const updated = store.update({
      appearanceEnabled: false,
      contextCompactEnabled: false,
      noTunModuleEnabled: false,
      onboardingCompleted: true,
      onboardingVersion: ONBOARDING_VERSION,
    });
    assert.equal(updated.appearanceEnabled, false);
    assert.equal(updated.contextCompactEnabled, false);
    assert.equal(updated.noTunModuleEnabled, false);
    assert.equal(updated.onboardingCompleted, true);
    assert.equal(updated.onboardingVersion, ONBOARDING_VERSION);

    const reloaded = createSettingsStore(fp);
    assert.equal(reloaded.existedAtStart, true);
    assert.equal(reloaded.read().appearanceEnabled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('conflict detector accurately identifies active, disabled, avoided, DLL, and live DOM conflicts with zero false positives', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-conflicts-'));
  try {
    const pluginsDir = join(root, 'plugins');
    const configPath = join(root, 'config.json');
    const agyInstallDir = join(root, 'Antigravity');
    mkdirSync(pluginsDir, { recursive: true });
    mkdirSync(agyInstallDir, { recursive: true });

    // 1. Enabled third-party theme/glass CDP plugin -> active high conflict with appearance
    mkdirSync(join(pluginsDir, 'other-glass-theme', 'sidecars', 'glass'), { recursive: true });
    writeFileSync(join(pluginsDir, 'other-glass-theme', 'plugin.json'), JSON.stringify({
      name: 'other-glass-theme',
      displayName: 'Other Glass Theme',
      version: '1.2.0',
      description: 'Custom liquid glass wallpaper theme for Antigravity',
    }));
    writeFileSync(join(pluginsDir, 'other-glass-theme', 'sidecars', 'glass', 'injector.mjs'), `
      const port = readFileSync('DevToolsActivePort');
      const css = '.agy-shell { backdrop-filter: blur(20px); background-image: url(x); }';
      document.head.appendChild(style);
    `);

    // 2. Enabled Chinese localization plugin -> active high conflict with chinese
    mkdirSync(join(pluginsDir, 'antigravity-hans', 'sidecars', 'hans'), { recursive: true });
    writeFileSync(join(pluginsDir, 'antigravity-hans', 'plugin.json'), JSON.stringify({
      name: 'antigravity-hans',
      displayName: 'Antigravity 汉化插件',
      version: '2.0.0',
      description: 'Antigravity 全界面中文化',
    }));
    writeFileSync(join(pluginsDir, 'antigravity-hans', 'sidecars', 'hans', 'main.mjs'), `
      // DevToolsActivePort
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const dict = { 'New Chat': '新对话', 'Settings': '设置' };
    `);

    // 3. Disabled reveal-file plugin -> inactive (should NOT count as active conflict!)
    mkdirSync(join(pluginsDir, 'agy-reveal-file', 'sidecars', 'reveal_bridge'), { recursive: true });
    writeFileSync(join(pluginsDir, 'agy-reveal-file', 'plugin.json'), JSON.stringify({
      name: 'agy-reveal-file',
      displayName: 'Reveal File',
      version: '1.0.0',
      description: 'Right-click reveal file in folder',
    }));
    writeFileSync(join(pluginsDir, 'agy-reveal-file', 'sidecars', 'reveal_bridge', 'injector.mjs'), `
      // DevToolsActivePort
      window.addEventListener('contextmenu', () => revealInFileManager());
    `);

    // 4. Official non-UI science plugin (skills only) -> MUST have 0 conflicts!
    mkdirSync(join(pluginsDir, 'chemistry', 'skills', 'demo'), { recursive: true });
    writeFileSync(join(pluginsDir, 'chemistry', 'plugin.json'), JSON.stringify({
      name: 'chemistry',
      displayName: 'Chemistry',
      version: '1.0.0',
      description: 'RDKit cheminformatics tools',
    }));
    writeFileSync(join(pluginsDir, 'chemistry', 'skills', 'demo', 'SKILL.md'), 'wallpaper theme chinese contextmenu');

    // 5. Third-party DLL proxy inside Antigravity install dir -> active conflict with noTunProxy
    writeFileSync(join(agyInstallDir, 'version.dll'), 'MZ');

    writeFileSync(configPath, JSON.stringify({
      plugins: {
        'agy-reveal-file': { enabled: false },
      },
    }));

    const rep1 = scanPluginConflicts({
      pluginsDir,
      configPath,
      antigravityInstallDir: agyInstallDir,
      settings: { appearanceEnabled: true, autoChinese: true, noTunModuleEnabled: true, contextCapsule: true },
      liveDomSignals: {
        foreignThemeStyles: ['other-style'], // should dedupe against active other-glass-theme!
        foreignGlobals: ['__agyCapsuleRuntime'], // should create live-dom conflict for contextCapsule!
        foreignWidgets: [],
      },
    });

    assert.equal(rep1.summary.scannedPlugins, 4);
    assert.equal(rep1.summary.status, 'conflict');
    // Active conflicts: appearance (plugin), chinese (plugin), noTunProxy (DLL), contextCapsule (live-dom)
    assert.equal(rep1.summary.activeConflicts, 4);
    assert.equal(rep1.summary.inactiveConflicts, 1); // disabled agy-reveal-file
    assert.equal(rep1.plugins.find(p => p.id === 'chemistry').conflictCount, 0);
    assert.equal(rep1.recommendedDisablePatch.appearanceEnabled, false);
    assert.equal(rep1.recommendedDisablePatch.autoChinese, false);
    assert.equal(rep1.recommendedDisablePatch.noTunModuleEnabled, false);
    assert.equal(rep1.recommendedDisablePatch.showContextCapsule, false);
    // Ensure live-dom theme conflict was deduplicated since active plugin already covers appearance
    assert.equal(rep1.conflicts.filter(c => c.moduleId === 'appearance').length, 1);

    // Apply recommendedDisablePatch -> ALL active conflicts become safely avoided!
    const rep2 = scanPluginConflicts({
      pluginsDir,
      configPath,
      antigravityInstallDir: agyInstallDir,
      settings: { ...DEFAULT_SETTINGS, ...rep1.recommendedDisablePatch },
      liveDomSignals: {
        foreignThemeStyles: ['other-style'],
        foreignGlobals: ['__agyCapsuleRuntime'],
        foreignWidgets: [],
      },
    });
    assert.equal(rep2.summary.activeConflicts, 0);
    assert.equal(rep2.summary.avoidedCount, 4);
    assert.equal(rep2.summary.status, 'avoided');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('official Antigravity version detector flags verified, updated, and DOM-changed states accurately', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-official-ver-'));
  try {
    const installDir = join(root, 'antigravity');
    mkdirSync(installDir, { recursive: true });
    writeFileSync(join(installDir, 'version'), '44.9.1\n', 'utf8');

    const v1 = detectOfficialAntigravityVersion({
      antigravityInstallDir: installDir,
      lastSeenVersion: '44.9.1',
      liveDomSignals: { domHealth: { missingAnchors: [] } },
    });
    assert.equal(v1.installedVersion, '44.9.1');
    assert.equal(v1.status, 'verified');
    assert.equal(v1.domHealth.ok, true);

    // Simulate official client upgrade -> should flag updated!
    writeFileSync(join(installDir, 'version'), '45.2.0\n', 'utf8');
    const v2 = detectOfficialAntigravityVersion({
      antigravityInstallDir: installDir,
      lastSeenVersion: '44.9.1',
      liveDomSignals: { domHealth: { missingAnchors: [] } },
    });
    assert.equal(v2.status, 'updated');
    assert.equal(v2.changedSinceLastRun, true);
    assert.equal(v2.newerThanTested, true);

    // Simulate missing DOM anchor after breaking official release -> should flag dom-changed!
    const v3 = detectOfficialAntigravityVersion({
      antigravityInstallDir: installDir,
      lastSeenVersion: '45.2.0',
      liveDomSignals: { domHealth: { missingAnchors: ['.agy-shell'] } },
    });
    assert.equal(v3.status, 'dom-changed');
    assert.equal(v3.domHealth.ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('macOS & Linux full parity: POSIX launchers, Linux .desktop CDP repair, macOS/Linux version & conflict detection, path & shell helpers', async () => {
  const { spawnSync } = await import('node:child_process');
  const root = mkdtempSync(join(tmpdir(), 'agy-posix-parity-'));
  try {
    // 1. POSIX launcher & CLI proxy scripts: zero set -e trap, full live OS proxy, cross-distro port_alive, valid bash syntax
    const launchSh = buildPosixLauncherSh();
    const cliSh = buildPosixCliProxySh();
    assert.equal(/^set -e$/m.test(launchSh), false);
    assert.equal(/^set -e$/m.test(cliSh), false);
    assert.match(launchSh, /read_macos_proxy/);
    assert.match(launchSh, /read_linux_os_proxy/);
    assert.match(launchSh, /ensure_safe_no_proxy/);
    assert.match(launchSh, /extraArgs/);
    assert.match(launchSh, /FROM_SYS/);
    assert.match(launchSh, /<\/dev\/null >\/dev\/null 2>&1 &/);
    assert.match(cliSh, /read_macos_proxy/);
    assert.match(cliSh, /read_linux_os_proxy/);
    assert.match(cliSh, /ensure_safe_no_proxy/);

    // Verify real bash syntax with `bash -n` when bash is available
    const bashCands = process.platform === 'win32'
      ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']
      : ['/bin/bash', '/usr/bin/bash'];
    const bashExe = bashCands.find(p => existsSync(p));
    if (bashExe) {
      const f1 = join(root, 'launch.sh');
      const f2 = join(root, 'cli.sh');
      writeFileSync(f1, launchSh, 'utf8');
      writeFileSync(f2, cliSh, 'utf8');
      const r1 = spawnSync(bashExe, ['-n', f1], { encoding: 'utf8' });
      const r2 = spawnSync(bashExe, ['-n', f2], { encoding: 'utf8' });
      assert.equal(r1.status, 0, `launch.sh bash -n failed: ${r1.stderr}`);
      assert.equal(r2.status, 0, `cli.sh bash -n failed: ${r2.stderr}`);
    }

    // 2. Linux .desktop CDP Exec patching, user override repair, and 100% clean restore
    const sampleDesktop = `[Desktop Entry]\nType=Application\nName=Antigravity\nExec=/usr/share/antigravity/antigravity %U\n`;
    const patched = patchDesktopExecWithCdp(sampleDesktop);
    assert.match(patched, /Exec=\/usr\/share\/antigravity\/antigravity --remote-debugging-port=0 --remote-debugging-address=127\.0\.0\.1 %U/);
    assert.equal(patchDesktopExecWithCdp(patched), patched); // idempotent

    const sysApps = join(root, 'sys-apps');
    const userApps = join(root, 'user-apps');
    const cfgDir = join(root, 'cfg');
    mkdirSync(sysApps, { recursive: true });
    writeFileSync(join(sysApps, 'antigravity.desktop'), sampleDesktop, 'utf8');

    const repLinux = repairLinuxCdpDesktopEntry({ configDir: cfgDir, appsDir: userApps, sysAppsDirs: [sysApps] });
    assert.equal(repLinux.ok, true);
    const userDesktop = join(userApps, 'antigravity.desktop');
    assert.equal(existsSync(userDesktop), true);
    assert.match(readFileSync(userDesktop, 'utf8'), /--remote-debugging-port=0/);

    const restLinux = restoreLinuxCdpDesktopEntry({ configDir: cfgDir });
    assert.equal(restLinux.ok, true);
    assert.equal(restLinux.restored, true);
    assert.equal(existsSync(userDesktop), false); // override removed cleanly

    // 3. macOS .app Info.plist version detection (both .app root and Contents/MacOS)
    const macApp = join(root, 'Antigravity.app');
    const macContents = join(macApp, 'Contents');
    const macBinDir = join(macContents, 'MacOS');
    mkdirSync(macBinDir, { recursive: true });
    writeFileSync(
      join(macContents, 'Info.plist'),
      '<?xml version="1.0"?><plist><dict><key>CFBundleShortVersionString</key><string>2.36.0</string></dict></plist>',
      'utf8',
    );
    assert.equal(detectOfficialAntigravityVersion({ antigravityInstallDir: macApp }).installedVersion, '2.36.0');
    assert.equal(detectOfficialAntigravityVersion({ antigravityInstallDir: macBinDir }).installedVersion, '2.36.0');
    assert.equal(detectOfficialAntigravityVersion({ antigravityInstallDir: macApp }).status, 'verified');

    // 4. Linux wrapper script version detection (/usr/bin/antigravity -> /opt/antigravity)
    const fakeShare = join(root, 'share', 'antigravity');
    const fakeBin = join(root, 'bin');
    mkdirSync(fakeShare, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    const fakeRealBin = join(fakeShare, 'antigravity');
    writeFileSync(fakeRealBin, 'ELF', 'utf8');
    writeFileSync(join(fakeShare, 'version'), '44.9.1\n', 'utf8');
    const wrapper = join(fakeBin, 'antigravity');
    writeFileSync(wrapper, `#!/usr/bin/env sh\nexec "${fakeRealBin.replace(/\\/g, '/')}" "$@"\n`, 'utf8');
    const linuxVer = detectOfficialAntigravityVersion({ antigravityExe: wrapper });
    assert.equal(linuxVer.installedVersion, '44.9.1');
    assert.equal(linuxVer.status, 'verified');

    // 5. macOS DYLD_INSERT_LIBRARIES & Linux LD_PRELOAD proxy conflict detection
    const emptyPlugins = join(root, 'empty-plugins');
    mkdirSync(emptyPlugins, { recursive: true });
    const macCf = scanPluginConflicts({
      pluginsDir: emptyPlugins,
      configPath: join(root, 'no-cfg.json'),
      antigravityInstallDir: macBinDir,
      settings: { ...DEFAULT_SETTINGS },
      env: { DYLD_INSERT_LIBRARIES: '/usr/local/lib/libantigravity_proxy.dylib' },
      platform: 'darwin',
    });
    assert.ok(macCf.conflicts.some(c => c.sourceId === 'env:dyld-proxy' && c.moduleId === 'noTunProxy'));

    const linuxCf = scanPluginConflicts({
      pluginsDir: emptyPlugins,
      configPath: join(root, 'no-cfg.json'),
      antigravityInstallDir: fakeShare,
      settings: { ...DEFAULT_SETTINGS },
      env: { LD_PRELOAD: '/usr/lib/libproxychains4.so' },
      platform: 'linux',
    });
    assert.ok(linuxCf.conflicts.some(c => c.sourceId === 'env:ld-preload-proxy' && c.moduleId === 'noTunProxy'));

    // 6. POSIX file URL encoding, D-Bus-absent Linux reveal fallback & modern Linux terminals
    assert.equal(posixPathToFileUrl('/home/alice/my doc #1.pdf'), 'file:///home/alice/my%20doc%20%231.pdf');
    const revNoDbus = buildLinuxRevealCommand(
      { isDirectory: false, targetPath: '/home/alice/a.txt', folderPath: '/home/alice' },
      { hasCommand: cmd => cmd === 'dbus-send' || cmd === 'nautilus', env: {} },
    );
    assert.equal(revNoDbus.command, 'nautilus');
    assert.deepEqual(revNoDbus.args, ['--select', '/home/alice/a.txt']);

    const termPtyxis = buildLinuxTerminalCommand('/home/alice/proj', { hasCommand: cmd => cmd === 'ptyxis' || cmd === 'x-terminal-emulator' });
    assert.equal(termPtyxis.command, 'ptyxis');
    const termFallback = buildLinuxTerminalCommand('/home/alice/proj', { hasCommand: cmd => cmd === 'x-terminal-emulator' });
    assert.equal(termFallback.command, 'x-terminal-emulator');
    assert.deepEqual(termFallback.args, []);

    // 7. macOS/Linux wallpaper import with ~/ and file:// URI
    const fakeHome = join(root, 'fakehome');
    const picDir = join(fakeHome, 'Pictures');
    const wpStore = join(root, 'wps');
    mkdirSync(picDir, { recursive: true });
    writeFileSync(join(picDir, 'sea.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const importedTilde = importWallpaperFromLocalPath('~/Pictures/sea.png', wpStore, fakeHome);
    assert.equal(importedTilde, 'custom:sea.png');

    // 8. POSIX shell primary command parsing & Snap/Flatpak DevToolsActivePort discovery
    assert.equal(extractPrimaryCommand('export NODE_ENV=test && pytest -q', 'linux'), 'pytest');
    assert.equal(extractPrimaryCommand('sudo npm run build', 'darwin'), 'npm');
    assert.equal(extractPrimaryCommand('if true; then\nfi', 'linux'), 'bash');
    const snapPort = resolveDevToolsPortFile({
      platform: 'linux',
      env: {},
      home: '/home/demo',
      existsImpl: p => p.replace(/\\/g, '/') === '/home/demo/snap/antigravity/current/.config/Antigravity/DevToolsActivePort',
    });
    assert.equal(snapPort.replace(/\\/g, '/'), '/home/demo/snap/antigravity/current/.config/Antigravity/DevToolsActivePort');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Issue #4 auto-compact guard prevents duplicate /compact during subagents, queued messages, and long >60s turns', async () => {
  const { DatabaseSync } = await import('node:sqlite');

  // 1. inspectQueuedItemIsCompact detects structured slashCommand & plain /compact without false positives
  const slashCompactItem = {
    msgId: 'm1',
    step: {
      items: [
        {
          $typeName: 'exa.codeium_common_pb.TextOrScopeItem',
          chunk: {
            case: 'item',
            value: {
              scopeItem: {
                case: 'slashCommand',
                value: { info: { name: 'compact' } },
              },
            },
          },
        },
      ],
    },
  };
  assert.equal(inspectQueuedItemIsCompact(slashCompactItem), true);
  assert.equal(inspectQueuedItemIsCompact({ step: { userResponse: '/compact' } }), true);
  assert.equal(inspectQueuedItemIsCompact({ step: { items: [{ chunk: { case: 'text', value: '  /compact  ' } }] } }), true);
  assert.equal(inspectQueuedItemIsCompact({ step: { userResponse: '继续优化 macOS 适配' } }), false);
  assert.equal(inspectQueuedItemIsCompact(null), false);

  const idleCtrl = { isRunning: false, queuedCount: 0, hasQueuedCompact: false, hasActiveBackgroundWork: false };
  const t0 = 1_700_000_000_000;

  // 2. Main agent yields while background subagent is active -> skip even 1st /compact!
  assert.deepEqual(
    evaluateAutoCompactGuard({
      threshold: 80,
      context: { conversationId: 'conv-1', contextPct: 88, requestCount: 10, completedCompactCount: 0, hasPendingCompact: false, compacted: false },
      control: { ...idleCtrl, hasActiveBackgroundWork: true },
      prevRecord: null,
      activeConversationId: 'conv-1',
      now: t0,
    }),
    { allow: false, reason: 'background-work-active' },
  );

  // 3. Exact Issue #4 reproduction: subagent runs 3 minutes (> 60s), reqCount increases 10 -> 11, contextPct still > threshold!
  const prevAfterFirstCompact = { at: t0, reqCount: 10, completedCompactCount: 0 };

  // 3a. Blocked by queued /compact detection
  assert.deepEqual(
    evaluateAutoCompactGuard({
      threshold: 80,
      context: { conversationId: 'conv-1', contextPct: 89, requestCount: 11, completedCompactCount: 0, hasPendingCompact: false, compacted: false },
      control: { ...idleCtrl, queuedCount: 1, hasQueuedCompact: true },
      prevRecord: prevAfterFirstCompact,
      activeConversationId: 'conv-1',
      now: t0 + 180_000,
    }),
    { allow: false, reason: 'queued-compact-exists' },
  );

  // 3b. Blocked by any pending queued user messages
  assert.deepEqual(
    evaluateAutoCompactGuard({
      threshold: 80,
      context: { conversationId: 'conv-1', contextPct: 89, requestCount: 11, completedCompactCount: 0, hasPendingCompact: false, compacted: false },
      control: { ...idleCtrl, queuedCount: 2, hasQueuedCompact: false },
      prevRecord: prevAfterFirstCompact,
      activeConversationId: 'conv-1',
      now: t0 + 180_000,
    }),
    { allow: false, reason: 'queued-messages-pending' },
  );

  // 3c. Even if DOM queue appeared empty, completedCompactCount did NOT advance (0 <= 0) -> MUST NOT bypass after 60s!
  assert.deepEqual(
    evaluateAutoCompactGuard({
      threshold: 80,
      context: { conversationId: 'conv-1', contextPct: 89, requestCount: 11, completedCompactCount: 0, hasPendingCompact: false, compacted: false },
      control: idleCtrl,
      prevRecord: prevAfterFirstCompact,
      activeConversationId: 'conv-1',
      now: t0 + 180_000,
    }),
    { allow: false, reason: 'awaiting-previous-compact-completion' },
  );

  // 4. Backend step_type=23 running/pending -> blocked
  assert.deepEqual(
    evaluateAutoCompactGuard({
      threshold: 80,
      context: { conversationId: 'conv-1', contextPct: 89, requestCount: 11, completedCompactCount: 0, hasPendingCompact: true, compacted: false },
      control: idleCtrl,
      prevRecord: null,
      activeConversationId: 'conv-1',
      now: t0 + 180_000,
    }),
    { allow: false, reason: 'pending-compact-step' },
  );

  // 5. After 1st /compact actually completes (completedCompactCount: 0 -> 1) and later turns push context back > threshold -> allowed!
  assert.deepEqual(
    evaluateAutoCompactGuard({
      threshold: 80,
      context: { conversationId: 'conv-1', contextPct: 85, requestCount: 20, completedCompactCount: 1, hasPendingCompact: false, compacted: false },
      control: idleCtrl,
      prevRecord: prevAfterFirstCompact,
      activeConversationId: 'conv-1',
      now: t0 + 240_000,
    }),
    { allow: true, reason: 'ok' },
  );

  // 6. Conversation ID mismatch protection
  assert.deepEqual(
    evaluateAutoCompactGuard({
      threshold: 80,
      context: { conversationId: 'conv-old', contextPct: 92, requestCount: 20, completedCompactCount: 1, hasPendingCompact: false, compacted: false },
      control: idleCtrl,
      prevRecord: null,
      activeConversationId: 'conv-new',
      now: t0 + 240_000,
    }),
    { allow: false, reason: 'conversation-mismatch' },
  );

  // 7. SQLite telemetry exposes completedCompactCount & hasPendingCompact accurately
  const root = mkdtempSync(join(tmpdir(), 'agy-compact-count-'));
  try {
    const dbPath = join(root, 'conv-compact-guard.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    `);
    db.prepare('INSERT INTO steps VALUES (1, 14, 3, NULL, NULL)').run();
    db.prepare('INSERT INTO steps VALUES (2, 23, 2, NULL, NULL)').run(); // pending/running /compact!
    db.close();

    const eng = createTelemetryEngine({ conversationDirs: [root] });
    const m1 = eng.getConversationMetrics('conv-compact-guard');
    assert.equal(m1.completedCompactCount, 0);
    assert.equal(m1.hasPendingCompact, true);

    // Mark compact completed (status = 3)
    const db2 = new DatabaseSync(dbPath);
    db2.prepare('UPDATE steps SET status = 3 WHERE idx = 2').run();
    db2.prepare('INSERT INTO steps VALUES (3, 14, 3, NULL, NULL)').run();
    db2.prepare('INSERT INTO steps VALUES (4, 23, 3, NULL, NULL)').run();
    db2.close();

    const m2 = eng.getConversationMetrics('conv-compact-guard');
    assert.equal(m2.completedCompactCount, 2);
    assert.equal(m2.hasPendingCompact, false);
    assert.equal(m2.lastCompactStepIdx, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('telemetry exposes per-request recentRequests with timestamps, TTFT, speed, provider, and bucket avgTtft/p95Ttft', async () => {
  assert.equal(detectModelProvider('Gemini 4 Neon (XHigh)'), 'Google');
  assert.equal(detectModelProvider('Claude 3.7 Sonnet'), 'Anthropic');
  assert.equal(detectModelProvider('gpt-6.2-sol'), 'OpenAI');
  assert.equal(detectModelProvider('custom-local'), '会话日志');

  const { DatabaseSync } = await import('node:sqlite');
  const root = mkdtempSync(join(tmpdir(), 'agy-reqlogs-'));
  try {
    const convDir = join(root, 'antigravity', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, 'conv-logs.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    `);

    const encVarint = n => {
      const out = [];
      let v = BigInt(n);
      do {
        let b = Number(v & 0x7fn);
        v >>= 7n;
        if (v > 0n) b |= 0x80;
        out.push(b);
      } while (v > 0n);
      return Buffer.from(out);
    };
    const pbVar = (fn, n) => Buffer.concat([encVarint((fn << 3) | 0), encVarint(n)]);
    const pbBytes = (fn, buf) => Buffer.concat([encVarint((fn << 3) | 2), encVarint(buf.length), buf]);
    const pbStr = (fn, s) => pbBytes(fn, Buffer.from(s, 'utf8'));
    const pbDur = sec => {
      const s = Math.floor(sec);
      const ns = Math.round((sec - s) * 1e9);
      return Buffer.concat([pbVar(1, s), pbVar(2, ns)]);
    };
    const pbStepMeta = tsSec => pbBytes(8, pbVar(1, tsSec));
    const pbGen = ({ stepIdx, uncachedIn, cachedIn, totalOut, thinkTok, ttft, streaming, display, modelId }) => {
      const usage = Buffer.concat([
        pbVar(2, uncachedIn),
        pbVar(5, cachedIn),
        pbVar(3, totalOut),
        pbVar(9, thinkTok),
        pbVar(10, Math.max(0, totalOut - thinkTok)),
      ]);
      const m1 = Buffer.concat([
        pbBytes(4, usage),
        pbBytes(11, pbDur(ttft)),
        pbBytes(12, pbDur(streaming)),
        pbStr(19, modelId),
        pbStr(21, display),
      ]);
      return Buffer.concat([pbBytes(1, m1), pbVar(2, stepIdx)]);
    };

    const nowSec = Math.floor(Date.now() / 1000);
    db.prepare('INSERT INTO steps VALUES (1, 15, 3, ?, NULL)').run(pbStepMeta(nowSec - 120));
    db.prepare('INSERT INTO steps VALUES (2, 15, 3, ?, NULL)').run(pbStepMeta(nowSec - 10));
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(
      pbGen({ stepIdx: 1, uncachedIn: 6473, cachedIn: 344000, totalOut: 955, thinkTok: 200, ttft: 20.4, streaming: 12.5, display: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon' }),
    );
    db.prepare('INSERT INTO gen_metadata VALUES (2, ?)').run(
      pbGen({ stepIdx: 2, uncachedIn: 2400, cachedIn: 350000, totalOut: 800, thinkTok: 150, ttft: 4.2, streaming: 5.8, display: 'Claude 3.7 Sonnet', modelId: 'claude-3-7-sonnet' }),
    );
    db.close();

    const eng = createTelemetryEngine({ conversationDirs: [convDir] });
    const dash = eng.getUsageDashboard();
    assert.equal(dash.recentRequests.length, 2);
    // Newest first (idx=2 at nowSec-10 comes before idx=1 at nowSec-120)
    const r0 = dash.recentRequests[0];
    const r1 = dash.recentRequests[1];
    assert.equal(r0.idx, 2);
    assert.equal(r0.app, 'Antigravity');
    assert.equal(r0.provider, 'Anthropic');
    assert.equal(r0.ttft, 4.2);
    assert.equal(r0.speed, 80);
    assert.equal(r1.idx, 1);
    assert.equal(r1.provider, 'Google');
    assert.equal(r1.ttft, 20.4);
    assert.equal(r1.uncachedIn, 6473);
    assert.equal(r1.cachedIn, 344000);
    assert.equal(r1.totalOut, 955);
    assert.equal(dash.totals.all.avgTtft, 12.3);
    assert.equal(dash.totals.all.p95Ttft, 20.4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Issue #6 regression: live DOM style probe ignores Antigravity native home-greeting/React styles while detecting real external theme injectors, and official version reads app.asar (2.36.0) over Electron version (44.9.1)', () => {
  // 1. Exact native Antigravity [data-testid="home-greeting"] <style> (2830B) MUST NOT trigger false positive
  const homeGreetingCss = `
    .home-greeting-mark { opacity: 0.9; }
    .home-greeting-title.home-greeting-frosted {
      margin-top: 0;
      background-color: color-mix(in srgb, var(--card) 52%, transparent);
      border: 1px solid color-mix(in srgb, var(--foreground) 10%, transparent);
      -webkit-backdrop-filter: blur(20px) saturate(1.4);
      backdrop-filter: blur(20px) saturate(1.4);
      box-shadow:
        inset 0 1px 0 color-mix(in srgb, var(--card) 65%, transparent),
        var(--glass-shadow, 0 8px 24px -8px rgb(0 0 0 / 0.14));
    }
    .dark .home-greeting-title.home-greeting-frosted {
      background-color: color-mix(in srgb, var(--background) 42%, transparent);
    }
  `;
  // Safe with DOM flags (real browser state)
  assert.equal(isForeignThemeStyle({
    id: '',
    text: homeGreetingCss,
    inRoot: true,
    inHomeGreeting: true,
    isReactOwned: true,
  }), false);
  // Safe even without DOM flags (defense-in-depth CSS-only check)
  assert.equal(isForeignThemeStyle({ id: '', text: homeGreetingCss }), false);

  // 2. Unknown future native scoped component reading var(--background) + backdrop-filter MUST NOT false positive
  const futureNativeCss = `
    .some-new-panel-card {
      background-color: color-mix(in srgb, var(--background) 48%, transparent);
      backdrop-filter: blur(18px);
      box-shadow: var(--glass-shadow);
    }
  `;
  assert.equal(isForeignThemeStyle({ id: '', text: futureNativeCss, inRoot: true, isReactOwned: true }), false);
  assert.equal(isForeignThemeStyle({ id: '', text: futureNativeCss }), false);

  // 3. Antigravity's native <head> bootstrap style & own agy-beautify style MUST NOT trigger
  assert.equal(isForeignThemeStyle({
    id: '',
    text: 'html, body, #root { height: 100%; margin: 0; overflow: hidden; background-color: transparent; }',
  }), false);
  assert.equal(isForeignThemeStyle({
    id: 'agy-beautify-wallpaper-style',
    text: ':root { --background: #0c101b !important; } .agy-shell { backdrop-filter: blur(20px); }',
  }), false);

  // 4. Real third-party theme/wallpaper injectors MUST still be caught accurately
  assert.equal(isForeignThemeStyle({
    id: 'agy-capsule-theme',
    text: ':root { --background: #0d1117 !important; } .agy-shell { backdrop-filter: blur(16px); }',
  }), true);
  assert.equal(isForeignThemeStyle({
    id: '',
    text: 'body { background-image: url("data:image/png;base64,AAA"); } .agy-shell { backdrop-filter: blur(14px); }',
  }), true);
  assert.equal(isForeignThemeStyle({
    id: '',
    text: ':root { --background: #111827 !important; --foreground: #f8fafc !important; }',
  }), true);

  // 5. Official version detection prefers resources/app.asar (2.36.0) over Electron `version` file (44.9.1)
  const root = mkdtempSync(join(tmpdir(), 'agy-asar-ver-'));
  try {
    const installDir = join(root, 'antigravity');
    const resDir = join(installDir, 'resources');
    mkdirSync(resDir, { recursive: true });
    writeFileSync(join(installDir, 'version'), '44.9.1\n', 'utf8');

    // Build minimal valid Electron ASAR archive containing package.json {"version":"2.36.0"}
    const pkgBytes = Buffer.from(JSON.stringify({ name: 'antigravity', version: '2.36.0' }), 'utf8');
    const metaBytes = Buffer.from(JSON.stringify({ files: { 'package.json': { size: pkgBytes.length, offset: '0' } } }), 'utf8');
    const padLen = (4 - (metaBytes.length % 4)) % 4;
    const innerPicklePayload = 4 + metaBytes.length + padLen;
    const headerSize = 4 + innerPicklePayload;
    const hdr = Buffer.alloc(16);
    hdr.writeUInt32LE(4, 0);
    hdr.writeUInt32LE(headerSize, 4);
    hdr.writeUInt32LE(innerPicklePayload, 8);
    hdr.writeUInt32LE(metaBytes.length, 12);
    const asarFile = join(resDir, 'app.asar');
    writeFileSync(asarFile, Buffer.concat([hdr, metaBytes, Buffer.alloc(padLen), pkgBytes]));

    assert.equal(readPackageVersionFromAsar(asarFile), '2.36.0');
    const det = detectOfficialAntigravityVersion({
      antigravityInstallDir: installDir,
      lastSeenVersion: '44.9.1', // legacy Electron version stored by v2.0.0 should NOT cause fake upgrade warning
      liveDomSignals: { domHealth: { missingAnchors: [] } },
    });
    assert.equal(det.installedVersion, '2.36.0');
    assert.equal(det.source, 'app.asar');
    assert.equal(det.status, 'verified');
    assert.equal(det.changedSinceLastRun, false);

    // Genuine future Antigravity release 2.37.0 after 2.36.0 SHOULD flag updated
    const pkgBytesNew = Buffer.from(JSON.stringify({ name: 'antigravity', version: '2.37.0' }), 'utf8');
    const metaBytesNew = Buffer.from(JSON.stringify({ files: { 'package.json': { size: pkgBytesNew.length, offset: '0' } } }), 'utf8');
    const padNew = (4 - (metaBytesNew.length % 4)) % 4;
    const innerNew = 4 + metaBytesNew.length + padNew;
    const hdrNew = Buffer.alloc(16);
    hdrNew.writeUInt32LE(4, 0);
    hdrNew.writeUInt32LE(4 + innerNew, 4);
    hdrNew.writeUInt32LE(innerNew, 8);
    hdrNew.writeUInt32LE(metaBytesNew.length, 12);
    writeFileSync(asarFile, Buffer.concat([hdrNew, metaBytesNew, Buffer.alloc(padNew), pkgBytesNew]));

    const detNew = detectOfficialAntigravityVersion({
      antigravityInstallDir: installDir,
      lastSeenVersion: '2.36.0',
      liveDomSignals: { domHealth: { missingAnchors: [] } },
    });
    assert.equal(detNew.installedVersion, '2.37.0');
    assert.equal(detNew.status, 'updated');
    assert.equal(detNew.changedSinceLastRun, true);
    assert.equal(detNew.newerThanTested, true);

    // 6. Removed/disabled plugin leaving orphaned DOM runtime is marked as cleanable residue
    const emptyPluginsDir = join(root, 'empty-plugins');
    mkdirSync(emptyPluginsDir, { recursive: true });
    const orphanRep = scanPluginConflicts({
      pluginsDir: emptyPluginsDir,
      configPath: join(root, 'no-cfg.json'),
      antigravityInstallDir: installDir,
      skipEnvDllScan: true,
      settings: { revealEnabled: true },
      liveDomSignals: {
        foreignThemeStyles: [],
        foreignGlobals: ['__agyRevealRuntime', '__agyRevealInvoke'],
        foreignWidgets: ['#agy-reveal-toast-host'],
      },
    });
    const revHit = orphanRep.conflicts.find(c => c.sourceId === 'dom:foreign-reveal');
    assert.ok(revHit);
    assert.equal(revHit.isOrphanResidue, true);
    assert.equal(revHit.canCleanupResidue, true);
    assert.equal(revHit.cleanupTarget, 'reveal');
    assert.match(revHit.sourceName, /残留/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
