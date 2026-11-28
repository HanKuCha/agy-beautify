import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { translateUiText } from './i18n_dict.mjs';
import { isOfficePreviewable, previewOfficeFile, statOfficeFile } from './office_preview.mjs';
import { buildExplorerSelectArgs, resolveRevealTarget, uriOrPathToLocal } from './path_utils.mjs';
import {
  buildPosixLauncherSh,
  DEFAULT_NO_PROXY,
  detectActiveTunAdapter,
  detectRunningProcessProxy,
  ensureDesktopShortcutOnly,
  normalizeProxyUrl,
  syncMacDesktopApp,
  syncWindowsShortcuts,
  testProxyConnectivity,
  writeLauncherFiles,
} from './proxy_bridge.mjs';
import {
  createSettingsStore,
  deleteCustomWallpaper,
  getPresetPatch,
  importWallpaperFromLocalPath,
  listWallpapers,
  PRESETS,
  resolveWallpaperDataUri,
  saveCustomWallpaper,
} from './settings.mjs';
import { createTelemetryEngine, estimatePostCompactContext, estimateRequestCostUsd, normalizeModelFamily, parseQuotaGroups } from './telemetry.mjs';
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

      // Wrap shortcut
      const wrapRes = await syncWindowsShortcuts({
        enable: true,
        configDir: cfgDir,
        antigravityExe: fakeExe,
        vbsPath: built.entryPath,
        shortcutTargets: [fakeLnk],
        desktopDir: fakeDesktop,
      });
      assert.equal(wrapRes.ok, true);
      assert.equal(existsSync(join(fakeDesktop, 'Antigravity (免 TUN).lnk')), true);
      assert.equal(existsSync(join(built.launcherDir, 'shortcut_backup.json')), true);
      assert.equal(wrapRes.preservedArgs, '--remote-debugging-port=0');

      const wrappedTarget = execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', '(New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK).TargetPath'],
        { env: { ...process.env, LNK: fakeLnk }, encoding: 'utf8', windowsHide: true },
      ).trim();
      assert.match(wrappedTarget, /wscript\.exe$/i);

      // Restore shortcut
      const restoreRes = await syncWindowsShortcuts({
        enable: false,
        configDir: cfgDir,
        desktopDir: fakeDesktop,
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
    }

    // macOS pure-bash launcher & native .app desktop bundle creation + clean removal
    const posixSh = buildPosixLauncherSh();
    assert.match(posixSh, /scutil --proxy/);
    assert.match(posixSh, /--agy-force-notun/);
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
