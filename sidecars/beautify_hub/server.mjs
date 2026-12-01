import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanPluginConflicts } from './conflict_detector.mjs';
import { buildTaskMonitorSnapshot, createExtSubagentManager } from './ext_subagent.mjs';
import { startBeautifyInjector } from './injector.mjs';
import { ensureLoopbackNoProxy } from './loopback_fetch.mjs';
import { previewOfficeFile, statOfficeFile } from './office_preview.mjs';
import { openTargetWithDefaultApp, openTerminalInFolder, revealInFileManager } from './path_utils.mjs';
import { createProxyBridge, getProxyLauncherDir } from './proxy_bridge.mjs';
import {
  createSettingsStore,
  deleteCustomWallpaper,
  FONT_PRESETS,
  getConfigDir,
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
import { createTelemetryEngine, getConversationDirs } from './telemetry.mjs';
import { createSidebarHtml } from './ui_html.mjs';
import { createSidebarScript } from './ui_script.mjs';
import { createPluginUpdater } from './updater.mjs';

function installEpipeGuard(proc = process) {
  const isEpipe = err => err?.code === 'EPIPE';
  for (const stream of [proc.stdout, proc.stderr]) {
    stream?.on?.('error', err => { if (!isEpipe(err)) throw err; });
  }
  const fatal = err => {
    if (isEpipe(err)) return;
    try { console.error('[agy-beautify] fatal:', err); } catch {}
    proc.exit(1);
  };
  proc.on('uncaughtException', fatal);
  proc.on('unhandledRejection', fatal);
}

function getProductRoots(dataDir) {
  const defaults = ['antigravity', 'antigravity-ide', 'antigravity-cli'].map(p => join(homedir(), '.gemini', p));
  const out = [];
  const push = d => { if (d && !out.includes(d)) out.push(d); };
  if (dataDir) {
    const root = resolve(dataDir);
    for (let dir = root; dir !== dirname(dir); dir = dirname(dir)) {
      if (basename(dir) === 'sidecar_data') { push(dirname(dir)); break; }
    }
    push(root);
  }
  for (const d of defaults) push(d);
  return out;
}

function startSelfReloadWatcher(directory, onChanged) {
  const pluginDirectory = resolve(directory, '../..');
  const snapshot = () => {
    try {
      if (existsSync(join(pluginDirectory, '.update-in-progress'))) return null;
      const files = readdirSync(directory).filter(n => /\.(mjs|js|json|html|css)$/.test(n)).sort();
      return JSON.stringify([...files.map(n => join(directory, n)), join(pluginDirectory, 'plugin.json')].map(f => {
        const st = statSync(f);
        return [f, st.mtimeMs, st.size];
      }));
    } catch {
      return null;
    }
  };
  let baseline = snapshot();
  let pendingSig = null;
  let pendingSince = 0;
  const timer = setInterval(() => {
    const current = snapshot();
    if (!current) return;
    if (!baseline) {
      baseline = current;
      return;
    }
    if (current !== baseline) {
      if (current !== pendingSig) {
        pendingSig = current;
        pendingSince = Date.now();
      } else if (Date.now() - pendingSince >= 1800) {
        clearInterval(timer);
        onChanged();
      }
    } else {
      pendingSig = null;
      pendingSince = 0;
    }
  }, 600);
  timer.unref?.();
  return () => clearInterval(timer);
}

const pluginRootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const settingsStore = createSettingsStore();
const telemetryEngine = createTelemetryEngine({ conversationDirs: getConversationDirs() });
let lastStatus = { cdpState: 'unknown', pageCount: 0, attachedCount: 0 };
let cachedUsage = null;
let cachedUsageAt = 0;
let cachedConflicts = null;
let cachedConflictsAt = 0;
let lastPluginsDiskSig = '';
let lastLiveDomSignals = null;
let lastLiveDomProbedAt = 0;
let liveDomProbeInFlight = null;
let injectorRef = null;
let triggerShutdown = null;
let ackClientRev = 0;
let sidecarRev = 0;

const updater = createPluginUpdater({
  pluginDir: pluginRootDir,
  onUpdated: () => {
    void injectorRef?.tick();
    setTimeout(() => { triggerShutdown?.('updated'); }, 1000);
  },
});

const proxyBridge = createProxyBridge({
  configDir: getConfigDir(),
  getSettings: () => settingsStore.read(),
});

const extSubagent = createExtSubagentManager({
  configDir: getConfigDir(),
  getSettings: () => settingsStore.read(),
  onChanged: () => {
    sidecarRev++;
    void injectorRef?.tick();
  },
});
extSubagent.syncFromSettings(settingsStore.read());

function bumpAckRev(payload) {
  const r = Number(payload?.clientRev);
  if (Number.isInteger(r) && r > ackClientRev) ackClientRev = r;
}

function readUsageCached(force = false) {
  const now = Date.now();
  if (!force && cachedUsage && now - cachedUsageAt < 15_000) return cachedUsage;
  cachedUsage = telemetryEngine.getUsageDashboard();
  cachedUsageAt = now;
  return cachedUsage;
}

function buildConvMonitor(convId, { allowLatest = true, dshSnap = null } = {}) {
  const cid = String(convId || '').trim();
  const mainAttr = telemetryEngine.getConversationAttribution(cid, { allowLatest });
  const effCid = mainAttr?.conversationId || cid;
  const snap = dshSnap || extSubagent.getSnapshot(effCid);
  return buildTaskMonitorSnapshot({ mainAttr, dshSnapshot: snap });
}

function getPluginsDiskSignature() {
  const pluginsDir = join(homedir(), '.gemini', 'config', 'plugins');
  const configPath = join(homedir(), '.gemini', 'config', 'config.json');
  let pMtime = 0;
  let pCount = 0;
  let cMtime = 0;
  try {
    const st = statSync(pluginsDir);
    pMtime = Math.floor(st.mtimeMs || 0);
    pCount = readdirSync(pluginsDir).length;
  } catch {}
  try {
    const st = statSync(configPath);
    cMtime = Math.floor(st.mtimeMs || 0);
  } catch {}
  return `${pMtime}:${pCount}:${cMtime}`;
}

async function refreshLiveDomSignals(force = false) {
  const now = Date.now();
  if (!injectorRef || typeof injectorRef.probeLiveDom !== 'function') return lastLiveDomSignals;
  if (!force && lastLiveDomSignals && now - lastLiveDomProbedAt < 10_000) return lastLiveDomSignals;
  if (liveDomProbeInFlight) return liveDomProbeInFlight;
  liveDomProbeInFlight = (async () => {
    try {
      const domSignals = await injectorRef.probeLiveDom();
      if (domSignals && typeof domSignals === 'object') {
        lastLiveDomSignals = domSignals;
        lastLiveDomProbedAt = Date.now();
      }
    } catch {} finally {
      liveDomProbeInFlight = null;
    }
    return lastLiveDomSignals;
  })();
  return liveDomProbeInFlight;
}

const RESIDUE_TARGET_TO_MODULE = {
  reveal: 'revealFile',
  capsule: 'contextCapsule',
  effort: 'modelPicker',
  i18n: 'chinese',
  theme: 'appearance',
};

async function cleanupOrphanResidueOnServer(rawTarget = 'all') {
  const curReport = readConflictsCached(true);
  const activeStaticModules = new Set(
    (curReport?.conflicts || [])
      .filter(c => c.sourceType === 'plugin' && c.sourceEnabled)
      .map(c => c.moduleId),
  );
  const requested = Array.isArray(rawTarget)
    ? rawTarget
    : String(rawTarget || 'all').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const candidateTargets = requested.includes('all') || requested.length === 0
    ? Object.keys(RESIDUE_TARGET_TO_MODULE)
    : requested.filter(t => Object.prototype.hasOwnProperty.call(RESIDUE_TARGET_TO_MODULE, t));
  const safeTargets = candidateTargets.filter(t => !activeStaticModules.has(RESIDUE_TARGET_TO_MODULE[t]));

  if (!safeTargets.length) {
    return {
      ok: false,
      error: '对应插件当前仍处于启用状态，请先在 Antigravity「自定义 / 插件」中停用或移除后再清理页面残留',
      cleanedGlobals: [],
      cleanedNodes: [],
      conflicts: curReport,
      settings: settingsStore.read(),
    };
  }
  if (!injectorRef || typeof injectorRef.cleanupOrphanedResidue !== 'function') {
    return {
      ok: false,
      error: '页面调试通道尚未就绪，请按 Ctrl+R / ⌘R 重载窗口释放旧插件残留',
      cleanedGlobals: [],
      cleanedNodes: [],
      conflicts: curReport,
      settings: settingsStore.read(),
    };
  }
  const cleanRes = await injectorRef.cleanupOrphanedResidue(safeTargets);
  if (cleanRes?.probe && typeof cleanRes.probe === 'object') {
    lastLiveDomSignals = cleanRes.probe;
    lastLiveDomProbedAt = Date.now();
  } else {
    await refreshLiveDomSignals(true);
  }
  invalidateConflictsCache();
  const nextReport = readConflictsCached(true);
  sidecarRev++;
  void injectorRef?.tick();
  return {
    ok: true,
    cleanedGlobals: cleanRes?.cleanedGlobals || [],
    cleanedNodes: cleanRes?.cleanedNodes || [],
    conflicts: nextReport,
    settings: settingsStore.read(),
  };
}

function readConflictsCached(force = false) {
  const now = Date.now();
  const diskSig = getPluginsDiskSignature();
  const diskChanged = Boolean(lastPluginsDiskSig && diskSig !== lastPluginsDiskSig);
  if (diskChanged) {
    cachedConflicts = null;
    void refreshLiveDomSignals(true);
  }
  lastPluginsDiskSig = diskSig;
  if (!force && !diskChanged && cachedConflicts && now - cachedConflictsAt < 12_000) return cachedConflicts;
  const curSettings = settingsStore.read();
  cachedConflicts = scanPluginConflicts({
    settings: curSettings,
    liveDomSignals: lastLiveDomSignals,
  });
  const detectedVer = cachedConflicts?.officialStatus?.installedVersion || '';
  const detectedSrc = cachedConflicts?.officialStatus?.source || '';
  const savedVer = String(curSettings.lastSeenOfficialVersion || '').trim();
  const curMaj = Number.parseInt(detectedVer.split('.')[0], 10) || 0;
  const savedMaj = Number.parseInt(savedVer.split('.')[0], 10) || 0;
  const shouldMigrateLegacyElectronVer = Boolean(
    detectedVer && detectedSrc !== 'electron-version-file' && savedVer && savedMaj >= 30 && curMaj > 0 && curMaj < 10
  );
  if (detectedVer && (!savedVer || shouldMigrateLegacyElectronVer)) {
    settingsStore.update({ lastSeenOfficialVersion: detectedVer });
  }
  cachedConflictsAt = now;
  return cachedConflicts;
}

function enterSafeMode() {
  const patch = {};
  for (const m of MODULES_CATALOG) patch[m.settingKey] = false;
  const next = settingsStore.update(patch);
  extSubagent.syncFromSettings(next);
  extSubagent.stopAllJobs();
  invalidateConflictsCache();
  sidecarRev++;
  const rep = readConflictsCached(true);
  void injectorRef?.tick();
  return { ok: true, settings: next, conflicts: rep };
}

async function performSafeUninstall({ removeUserData = false } = {}) {
  const targetDir = resolve(pluginRootDir);
  const normLower = targetDir.replace(/\\/g, '/').toLowerCase();
  if (basename(targetDir) !== 'agy-beautify' || !normLower.includes('/.gemini/config/plugins/agy-beautify')) {
    return { ok: false, error: '安全校验未通过：目标目录不是标准的 agy-beautify 插件目录，已中止删除' };
  }

  // 1. Fully restore original official shortcuts (keepDebugPort: false) & user env vars
  try {
    const cleanSettings = settingsStore.update({
      noTunEnabled: false,
      noTunStartMenuShortcut: false,
      noTunSyncUserEnv: false,
      noTunShortcutBootstrapped: true,
      noTunNoticeDismissed: true,
    });
    await proxyBridge.applySettings(cleanSettings, { keepDebugPort: false });
  } catch {}

  // 2. Clean launcher artifacts (and optionally user config/wallpapers)
  try {
    const launcherDir = getProxyLauncherDir(getConfigDir());
    if (existsSync(launcherDir)) rmSync(launcherDir, { recursive: true, force: true });
    if (removeUserData) {
      const cfgDir = getConfigDir();
      if (basename(cfgDir) === 'agy-beautify' && existsSync(cfgDir)) {
        rmSync(cfgDir, { recursive: true, force: true });
      }
    }
  } catch {}

  // 3. Dispose live CDP UI/CSS/i18n cleanly before removing plugin folder
  try { await injectorRef?.stop(); } catch {}

  // 4. Spawn detached post-exit folder remover so locked files are cleanly deleted after sidecar exits
  if (process.platform === 'win32') {
    const psCmd = `Start-Sleep -Milliseconds 1100; if (Test-Path -LiteralPath $env:AGY_DEL_DIR) { Remove-Item -LiteralPath $env:AGY_DEL_DIR -Recurse -Force -ErrorAction SilentlyContinue }`;
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', psCmd],
      { env: { ...process.env, AGY_DEL_DIR: targetDir }, detached: true, stdio: 'ignore', windowsHide: true },
    );
    child.unref();
  } else {
    const child = spawn(
      '/bin/sh',
      ['-c', 'sleep 1.1; rm -rf -- "$1"', 'sh', targetDir],
      { detached: true, stdio: 'ignore' },
    );
    child.unref();
  }

  setTimeout(() => { triggerShutdown?.('uninstalled'); }, 250);
  return {
    ok: true,
    removedDir: targetDir,
    removedUserData: Boolean(removeUserData),
    message: '✓ 已还原系统快捷方式/环境变量并卸载 AGY Beautify（零残留）。重启 Antigravity 即可完全移除侧边栏入口。',
  };
}

function invalidateConflictsCache() {
  cachedConflicts = null;
  cachedConflictsAt = 0;
}

function maybeBootstrapNoTunShortcut(curSettings) {
  if (process.platform !== 'win32' && process.platform !== 'darwin' && process.platform !== 'linux') return;
  if (!curSettings?.onboardingCompleted) return;
  if (curSettings.noTunModuleEnabled === false) return;
  if (curSettings.noTunShortcutBootstrapped) return;
  void proxyBridge.ensureDesktopShortcut(curSettings).then(res => {
    settingsStore.update({ noTunShortcutBootstrapped: true });
    if (res?.ok && res.desktopShortcut) {
      sidecarRev++;
      void injectorRef?.tick();
    }
  }).catch(() => {});
}

function getWallpaperCatalogForPage() {
  return listWallpapers().map(({ id, name, tone, builtin, kind, dataUri }) => ({
    id,
    name,
    tone: tone || 'both',
    builtin: Boolean(builtin),
    kind,
    // Inline tiny SVG data URIs (~1.5KB each) so switching built-in wallpapers/presets is 0ms instant!
    dataUri: kind === 'svg' ? dataUri : '',
  }));
}

function handleInvoke(payload = {}) {
  const { action, raw, replyId } = payload;

  // Modular Onboarding Wizard & Conflict Detector Actions
  if (action === 'reportLiveDomSignals') {
    if (payload.signals && typeof payload.signals === 'object') {
      lastLiveDomSignals = payload.signals;
      invalidateConflictsCache();
    }
    const rep = readConflictsCached(true);
    void injectorRef?.tick();
    return { replyId, silent: true, data: rep };
  }
  if (action === 'scanConflicts') {
    if (payload.signals && typeof payload.signals === 'object') {
      lastLiveDomSignals = payload.signals;
    }
    const rep = readConflictsCached(true);
    void injectorRef?.tick();
    return { replyId, silent: true, data: rep };
  }
  if (action === 'completeOnboarding') {
    bumpAckRev(payload);
    const modPatch = payload.patch && typeof payload.patch === 'object' ? { ...payload.patch } : {};
    const next = settingsStore.update({
      ...modPatch,
      onboardingCompleted: true,
      onboardingVersion: ONBOARDING_VERSION,
    });
    extSubagent.syncFromSettings(next);
    invalidateConflictsCache();
    sidecarRev++;
    maybeBootstrapNoTunShortcut(next);
    void injectorRef?.tick();
    const enabledCount = MODULES_CATALOG.filter(m => next[m.settingKey] !== false).length;
    return {
      replyId,
      data: { ok: true, settings: next, conflicts: readConflictsCached(true) },
      message: `✓ 已保存你的 DIY 模块组合（已启用 ${enabledCount}/${MODULES_CATALOG.length} 项模块），随时可在「模块 DIY」或侧边栏调整`,
      isError: false,
    };
  }
  if (action === 'applyModules') {
    bumpAckRev(payload);
    const modPatch = payload.patch && typeof payload.patch === 'object' ? { ...payload.patch } : {};
    const next = settingsStore.update(modPatch);
    extSubagent.syncFromSettings(next);
    invalidateConflictsCache();
    sidecarRev++;
    if (next.onboardingCompleted && next.noTunModuleEnabled !== false && !next.noTunShortcutBootstrapped) {
      maybeBootstrapNoTunShortcut(next);
    }
    const rep = readConflictsCached(true);
    void injectorRef?.tick();
    return {
      replyId,
      data: { ok: true, settings: next, conflicts: rep },
      message: payload.toast || '',
      silent: !payload.toast,
      isError: false,
    };
  }

  if (action === 'enterSafeMode') {
    const res = enterSafeMode();
    return {
      replyId,
      data: res,
      message: '🛡️ 已进入安全模式（全部 12 项模块已静音），Antigravity 已恢复原生外观，可随时重新勾选启用',
      isError: false,
    };
  }
  if (action === 'ackOfficialVersion') {
    const ver = String(payload.version || '').trim().slice(0, 40);
    if (ver) settingsStore.update({ lastSeenOfficialVersion: ver });
    invalidateConflictsCache();
    sidecarRev++;
    void injectorRef?.tick();
    return { replyId, silent: true, data: readConflictsCached(true) };
  }
  if (action === 'cleanupOrphanResidue') {
    return cleanupOrphanResidueOnServer(payload.target || 'all').then(res => {
      const cleanedTotal = (res.cleanedGlobals?.length || 0) + (res.cleanedNodes?.length || 0);
      return {
        replyId,
        data: res,
        message: res.ok
          ? (cleanedTotal > 0 ? `✓ 已清理 ${cleanedTotal} 处旧插件页面残留，冲突已解除！` : '✓ 当前窗口已无对应残留，可刷新确认')
          : (res.error || '清理残留失败'),
        isError: !res.ok,
      };
    });
  }
  if (action === 'uninstallPlugin') {
    return performSafeUninstall({ removeUserData: Boolean(payload.removeUserData) }).then(res => ({
      replyId,
      data: res,
      message: res.ok ? res.message : `卸载失败：${res.error}`,
      isError: !res.ok,
    }));
  }

  // External CLI Subagent Orchestrator Actions (Conversation-Attached Drawer)
  if (action === 'extSubagentToggleSession') {
    bumpAckRev(payload);
    const convId = String(payload.conversationId || '').trim();
    const wantOn = Boolean(payload.enabled);
    if (wantOn && !settingsStore.read().extSubagentEnabled) {
      const nextSet = settingsStore.update({ extSubagentEnabled: true });
      extSubagent.syncFromSettings(nextSet);
    }
    if (convId) {
      extSubagent.setConversationOverride(convId, wantOn ? 'on' : 'off');
    } else {
      const nextSet = settingsStore.update({ extSubagentEnabled: true, extSubagentGlobalEnabled: wantOn });
      extSubagent.syncFromSettings(nextSet);
    }
    sidecarRev++;
    void injectorRef?.tick();
    const snap = extSubagent.getSnapshot(convId);
    return {
      replyId,
      data: { ok: true, extSubagent: snap, settings: settingsStore.read() },
      message: wantOn
        ? '🤖 当前会话已开启外部子代理（主模型现在可调度 DeepSeek Harness CLI）'
        : '🔒 当前会话已关闭外部子代理（主模型仅可使用 Antigravity 内置子代理）',
      isError: false,
    };
  }
  if (action === 'extSubagentToggleGlobal') {
    bumpAckRev(payload);
    const wantOn = Boolean(payload.enabled);
    const nextSet = settingsStore.update({
      ...(wantOn ? { extSubagentEnabled: true } : {}),
      extSubagentGlobalEnabled: wantOn,
    });
    extSubagent.syncFromSettings(nextSet);
    sidecarRev++;
    void injectorRef?.tick();
    return {
      replyId,
      data: { ok: true, extSubagent: extSubagent.getSnapshot(payload.conversationId || ''), settings: nextSet },
      message: wantOn ? '✓ 已开启全局默认外部子代理（所有新会话默认可调度 DeepSeek CLI）' : '✓ 已关闭全局默认外部子代理',
      isError: false,
    };
  }
  if (action === 'extSubagentSetPolicy') {
    bumpAckRev(payload);
    const patch = {};
    if (typeof payload.permissionMode === 'string') patch.extSubagentPermissionMode = payload.permissionMode;
    if (typeof payload.provider === 'string') patch.extSubagentProvider = payload.provider.trim();
    if (typeof payload.model === 'string') patch.extSubagentModel = payload.model.trim();
    if (typeof payload.modelKey === 'string' && payload.modelKey.includes('::')) {
      const idx = payload.modelKey.indexOf('::');
      patch.extSubagentProvider = payload.modelKey.slice(0, idx).trim();
      patch.extSubagentModel = payload.modelKey.slice(idx + 2).trim();
    }
    if (typeof payload.routingPolicy === 'string') patch.extSubagentRoutingPolicy = payload.routingPolicy;
    if (typeof payload.orchestrationMode === 'string') patch.extSubagentOrchestrationMode = payload.orchestrationMode;
    if (typeof payload.autoSessionReuse === 'boolean') patch.extSubagentAutoReuseSession = payload.autoSessionReuse;
    if (typeof payload.customDirective === 'string') patch.extSubagentCustomDirective = payload.customDirective;
    if (typeof payload.authMode === 'string') patch.extSubagentAuthMode = payload.authMode;
    if (typeof payload.dshCliPath === 'string') patch.extSubagentDshPath = payload.dshCliPath.trim();
    if (payload.maxConcurrent !== undefined) patch.extSubagentMaxConcurrent = Number(payload.maxConcurrent);
    if (payload.cooldownSec !== undefined) patch.extSubagentCooldownSec = Number(payload.cooldownSec);
    if (Array.isArray(payload.allowedModels)) patch.extSubagentAllowedModels = payload.allowedModels;
    if (Array.isArray(payload.rolePresets)) patch.extSubagentRolePresets = payload.rolePresets;
    const nextSet = settingsStore.update(patch);
    extSubagent.syncFromSettings(nextSet);
    sidecarRev++;
    void injectorRef?.tick();
    return {
      replyId,
      data: { ok: true, extSubagent: extSubagent.getSnapshot(payload.conversationId || '', { forceDetect: Boolean(patch.extSubagentDshPath) }), settings: nextSet },
      message: '✓ 已更新子代理模型与编排策略',
      isError: false,
    };
  }
  if (action === 'extSubagentResetBreaker') {
    extSubagent.resetCircuitBreaker(payload.provider || '');
    sidecarRev++;
    void injectorRef?.tick();
    return {
      replyId,
      data: { ok: true, extSubagent: extSubagent.getSnapshot(payload.conversationId || '') },
      message: '✓ 已重置风控熔断冷却',
      isError: false,
    };
  }
  if (action === 'extSubagentResetSessions') {
    extSubagent.resetStickySessions(payload.conversationId || '');
    sidecarRev++;
    void injectorRef?.tick();
    return {
      replyId,
      data: { ok: true, extSubagent: extSubagent.getSnapshot(payload.conversationId || '') },
      message: '✓ 已清空当前热会话缓存，下次调度将开启干净新上下文',
      isError: false,
    };
  }
  if (action === 'extSubagentPing') {
    return extSubagent.ping({
      provider: payload.provider || '',
      model: payload.model || '',
      modelKey: payload.modelKey || '',
      authMode: payload.authMode || '',
    }).then(res => ({
      replyId,
      data: { ok: res.ok, ping: res, extSubagent: extSubagent.getSnapshot(payload.conversationId || '') },
      message: res.ok
        ? `✓ 连通成功！${res.provider ? res.provider + '::' : ''}${res.model}${res.isFreeModel ? ' [免费 0x]' : ''} (${(res.latencyMs / 1000).toFixed(1)}s)`
        : `✗ 连通测试失败：${res.error}`,
      isError: !res.ok,
    }));
  }
  if (action === 'extSubagentManualRun') {
    return extSubagent.runTask({
      task: payload.task || '',
      conversationId: payload.conversationId || '',
      cwd: payload.cwd || '',
      sessionId: payload.sessionId || '',
      newSession: Boolean(payload.newSession),
      provider: payload.provider || '',
      model: payload.model || '',
      modelKey: payload.modelKey || '',
      permissionMode: payload.permissionMode || '',
      roleId: payload.roleId || '',
      role: payload.role || '用户编排',
      fromPanel: true,
      async: true,
    }).then(res => ({
      replyId,
      data: { ...res, extSubagent: extSubagent.getSnapshot(payload.conversationId || '') },
      message: res.ok
        ? `🚀 已派发给 ${res.job?.provider || ''}::${res.job?.model || ''} (${res.job?.jobId})，实时日志同步中...`
        : `派发失败：${res.error}`,
      isError: !res.ok,
    }));
  }
  if (action === 'extSubagentStop') {
    const res = extSubagent.stopJob(payload.jobId || '');
    return {
      replyId,
      data: { ...res, extSubagent: extSubagent.getSnapshot(payload.conversationId || '') },
      message: res.ok ? '🛑 已中止该 DeepSeek 子代理进程' : (res.error || '中止失败'),
      isError: !res.ok,
    };
  }
  if (action === 'extSubagentClear') {
    extSubagent.clearFinishedJobs(payload.conversationId || '');
    return {
      replyId,
      silent: true,
      data: { ok: true, extSubagent: extSubagent.getSnapshot(payload.conversationId || '') },
    };
  }
  if (action === 'extSubagentLaunchDesktop') {
    const res = extSubagent.launchDesktopApp();
    return {
      replyId,
      data: res,
      message: res.ok ? res.message : res.error,
      isError: !res.ok,
    };
  }
  if (action === 'extSubagentRefresh') {
    const snap = extSubagent.getSnapshot(payload.conversationId || '', { forceDetect: true });
    void injectorRef?.tick();
    return { replyId, silent: true, data: { ok: true, extSubagent: snap } };
  }

  // Side-panel Office Document Preview Actions (Word / Excel / PowerPoint / CSV)
  if (action === 'previewOffice') {
    return { replyId, silent: true, data: previewOfficeFile(raw) };
  }
  if (action === 'previewOfficeStat') {
    return { replyId, silent: true, data: statOfficeFile(raw) };
  }

  // Built-in No-TUN Proxy Bridge Actions (from Quick Studio / Page)
  if (action === 'proxyToggle') {
    const cur = settingsStore.read();
    const enable = typeof payload.enabled === 'boolean' ? payload.enabled : !cur.noTunEnabled;
    const next = settingsStore.update({
      noTunEnabled: enable,
      noTunShortcutBootstrapped: true,
      ...(enable ? { noTunNoticeDismissed: false } : {}),
    });
    return proxyBridge.applySettings(next).then(res => {
      sidecarRev++;
      void injectorRef?.tick();
      if (!res.ok) return { message: `免 TUN 代理配置失败：${res.error}`, isError: true };
      if (!enable) return { message: '已关闭免 TUN 代理，并还原原有快捷方式与环境变量', isError: false };
      const px = res.status?.effectiveProxy?.url || '系统代理';
      const hasDesk = Boolean(res.status?.desktopShortcut);
      return {
        message: res.status?.running?.injected
          ? `免 TUN 代理已开启 (${px})${hasDesk ? ' · 桌面已生成「Antigravity (免 TUN)」图标' : ''}`
          : `✓ 免 TUN 已开启 (${px})！${hasDesk ? '已在桌面生成「Antigravity (免 TUN)」快捷方式，以后双击它或点「重启生效」即可关 TUN' : '重启 Antigravity 后即可关闭 TUN 模式'}`,
        isError: false,
      };
    });
  }
  if (action === 'proxyEnsureDesktop') {
    const patch = { noTunShortcutBootstrapped: true };
    if (typeof payload.includeStartMenu === 'boolean') patch.noTunStartMenuShortcut = payload.includeStartMenu;
    const next = settingsStore.update(patch);
    return proxyBridge.ensureDesktopShortcut(next).then(res => {
      sidecarRev++;
      void injectorRef?.tick();
      if (!res.ok) return { message: `生成启动入口失败：${res.error}`, isError: true };
      const isMac = process.platform === 'darwin';
      const isLinux = process.platform === 'linux';
      const smTxt = res.startMenuShortcut
        ? (isMac ? '（并已同步添加到 ~/Applications）' : isLinux ? '（并已同步添加到 Linux 应用菜单）' : '（并已同步添加到开始菜单）')
        : '';
      return {
        message: `✓ 已在桌面生成「${res.status?.desktopShortcutName || 'Antigravity (免 TUN)'}」${smTxt}，关闭 TUN 后双击该图标即可启动`,
        isError: false,
      };
    });
  }
  if (action === 'proxyToggleStartMenu') {
    const cur = settingsStore.read();
    const enableSm = typeof payload.enabled === 'boolean' ? payload.enabled : !cur.noTunStartMenuShortcut;
    const next = settingsStore.update({ noTunStartMenuShortcut: enableSm, noTunShortcutBootstrapped: true });
    const runner = next.noTunEnabled ? proxyBridge.applySettings(next) : proxyBridge.ensureDesktopShortcut(next);
    return runner.then(res => {
      sidecarRev++;
      void injectorRef?.tick();
      const isMac = process.platform === 'darwin';
      const isLinux = process.platform === 'linux';
      const smLbl = isMac ? '~/Applications' : isLinux ? '应用菜单' : '开始菜单';
      if (!res.ok) return { message: `同步${smLbl}入口失败：${res.error}`, isError: true };
      return {
        message: enableSm
          ? (isMac
            ? '✓ 已同步在 ~/Applications 生成「Antigravity (免 TUN).app」'
            : isLinux
              ? '✓ 已同步在应用菜单 (~/.local/share/applications) 生成「Antigravity (免 TUN).desktop」'
              : '✓ 已同步在开始菜单生成「Antigravity (免 TUN).lnk」')
          : (isMac
            ? '✓ 已从 ~/Applications 移除免 TUN 副本'
            : isLinux
              ? '✓ 已从 Linux 应用菜单移除免 TUN 入口'
              : '✓ 已从开始菜单移除「Antigravity (免 TUN).lnk」'),
        isError: false,
      };
    });
  }
  if (action === 'proxyDismissNotice') {
    bumpAckRev(payload);
    settingsStore.update({ noTunNoticeDismissed: true });
    sidecarRev++;
    void injectorRef?.tick();
    return { ok: true, silent: true };
  }
  if (action === 'proxyTest') {
    return proxyBridge.testConnectivity(payload.proxyUrl || '').then(res => {
      if (!res.ok) return { message: `代理测试失败：${res.error}`, isError: true };
      const detail = res.rttMs ? `往返 ${res.rttMs}ms · 首次建连 ${res.latencyMs}ms` : `${res.latencyMs}ms`;
      return {
        message: `✓ HTTP 代理直通正常 (${res.proxyUrl} · ${detail})，可安全关闭 TUN 模式`,
        isError: false,
      };
    });
  }
  if (action === 'proxyRestart') {
    const next = settingsStore.update({ noTunEnabled: true });
    return proxyBridge.restartIntoNoTun(next).then(res => ({
      message: res.ok ? res.message : `重启失败：${res.error}`,
      isError: !res.ok,
    }));
  }

  // Built-in GitHub Release Updater Actions
  if (action === 'checkUpdate') {
    return updater.checkForUpdate({ force: true }).then(st => {
      void injectorRef?.tick();
      if (st.status === 'error') return { message: `检查更新失败：${st.error}`, isError: true };
      if (st.hasUpdate) return { message: `发现新版本 v${st.latestVersion}（当前 v${st.currentVersion}），可点击顶部更新按钮一键升级`, isError: false };
      return { message: `当前已是最新版本 v${st.currentVersion}`, isError: false };
    });
  }
  if (action === 'installUpdate') {
    return updater.installUpdate().then(res => {
      void injectorRef?.tick();
      return { message: res.message, isError: !res.ok };
    });
  }

  // Quick Studio & In-Page Settings Actions
  if (action === 'refreshTelemetry') {
    void injectorRef?.tick();
    return { ok: true, silent: true };
  }
  if (action === 'refreshDashboard') {
    readUsageCached(true);
    void injectorRef?.tick();
    return { ok: true, silent: true };
  }
  if (action === 'updateSettings') {
    bumpAckRev(payload);
    const patch = payload.patch && typeof payload.patch === 'object' ? { ...payload.patch } : {};
    if (!('activePreset' in patch)) patch.activePreset = 'custom';
    const next = settingsStore.update(patch);
    extSubagent.syncFromSettings(next);
    invalidateConflictsCache();
    void injectorRef?.tick();
    return { ok: true, silent: true };
  }
  if (action === 'applyPreset') {
    bumpAckRev(payload);
    const patch = getPresetPatch(payload.presetId);
    if (!patch) return { message: '未找到该预设方案', isError: true };
    settingsStore.update(patch);
    void injectorRef?.tick();
    const meta = PRESETS.find(p => p.id === payload.presetId);
    return { message: `已切换风格：${meta?.name || payload.presetId}`, isError: false };
  }
  if (action === 'uploadWallpaper') {
    bumpAckRev(payload);
    try {
      const id = saveCustomWallpaper(payload.filename, payload.dataUri);
      settingsStore.update({ wallpaperId: id, activePreset: 'custom' });
      void injectorRef?.tick();
      return { message: `已应用自定义壁纸：${payload.filename}`, isError: false };
    } catch (err) {
      return { message: `导入壁纸失败：${err.message}`, isError: true };
    }
  }
  if (action === 'deleteWallpaper') {
    bumpAckRev(payload);
    const id = String(payload.id || '');
    deleteCustomWallpaper(id);
    if (settingsStore.read().wallpaperId === id) {
      settingsStore.update({ wallpaperId: 'none', activePreset: 'custom' });
    }
    void injectorRef?.tick();
    return { message: '已删除自定义壁纸', isError: false };
  }

  // Right-Click Reveal File Actions
  if (!raw) return { message: '未检测到文件路径', isError: true };
  if (action === 'reveal') {
    const res = revealInFileManager(raw);
    if (!res.ok) return { message: res.error || '打开文件夹失败', isError: true };
    settingsStore.recordReveal({ path: res.localPath, folder: res.folderPath, name: basename(res.localPath) || res.localPath });
    return {
      message: res.fallback ? `原文件不存在，已打开上级目录：${res.folderPath}` : `已打开所在文件夹：${res.folderPath}`,
      isError: false,
      result: res,
    };
  }
  if (action === 'open') {
    const res = openTargetWithDefaultApp(raw);
    if (!res.ok) return { message: res.error || '打开文件失败', isError: true };
    settingsStore.recordReveal({ path: res.localPath, folder: res.folderPath, name: basename(res.localPath) || res.localPath });
    return { message: `已打开：${basename(res.targetPath) || res.targetPath}`, isError: false, result: res };
  }
  if (action === 'terminal') {
    const res = openTerminalInFolder(raw);
    if (!res.ok) return { message: res.error || '打开终端失败', isError: true };
    return { message: `已在终端打开：${res.folderPath}`, isError: false, result: res };
  }
  return { message: `未知操作: ${action}`, isError: true };
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  installEpipeGuard();
  ensureLoopbackNoProxy();
  await extSubagent.startBridge();

  const injector = startBeautifyInjector({
    productRoots: getProductRoots(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR),
    getSettings: () => settingsStore.read(),
    getSettingsMeta: () => ({ ackClientRev, sidecarRev }),
    getWallpaperDataUri: id => resolveWallpaperDataUri(id),
    getWallpaperCatalog: () => getWallpaperCatalogForPage(),
    getPresets: () => PRESETS.map(({ id, name, desc, icon, patch }) => ({ id, name, desc, icon, patch })),
    getModulesMeta: () => ({ modules: MODULES_CATALOG, profiles: MODULE_PROFILES, onboardingVersion: ONBOARDING_VERSION }),
    isFreshInstall: () => !settingsStore.existedAtStart,
    getTelemetry: async convId => {
      if (convId && extSubagent.readState().activeConversationId !== convId) {
        extSubagent.updateState({ activeConversationId: convId });
      }
      const extSnap = extSubagent.getSnapshot(convId);
      return {
        context: telemetryEngine.getConversationMetrics(convId),
        quotas: await telemetryEngine.fetchQuota(),
        dashboard: readUsageCached(false),
        update: updater.getState(),
        proxy: await proxyBridge.getStatus({ force: false }),
        conflicts: readConflictsCached(false),
        extSubagent: extSnap,
        taskMonitor: buildConvMonitor(convId, { allowLatest: true, dshSnap: extSnap }),
      };
    },
    onInvoke: handleInvoke,
    onStatus: s => { lastStatus = s; },
  });
  injectorRef = injector;

  if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT && process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN?.trim()) {
    const { SidecarApp, Response } = await import('sidecar_sdk');
    const app = new SidecarApp();
    const html = createSidebarHtml();
    const script = createSidebarScript();

    app.page('/', () => html);
    app.page('/ui.html', () => html);
    app.page('/app.js', () => script);

    app.api('/wallpaper', data => {
      const id = String(data?.id || '');
      const all = listWallpapers();
      const found = all.find(w => w.id === id);
      if (!found || found.kind === 'none') return new Response('', { status: 404 });
      if (found.kind === 'svg') {
        const b64 = found.dataUri.split(',')[1] || '';
        return new Response(Buffer.from(b64, 'base64'), { contentType: 'image/svg+xml' });
      }
      if (found.filePath && existsSync(found.filePath)) {
        return new Response(readFileSync(found.filePath), { contentType: found.mime || 'image/jpeg' });
      }
      return new Response('', { status: 404 });
    }, 'GET');

    app.api('/api/state', async data => {
      const convId = data?.conversationId || app.config?.conversationId || '';
      const wallpapers = listWallpapers().map(({ id, name, tone, builtin }) => ({ id, name, tone, builtin }));
      const diskSig = getPluginsDiskSignature();
      const diskChanged = Boolean(lastPluginsDiskSig && diskSig !== lastPluginsDiskSig);
      if (data?.forceConflicts || diskChanged || !lastLiveDomSignals || Date.now() - lastLiveDomProbedAt >= 12_000) {
        await refreshLiveDomSignals(Boolean(data?.forceConflicts || diskChanged));
      }
      const extSnap = extSubagent.getSnapshot(convId, { forceDetect: Boolean(data?.forceExtDetect) });
      return {
        ...lastStatus,
        cdpState: injector.status(),
        cdpError: injector.lastError?.() || '',
        attachedCount: injector.attachedPages(),
        settings: settingsStore.read(),
        wallpapers,
        presets: PRESETS.map(({ id, name, desc, icon }) => ({ id, name, desc, icon })),
        fontPresets: FONT_PRESETS,
        modules: MODULES_CATALOG,
        moduleProfiles: MODULE_PROFILES,
        context: telemetryEngine.getConversationMetrics(convId),
        quotas: await telemetryEngine.fetchQuota(),
        usage: data?.includeUsage ? readUsageCached(false) : cachedUsage,
        update: updater.getState(),
        proxy: await proxyBridge.getStatus({ force: Boolean(data?.forceProxy) }),
        conflicts: readConflictsCached(Boolean(data?.forceConflicts || diskChanged)),
        extSubagent: extSnap,
        taskMonitor: buildConvMonitor(convId, { allowLatest: true, dshSnap: extSnap }),
      };
    }, 'POST');

    app.api('/api/ext-subagent/status', data => ({
      ok: true,
      extSubagent: extSubagent.getSnapshot(data?.conversationId || '', { forceDetect: data?.force !== false }),
      settings: settingsStore.read(),
    }), 'POST');

    app.api('/api/ext-subagent/config', data => {
      const patch = {};
      if (typeof data?.extSubagentEnabled === 'boolean') patch.extSubagentEnabled = data.extSubagentEnabled;
      if (typeof data?.extSubagentGlobalEnabled === 'boolean') {
        patch.extSubagentGlobalEnabled = data.extSubagentGlobalEnabled;
        if (data.extSubagentGlobalEnabled) patch.extSubagentEnabled = true;
      }
      if (typeof data?.extSubagentBackend === 'string') patch.extSubagentBackend = data.extSubagentBackend;
      if (typeof data?.extSubagentDshPath === 'string') patch.extSubagentDshPath = data.extSubagentDshPath;
      if (typeof data?.extSubagentAuthMode === 'string') patch.extSubagentAuthMode = data.extSubagentAuthMode;
      if (typeof data?.extSubagentProvider === 'string') patch.extSubagentProvider = data.extSubagentProvider.trim();
      if (typeof data?.extSubagentModel === 'string') patch.extSubagentModel = data.extSubagentModel.trim();
      if (typeof data?.modelKey === 'string' && data.modelKey.includes('::')) {
        const idx = data.modelKey.indexOf('::');
        patch.extSubagentProvider = data.modelKey.slice(0, idx).trim();
        patch.extSubagentModel = data.modelKey.slice(idx + 2).trim();
      }
      if (typeof data?.extSubagentRoutingPolicy === 'string') patch.extSubagentRoutingPolicy = data.extSubagentRoutingPolicy;
      if (typeof data?.extSubagentOrchestrationMode === 'string') patch.extSubagentOrchestrationMode = data.extSubagentOrchestrationMode;
      if (typeof data?.extSubagentAutoReuseSession === 'boolean') patch.extSubagentAutoReuseSession = data.extSubagentAutoReuseSession;
      if (typeof data?.extSubagentCustomDirective === 'string') patch.extSubagentCustomDirective = data.extSubagentCustomDirective;
      if (Array.isArray(data?.extSubagentAllowedModels)) patch.extSubagentAllowedModels = data.extSubagentAllowedModels;
      if (Array.isArray(data?.extSubagentRolePresets)) patch.extSubagentRolePresets = data.extSubagentRolePresets;
      if (typeof data?.extSubagentPermissionMode === 'string') patch.extSubagentPermissionMode = data.extSubagentPermissionMode;
      if (data?.extSubagentTimeoutSec !== undefined) patch.extSubagentTimeoutSec = Number(data.extSubagentTimeoutSec);
      if (data?.extSubagentMaxConcurrent !== undefined) patch.extSubagentMaxConcurrent = Number(data.extSubagentMaxConcurrent);
      if (data?.extSubagentCooldownSec !== undefined) patch.extSubagentCooldownSec = Number(data.extSubagentCooldownSec);
      if (typeof data?.extSubagentShowDrawer === 'boolean') patch.extSubagentShowDrawer = data.extSubagentShowDrawer;

      const convId = String(data?.conversationId || extSubagent.readState().activeConversationId || '').trim();
      if (data?.sessionOverride === 'on' || data?.sessionOverride === true) {
        patch.extSubagentEnabled = true;
      }
      const next = Object.keys(patch).length > 0 ? settingsStore.update(patch) : settingsStore.read();
      extSubagent.syncFromSettings(next);
      if (convId && data && 'sessionOverride' in data) {
        extSubagent.setConversationOverride(convId, data.sessionOverride);
      }
      invalidateConflictsCache();
      sidecarRev++;
      void injector.tick();
      return {
        ok: true,
        settings: next,
        extSubagent: extSubagent.getSnapshot(convId, { forceDetect: 'extSubagentDshPath' in patch }),
      };
    }, 'POST');

    app.api('/api/ext-subagent/reset-breaker', data => {
      extSubagent.resetCircuitBreaker(data?.provider || '');
      sidecarRev++;
      void injector.tick();
      return { ok: true, extSubagent: extSubagent.getSnapshot(data?.conversationId || '') };
    }, 'POST');

    app.api('/api/ext-subagent/reset-sessions', data => {
      extSubagent.resetStickySessions(data?.conversationId || '');
      sidecarRev++;
      void injector.tick();
      return { ok: true, extSubagent: extSubagent.getSnapshot(data?.conversationId || '') };
    }, 'POST');

    app.api('/api/ext-subagent/api-key', data => {
      const res = extSubagent.saveApiKey(data?.apiKey || '');
      sidecarRev++;
      void injector.tick();
      return {
        ...res,
        extSubagent: extSubagent.getSnapshot(data?.conversationId || '', { forceDetect: true }),
      };
    }, 'POST');

    app.api('/api/ext-subagent/ping', async data => {
      const pingRes = await extSubagent.ping({
        provider: data?.provider || '',
        model: data?.model || '',
        modelKey: data?.modelKey || '',
        authMode: data?.authMode || '',
      });
      return {
        ok: pingRes.ok,
        ping: pingRes,
        extSubagent: extSubagent.getSnapshot(data?.conversationId || ''),
      };
    }, 'POST');

    app.api('/api/ext-subagent/run', async data => {
      const res = await extSubagent.runTask({
        task: data?.task || '',
        conversationId: data?.conversationId || extSubagent.readState().activeConversationId || '',
        cwd: data?.cwd || '',
        sessionId: data?.sessionId || '',
        newSession: Boolean(data?.newSession),
        provider: data?.provider || '',
        model: data?.model || '',
        modelKey: data?.modelKey || '',
        permissionMode: data?.permissionMode || '',
        roleId: data?.roleId || '',
        role: data?.role || '用户编排',
        fromPanel: true,
        async: data?.async !== false,
      });
      return {
        ...res,
        extSubagent: extSubagent.getSnapshot(data?.conversationId || ''),
      };
    }, 'POST');

    app.api('/api/ext-subagent/stop', data => {
      const res = extSubagent.stopJob(data?.jobId || '');
      return {
        ...res,
        extSubagent: extSubagent.getSnapshot(data?.conversationId || ''),
      };
    }, 'POST');

    app.api('/api/ext-subagent/clear', data => {
      extSubagent.clearFinishedJobs(data?.conversationId || '');
      return {
        ok: true,
        extSubagent: extSubagent.getSnapshot(data?.conversationId || ''),
      };
    }, 'POST');

    app.api('/api/ext-subagent/launch-desktop', () => extSubagent.launchDesktopApp(), 'POST');

    app.api('/api/conflicts', async data => {
      if (data?.force !== false) {
        await refreshLiveDomSignals(true);
      }
      const rep = readConflictsCached(true);
      void injector.tick();
      return { ok: true, conflicts: rep, settings: settingsStore.read() };
    }, 'POST');

    app.api('/api/conflicts/cleanup-residue', async data => {
      return await cleanupOrphanResidueOnServer(data?.target || 'all');
    }, 'POST');

    app.api('/api/conflicts/avoid-all', async () => {
      const rep = readConflictsCached(true);
      const patch = rep.recommendedDisablePatch || {};
      const keys = Object.keys(patch);
      if (keys.length === 0) {
        return { ok: true, disabledCount: 0, settings: settingsStore.read(), conflicts: rep };
      }
      const next = settingsStore.update(patch);
      invalidateConflictsCache();
      sidecarRev++;
      const nextRep = readConflictsCached(true);
      void injector.tick();
      return { ok: true, disabledCount: keys.length, settings: next, conflicts: nextRep };
    }, 'POST');

    app.api('/api/modules/apply', data => {
      const patch = data?.patch && typeof data.patch === 'object' ? { ...data.patch } : {};
      if (data?.completeOnboarding) {
        patch.onboardingCompleted = true;
        patch.onboardingVersion = ONBOARDING_VERSION;
      }
      const next = settingsStore.update(patch);
      extSubagent.syncFromSettings(next);
      invalidateConflictsCache();
      sidecarRev++;
      if (next.onboardingCompleted && next.noTunModuleEnabled !== false && !next.noTunShortcutBootstrapped) {
        maybeBootstrapNoTunShortcut(next);
      }
      const rep = readConflictsCached(true);
      void injector.tick();
      return { ok: true, settings: next, conflicts: rep };
    }, 'POST');

    app.api('/api/wizard/open', async data => {
      const step = Number(data?.step) || 1;
      const ok = await injector.openWizard(step);
      return { ok };
    }, 'POST');

    app.api('/api/cdp/repair', async data => {
      return await proxyBridge.repairCdpAndRestart({ restart: data?.restart !== false });
    }, 'POST');

    app.api('/api/plugin/safe-mode', () => enterSafeMode(), 'POST');

    app.api('/api/plugin/ack-official-version', data => {
      const ver = String(data?.version || '').trim().slice(0, 40);
      if (ver) settingsStore.update({ lastSeenOfficialVersion: ver });
      invalidateConflictsCache();
      sidecarRev++;
      void injector.tick();
      return { ok: true, conflicts: readConflictsCached(true) };
    }, 'POST');

    app.api('/api/plugin/uninstall', async data => {
      return await performSafeUninstall({ removeUserData: Boolean(data?.removeUserData) });
    }, 'POST');

    app.api('/api/proxy/status', async data => ({
      ok: true,
      proxy: await proxyBridge.getStatus({ force: data?.force !== false }),
    }), 'POST');

    app.api('/api/proxy/apply', async data => {
      const patch = {};
      if (typeof data?.noTunEnabled === 'boolean') patch.noTunEnabled = data.noTunEnabled;
      if (data?.noTunSource === 'auto' || data?.noTunSource === 'manual') patch.noTunSource = data.noTunSource;
      if (typeof data?.noTunProxyUrl === 'string') patch.noTunProxyUrl = data.noTunProxyUrl;
      if (typeof data?.noTunNoProxy === 'string') patch.noTunNoProxy = data.noTunNoProxy;
      if (typeof data?.noTunSyncShortcuts === 'boolean') patch.noTunSyncShortcuts = data.noTunSyncShortcuts;
      if (typeof data?.noTunStartMenuShortcut === 'boolean') patch.noTunStartMenuShortcut = data.noTunStartMenuShortcut;
      if (typeof data?.noTunSyncUserEnv === 'boolean') patch.noTunSyncUserEnv = data.noTunSyncUserEnv;
      const next = settingsStore.update(patch);
      const onlyStartMenuToggle = Object.keys(patch).length === 1 && 'noTunStartMenuShortcut' in patch && !next.noTunEnabled;
      const res = onlyStartMenuToggle
        ? await proxyBridge.ensureDesktopShortcut(next)
        : await proxyBridge.applySettings(next, { keepDebugPort: true });
      sidecarRev++;
      void injector.tick();
      return { ...res, settings: next };
    }, 'POST');

    app.api('/api/proxy/restore', async data => {
      const keepDebugPort = data?.keepDebugPort !== false;
      const next = settingsStore.update({
        noTunEnabled: false,
        noTunStartMenuShortcut: false,
        noTunSyncUserEnv: false,
        noTunShortcutBootstrapped: true,
        noTunNoticeDismissed: true,
      });
      const res = await proxyBridge.applySettings(next, { keepDebugPort });
      sidecarRev++;
      void injector.tick();
      return { ...res, keepDebugPort, settings: next };
    }, 'POST');

    app.api('/api/proxy/desktop-shortcut', async data => {
      const patch = { noTunShortcutBootstrapped: true };
      if (typeof data?.noTunStartMenuShortcut === 'boolean') patch.noTunStartMenuShortcut = data.noTunStartMenuShortcut;
      const next = settingsStore.update(patch);
      const res = await proxyBridge.ensureDesktopShortcut(next);
      sidecarRev++;
      void injector.tick();
      return { ...res, settings: next };
    }, 'POST');

    app.api('/api/proxy/test', async data => {
      return await proxyBridge.testConnectivity(data?.proxyUrl || '');
    }, 'POST');

    app.api('/api/proxy/restart', async () => {
      const next = settingsStore.update({ noTunEnabled: true });
      sidecarRev++;
      void injector.tick();
      return await proxyBridge.restartIntoNoTun(next);
    }, 'POST');

    app.api('/api/update/check', async data => {
      const state = await updater.checkForUpdate({ force: data?.force !== false });
      void injector.tick();
      return { ok: state.status !== 'error', update: state };
    }, 'POST');

    app.api('/api/update/install', async () => {
      const res = await updater.installUpdate();
      void injector.tick();
      return { ...res, update: updater.getState() };
    }, 'POST');

    app.api('/api/settings', data => {
      const patch = data && typeof data === 'object' ? { ...data } : {};
      if (!('activePreset' in patch)) patch.activePreset = 'custom';
      if ('themeMode' in patch && !('wallpaperId' in patch)) {
        const curWp = settingsStore.read().wallpaperId;
        if (patch.themeMode === 'light' && ['deep-ocean-glass', 'gemini-aurora', 'midnight-grid', 'cyberpunk-neon-city'].includes(curWp)) {
          patch.wallpaperId = 'liquid-prism-light';
        } else if (patch.themeMode === 'dark' && ['liquid-prism-light', 'sakura-mist-light', 'organic-biophilic-grove'].includes(curWp)) {
          patch.wallpaperId = 'deep-ocean-glass';
        }
      }
      const next = settingsStore.update(patch);
      extSubagent.syncFromSettings(next);
      invalidateConflictsCache();
      sidecarRev++;
      void injector.tick();
      return { ok: true, settings: next };
    }, 'POST');

    app.api('/api/compact', async () => {
      const ok = await injector.triggerCompact();
      return { ok };
    }, 'POST');

    app.api('/api/preset', data => {
      const patch = getPresetPatch(data?.presetId);
      if (!patch) return { ok: false, error: '未找到预设方案' };
      const next = settingsStore.update(patch);
      extSubagent.syncFromSettings(next);
      invalidateConflictsCache();
      sidecarRev++;
      void injector.tick();
      return { ok: true, settings: next };
    }, 'POST');

    app.api('/api/wallpaper/upload', data => {
      try {
        const id = saveCustomWallpaper(data?.filename, data?.dataUri);
        const next = settingsStore.update({ wallpaperId: id, activePreset: 'custom' });
        sidecarRev++;
        void injector.tick();
        return { ok: true, id, settings: next };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }, 'POST');

    app.api('/api/wallpaper/import-path', data => {
      try {
        const id = importWallpaperFromLocalPath(data?.path);
        const next = settingsStore.update({ wallpaperId: id, activePreset: 'custom' });
        sidecarRev++;
        void injector.tick();
        return { ok: true, id, settings: next };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }, 'POST');

    app.api('/api/wallpaper/delete', data => {
      const id = String(data?.id || '');
      deleteCustomWallpaper(id);
      const cur = settingsStore.read();
      if (cur.wallpaperId === id) settingsStore.update({ wallpaperId: 'none', activePreset: 'custom' });
      sidecarRev++;
      void injector.tick();
      return { ok: true, settings: settingsStore.read() };
    }, 'POST');

    app.api('/api/reveal', data => handleInvoke({ action: 'reveal', raw: data?.raw }), 'POST');
    app.api('/api/clear-reveals', () => ({ ok: true, settings: settingsStore.clearReveals() }), 'POST');
    await app.run();
  }

  let stopping = false;
  const shutdown = async reason => {
    if (stopping) return;
    stopping = true;
    clearTimeout(initUpdateTimer);
    clearTimeout(initShortcutTimer);
    clearInterval(periodicUpdateTimer);
    stopWatching();
    console.log('[agy-beautify] stopping:', reason);
    try {
      await extSubagent.stopBridge();
      await injector.stop();
    }
    finally { process.exit(0); }
  };
  triggerShutdown = reason => { void shutdown(reason); };

  // First-run Windows / macOS / Linux convenience: automatically prepare the non-invasive Desktop
  // "Antigravity (免 TUN)" launcher once — ONLY after onboarding is completed AND No-TUN module is enabled!
  const initShortcutTimer = setTimeout(() => {
    maybeBootstrapNoTunShortcut(settingsStore.read());
  }, 1500);
  initShortcutTimer.unref?.();

  // Passive background check on startup (10s delay) & every 6 hours when enabled
  const runAutoUpdateCheck = () => {
    if (settingsStore.read().autoCheckUpdate === false) return;
    void updater.checkForUpdate({ force: false }).then(() => { void injector.tick(); }).catch(() => {});
  };
  const initUpdateTimer = setTimeout(runAutoUpdateCheck, 10_000);
  initUpdateTimer.unref?.();
  const periodicUpdateTimer = setInterval(runAutoUpdateCheck, 6 * 3600_000);
  periodicUpdateTimer.unref?.();

  const stopWatching = startSelfReloadWatcher(dirname(fileURLToPath(import.meta.url)), () => void shutdown('files changed'));
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => void shutdown(sig));
}
