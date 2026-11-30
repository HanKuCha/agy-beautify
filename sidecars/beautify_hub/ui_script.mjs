export function createSidebarScript() {
  return `const post = async (url, body = {}) => {
  if (window.sidecar && typeof window.sidecar.fetch === 'function') {
    const res = await window.sidecar.fetch(url, { method: 'POST', body: JSON.stringify(body) });
    return res.json();
  }
  const token = new URLSearchParams(location.search).get('token') || '';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { 'x-sidecar-token': token } : {}) },
    body: JSON.stringify(body),
  });
  return res.json();
};

const fmtTok = n => {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e5 ? 0 : 1) + 'K';
  return String(v);
};

let wpFilter = 'all';
let latestData = null;

function detectHostIsDark() {
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(bg);
  if (hex) {
    const n = parseInt(hex[1], 16);
    const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    return (0.299 * r + 0.587 * g + 0.114 * b) < 130;
  }
  const rgb = /rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)/i.exec(bg);
  if (rgb) {
    return (0.299 * +rgb[1] + 0.587 * +rgb[2] + 0.114 * +rgb[3]) < 130;
  }
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function syncPanelTheme(themeMode) {
  const dark = themeMode === 'dark' ? true : themeMode === 'light' ? false : detectHostIsDark();
  document.documentElement.setAttribute('data-ui-theme', dark ? 'dark' : 'light');
}

window.addEventListener('message', ev => {
  if (ev.data?.type === 'theme-change') {
    setTimeout(() => syncPanelTheme(latestData?.settings?.themeMode || 'auto'), 20);
  }
});

// Main tabs
for (const btn of document.querySelectorAll('.tab')) {
  btn.onclick = () => {
    for (const b of document.querySelectorAll('.tab')) b.classList.remove('active');
    for (const p of document.querySelectorAll('.panel')) p.classList.remove('active');
    btn.classList.add('active');
    document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
  };
}

// Wallpaper filter pills
for (const pill of document.querySelectorAll('#wpFilters .f-pill')) {
  pill.onclick = () => {
    wpFilter = pill.dataset.filter;
    for (const p of document.querySelectorAll('#wpFilters .f-pill')) p.classList.toggle('active', p === pill);
    if (latestData) renderWallpapers(latestData);
  };
}

function renderUpdateStatus(upd) {
  if (!upd) return;
  const curVer = upd.currentVersion ? 'v' + upd.currentVersion : '';
  const hdrVer = document.getElementById('hdrVer');
  if (hdrVer) hdrVer.textContent = curVer;
  const updCur = document.getElementById('updCurrentVer');
  if (updCur) updCur.textContent = curVer;
  const hdrBtn = document.getElementById('hdrUpdBtn');
  const stEl = document.getElementById('updStatusText');
  const notesEl = document.getElementById('updNotesBox');
  const instBtn = document.getElementById('btnInstallUpdate');
  const chkBtn = document.getElementById('btnCheckUpdate');
  const lnk = document.getElementById('lnkReleasePage');
  if (lnk && upd.releaseUrl) lnk.href = upd.releaseUrl;
  if (hdrBtn) {
    if (upd.hasUpdate && upd.latestVersion) {
      hdrBtn.style.display = 'inline-flex';
      hdrBtn.textContent = upd.status === 'updating' ? '更新中...' : '⬆ v' + upd.latestVersion;
    } else {
      hdrBtn.style.display = 'none';
    }
  }
  if (chkBtn) chkBtn.disabled = upd.status === 'checking' || upd.status === 'updating';
  if (instBtn) {
    instBtn.style.display = upd.hasUpdate ? 'inline-flex' : 'none';
    instBtn.disabled = upd.status === 'updating';
    instBtn.textContent = upd.status === 'updating'
      ? '正在下载安装...'
      : '⚡ 一键更新至 v' + (upd.latestVersion || '');
  }
  if (stEl) {
    if (upd.status === 'checking') stEl.textContent = '正在连接 GitHub 检查最新 Release...';
    else if (upd.status === 'updating') stEl.textContent = '正在下载更新包并校验 SHA-256，完成后自动热重载...';
    else if (upd.status === 'updated') stEl.textContent = '✅ 已更新至 v' + upd.currentVersion + '，正在热重载生效...';
    else if (upd.status === 'available') {
      const dt = upd.publishedAt ? ' · 发布于 ' + upd.publishedAt.slice(0, 10) : '';
      stEl.textContent = '发现新版本 v' + upd.latestVersion + '（当前 ' + curVer + '）' + dt + '。点击下方按钮即可自动覆盖并重载，个人设置与壁纸完全保留。';
    } else if (upd.status === 'up-to-date') {
      stEl.textContent = '✓ 当前已是最新版本 ' + curVer + '（来自 GitHub Releases）。';
    } else if (upd.status === 'error') {
      stEl.textContent = '检查/更新失败：' + (upd.error || '网络异常');
    }
  }
  if (notesEl) {
    if (upd.hasUpdate && upd.releaseNotes) {
      notesEl.style.display = 'block';
      notesEl.textContent = upd.releaseNotes;
    } else {
      notesEl.style.display = 'none';
    }
  }
}

function renderDashboard(data) {
  const badge = document.getElementById('cdpBadge');
  const cdpBanner = document.getElementById('cdpRepairBanner');
  if (data.cdpState === 'ok') {
    badge.textContent = '已生效 (' + data.attachedCount + ')';
    badge.className = 'badge ok';
    if (cdpBanner) cdpBanner.classList.remove('show');
  } else if (data.cdpState === 'missing') {
    badge.textContent = '未开启调试端口';
    badge.className = 'badge err';
    if (cdpBanner) cdpBanner.classList.add('show');
  } else {
    badge.textContent = '连接中 (' + data.cdpState + ')';
    badge.className = 'badge warn';
    if (cdpBanner) cdpBanner.classList.remove('show');
  }

  const ctx = data.context || {};
  const pct = Math.min(100, Math.round(ctx.contextPct || 0));
  const arc = document.getElementById('ctxArc');
  arc.setAttribute('stroke-dashoffset', (182.2 * (1 - pct / 100)).toFixed(1));
  arc.setAttribute('stroke', pct >= 90 ? '#ef4444' : pct >= 70 ? '#f59e0b' : '#38bdf8');
  document.getElementById('ctxPctText').textContent = pct + '%';
  document.getElementById('ctxModel').textContent = ctx.modelName || '';
  document.getElementById('ctxUsedMax').textContent = fmtTok(ctx.usedContext) + ' / ' + fmtTok(ctx.maxContext || 200000) + (ctx.compacted ? ' · 已压缩' : '');
  document.getElementById('ctxSubStats').textContent =
    (ctx.compacted ? '已执行 /compact 压缩 · ' : '') +
    '缓存命中 ' + (ctx.cacheHitPct != null ? ctx.cacheHitPct + '%' : '—') +
    ' · 速率 ' + (ctx.speedTokPerSec ? ctx.speedTokPerSec + ' tok/s' : '—');
  document.getElementById('ctxCached').textContent = fmtTok(ctx.cachedIn);
  document.getElementById('ctxUncached').textContent = fmtTok(ctx.uncachedIn);
  document.getElementById('ctxThink').textContent = fmtTok(ctx.thinkTokens);
  document.getElementById('ctxReply').textContent = fmtTok(ctx.replyTokens);

  const fmtReset = iso => {
    if (!iso) return '';
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return '';
    const diffMs = ts - Date.now();
    if (diffMs <= 60000) return '即将重置';
    const totalMin = Math.ceil(diffMs / 60000);
    const days = Math.floor(totalMin / 1440);
    const hrs = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;
    const d = new Date(ts);
    const hhmm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const mmdd = String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    if (days > 0) return days + '天' + hrs + 'h 后 (' + mmdd + ' ' + hhmm + ')';
    if (hrs > 0) return hrs + 'h' + (mins > 0 ? mins + 'm' : '') + ' 后 (' + hhmm + ')';
    return mins + 'm 后 (' + hhmm + ')';
  };
  const qBox = document.getElementById('quotaList');
  const quotas = Array.isArray(data.quotas) ? data.quotas : [];
  const validGroups = quotas
    .map(q => {
      const wins = (Array.isArray(q.windows) && q.windows.length ? q.windows : (typeof q.remainingFraction === 'number' ? [{ label: '配额', remainingFraction: q.remainingFraction, resetTime: q.resetTime || '' }] : []))
        .filter(w => typeof w.remainingFraction === 'number');
      return wins.length ? { name: q.name, windows: wins } : null;
    })
    .filter(Boolean);
  if (!validGroups.length) {
    qBox.textContent = '暂未获取到配额池数据';
  } else {
    qBox.innerHTML = '';
    for (const q of validGroups) {
      const box = document.createElement('div');
      box.style.cssText = 'margin-top:7px;padding:8px 10px;border-radius:10px;background:var(--agy-card-alt);border:1px solid var(--agy-border);';
      const title = document.createElement('div');
      title.style.cssText = 'font-size:12px;font-weight:700;color:var(--agy-text);margin-bottom:4px;';
      title.textContent = q.name;
      box.appendChild(title);
      for (const w of q.windows) {
        const qpct = Math.max(0, Math.min(100, Math.round(w.remainingFraction * 100)));
        const rst = fmtReset(w.resetTime) || (qpct >= 100 ? '满额' : '');
        const row = document.createElement('div');
        row.className = 'bar-row';
        row.innerHTML = '<div class="bar-head"><span></span><span style="color:var(--agy-text-muted);font-size:10.5px;"></span></div><div class="bar-track"><div class="bar-fill"></div></div>';
        row.querySelector('.bar-head span:first-child').textContent = (w.label || '配额') + ' · ' + qpct + '%';
        row.querySelector('.bar-head span:last-child').textContent = rst;
        const fill = row.querySelector('.bar-fill');
        fill.style.width = qpct + '%';
        if (qpct <= 20) fill.style.background = '#ef4444';
        else if (qpct <= 50) fill.style.background = '#f59e0b';
        box.appendChild(row);
      }
      qBox.appendChild(box);
    }
  }

  const fmtUsd = v => {
    const n = Number(v) || 0;
    return n >= 0.01 || n === 0 ? '$' + n.toFixed(2) : '$' + n.toFixed(4);
  };
  const u = data.usage;
  if (u) {
    document.getElementById('scannedConvs').textContent = u.scannedConversations + ' 个本地会话';
    document.getElementById('tokToday').textContent = fmtTok(u.totals.today.tokens);
    document.getElementById('tokWeek').textContent = fmtTok(u.totals.week.tokens);
    document.getElementById('tokMonth').textContent = fmtTok(u.totals.month.tokens);
    document.getElementById('tokAll').textContent = fmtTok(u.totals.all.tokens);
    const setTxt = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
    setTxt('usdToday', fmtUsd(u.totals.today.costUsd));
    setTxt('usdWeek', fmtUsd(u.totals.week.costUsd));
    setTxt('usdMonth', fmtUsd(u.totals.month.costUsd));
    setTxt('usdAll', fmtUsd(u.totals.all.costUsd) + ' · 省 ' + fmtUsd(u.totals.all.savedUsd));

    const chart = document.getElementById('dailyChart');
    chart.innerHTML = '';
    const maxDay = Math.max(1, ...u.daily14.map(d => d.tokens));
    for (const d of u.daily14) {
      const col = document.createElement('div');
      col.className = 'd-col';
      col.title = d.date + ': ' + fmtUsd(d.costUsd) + ' / ' + fmtTok(d.tokens) + ' tokens (' + d.requests + ' 次请求)';
      const bar = document.createElement('div');
      bar.className = 'd-bar';
      bar.style.height = Math.max(4, Math.round((d.tokens / maxDay) * 56)) + 'px';
      const lbl = document.createElement('div');
      lbl.className = 'd-lbl';
      lbl.textContent = d.date.slice(8);
      col.append(bar, lbl);
      chart.appendChild(col);
    }

    const mBox = document.getElementById('modelUsageList');
    mBox.innerHTML = '';
    const totalAll = Math.max(1, u.totals.all.tokens);
    for (const m of u.byModel) {
      const mpct = Math.round((m.tokens / totalAll) * 100);
      const row = document.createElement('div');
      row.className = 'bar-row';
      row.innerHTML = '<div class="bar-head"><span></span><span></span></div><div class="bar-track"><div class="bar-fill"></div></div>';
      row.querySelector('.bar-head span:first-child').textContent = m.model;
      row.querySelector('.bar-head span:last-child').textContent = fmtUsd(m.costUsd) + ' · ' + fmtTok(m.tokens) + ' (' + mpct + '%)';
      row.querySelector('.bar-fill').style.width = Math.max(2, mpct) + '%';
      mBox.appendChild(row);
    }
  }

  renderUpdateStatus(data.update);
  renderProxyStatus(data.proxy, data.settings);
  renderConflictsAndModules(data);
}

let lastConflictUiSig = '';
function renderConflictsAndModules(data) {
  const s = data?.settings || {};
  const cf = data?.conflicts;
  const mods = Array.isArray(data?.modules) ? data.modules : [];
  const modFlags = mods.map(m => s[m.settingKey] !== false ? 1 : 0).join('');
  const uiSig = JSON.stringify([modFlags, cf?.summary, cf?.officialStatus, (cf?.conflicts || []).map(c => [c.id, c.active, c.avoided, c.sourceEnabled, c.isOrphanResidue, c.canCleanupResidue]), (cf?.plugins || []).length]);
  if (uiSig === lastConflictUiSig) return;
  lastConflictUiSig = uiSig;

  const offSt = cf?.officialStatus;
  const offBadge = document.getElementById('offVerBadge');
  const offMeta = document.getElementById('offVerMeta');
  if (offSt && offBadge && offMeta) {
    offBadge.textContent = offSt.label || '未知';
    offBadge.className = 'badge ' + (offSt.status === 'dom-changed' ? 'err' : offSt.status === 'updated' ? 'warn' : offSt.status === 'verified' ? 'ok' : '');
    const domTxt = offSt.domHealth?.checked
      ? (offSt.domHealth.ok ? '✓ 核心页面锚点正常' : '⚠ 锚点缺失：' + (offSt.domHealth.missingAnchors || []).join(', '))
      : '待页面连接后自检';
    offMeta.textContent = offSt.detail + '（插件验证基线：v' + (offSt.testedVersion || '44.9.1') + ' · ' + domTxt + '）';
  }

  const appBanner = document.getElementById('appearanceOffBanner');
  if (appBanner) appBanner.classList.toggle('show', s.appearanceEnabled === false);

  const dot = document.getElementById('tabConflictDot');
  const activeCount = cf?.summary?.activeConflicts || 0;
  if (dot) {
    dot.textContent = String(activeCount);
    dot.classList.toggle('show', activeCount > 0);
  }

  const badge = document.getElementById('cfStatusBadge');
  if (badge && cf?.summary) {
    const st = cf.summary.status;
    if (st === 'conflict') { badge.textContent = '⚠ ' + activeCount + ' 项高危冲突'; badge.className = 'badge err'; }
    else if (st === 'warn') { badge.textContent = '⚠ ' + activeCount + ' 项功能重叠'; badge.className = 'badge warn'; }
    else if (st === 'avoided') { badge.textContent = '✓ 已全部安全避让'; badge.className = 'badge ok'; }
    else { badge.textContent = '✓ 无冲突'; badge.className = 'badge ok'; }
  }

  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = String(v); };
  if (cf?.summary) {
    setVal('cfScanned', cf.summary.scannedPlugins ?? 0);
    setVal('cfActive', cf.summary.activeConflicts ?? 0);
    setVal('cfAvoided', cf.summary.avoidedCount ?? 0);
    setVal('cfInactive', cf.summary.inactiveConflicts ?? 0);
    const activeEl = document.getElementById('cfActive');
    if (activeEl) activeEl.style.color = activeCount > 0 ? 'var(--agy-err)' : 'var(--agy-ok)';
    const avoidBtn = document.getElementById('btnAvoidAllConflicts');
    if (avoidBtn) {
      avoidBtn.style.display = activeCount > 0 ? 'inline-flex' : 'none';
      avoidBtn.textContent = '🛡️ 一键避让全部活跃冲突 (' + activeCount + ')';
    }
  }

  const cfList = document.getElementById('cfConflictList');
  if (cfList && cf) {
    const items = Array.isArray(cf.conflicts) ? cf.conflicts : [];
    if (!items.length) {
      cfList.innerHTML = '<div class="cf-box avoided" style="text-align:center;font-size:11.5px;">✅ 已扫描全部已安装插件，当前未发现任何冲突！</div>';
    } else {
      cfList.innerHTML = '';
      for (const c of items) {
        const box = document.createElement('div');
        box.className = 'cf-box' + (c.active ? ' active' : c.avoided ? ' avoided' : '');
        const head = document.createElement('div');
        head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;margin-bottom:4px;';
        const pair = document.createElement('div');
        pair.style.cssText = 'font-size:12px;font-weight:700;color:var(--agy-text);';
        pair.textContent = c.moduleIcon + ' ' + c.moduleShortName + ' ⚡ ' + c.sourceName + (c.sourceEnabled ? '' : ' (已停用)');
        const tag = document.createElement('span');
        tag.className = 'cf-tag ' + (c.active ? (c.isOrphanResidue ? 'warn' : 'err') : c.avoided ? 'ok' : 'muted');
        tag.textContent = c.active ? (c.isOrphanResidue ? '🧹 窗口内存残留' : '🔴 活跃冲突') : c.avoided ? '✓ 已避让' : '对方已停用';
        head.append(pair, tag);
        const reason = document.createElement('div');
        reason.className = 'sub-txt';
        reason.style.cssText = 'line-height:1.45;margin-bottom:5px;';
        reason.textContent = c.reason;
        const foot = document.createElement('div');
        foot.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;';
        const evWrap = document.createElement('div');
        for (const ev of (c.evidence || []).slice(0, 3)) {
          const sp = document.createElement('span');
          sp.className = 'ev-mini';
          sp.textContent = ev;
          evWrap.appendChild(sp);
        }
        foot.appendChild(evWrap);
        const btnWrap = document.createElement('div');
        btnWrap.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;';
        if (c.canCleanupResidue && c.cleanupTarget) {
          const cleanBtn = document.createElement('button');
          cleanBtn.type = 'button';
          cleanBtn.className = 'btn primary';
          cleanBtn.style.cssText = 'padding:4px 9px;font-size:11px;';
          cleanBtn.textContent = '🧹 一键清理残留';
          cleanBtn.onclick = async () => {
            cleanBtn.disabled = true;
            cleanBtn.textContent = '正在清理...';
            const msg = document.getElementById('cfActionMsg');
            try {
              const res = await post('/api/conflicts/cleanup-residue', { target: c.cleanupTarget });
              if (res?.conflicts && latestData) {
                latestData.conflicts = res.conflicts;
                latestData.settings = res.settings || latestData.settings;
                renderConflictsAndModules(latestData);
              }
              const cleaned = (res?.cleanedGlobals?.length || 0) + (res?.cleanedNodes?.length || 0);
              if (msg) msg.textContent = res?.ok
                ? (cleaned > 0 ? ('✓ 已清理 ' + cleaned + ' 处旧插件页面残留，冲突已解除！') : '✓ 当前窗口已无对应残留')
                : (res?.error || '清理失败，请按 Ctrl+R / ⌘R 重载窗口');
              await refresh(false);
            } finally {
              cleanBtn.disabled = false;
            }
          };
          btnWrap.appendChild(cleanBtn);
        }
        if (c.sourceEnabled) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn' + (c.moduleEnabled && !c.canCleanupResidue ? ' primary' : '');
          btn.style.cssText = 'padding:4px 9px;font-size:11px;';
          btn.textContent = c.moduleEnabled ? ('禁用「' + c.moduleShortName + '」') : '恢复启用';
          btn.onclick = async () => {
            const nextVal = !c.moduleEnabled;
            const res = await post('/api/modules/apply', { patch: { [c.settingKey]: nextVal } });
            const msg = document.getElementById('cfActionMsg');
            if (msg) msg.textContent = nextVal ? ('✓ 已重新启用「' + c.moduleShortName + '」模块') : ('✓ 已禁用「' + c.moduleShortName + '」模块，成功避让冲突');
            if (res?.conflicts && latestData) {
              latestData.settings = res.settings;
              latestData.conflicts = res.conflicts;
              renderConflictsAndModules(latestData);
            }
            lastWallpaperSig = '';
            await refresh(false);
          };
          btnWrap.appendChild(btn);
        }
        if (btnWrap.childNodes.length > 0) foot.appendChild(btnWrap);
        box.append(head, reason, foot);
        cfList.appendChild(box);
      }
    }
  }

  const plBox = document.getElementById('cfPluginList');
  if (plBox && cf) {
    const pls = Array.isArray(cf.plugins) ? cf.plugins : [];
    plBox.innerHTML = '';
    if (!pls.length) {
      plBox.innerHTML = '<div class="sub-txt">未发现其他已安装插件。</div>';
    } else {
      for (const p of pls) {
        const row = document.createElement('div');
        row.className = 'hist-item';
        const left = document.createElement('div');
        left.className = 'hist-main';
        const nm = document.createElement('div');
        nm.className = 'hist-name';
        nm.textContent = (p.enabled ? '🟢 ' : '⚪ ') + p.displayName + (p.version ? ' v' + p.version : '');
        const sub = document.createElement('div');
        sub.className = 'hist-dir';
        sub.textContent = (p.enabled ? '已启用' : '已停用') + (p.usesCdp ? ' · CDP 页面注入' : '') + (p.hasSidecar ? ' · 含 Sidecar' : '');
        left.append(nm, sub);
        const st = document.createElement('span');
        st.className = 'cf-tag ' + (p.activeConflictCount > 0 ? 'err' : p.conflictCount > 0 ? 'muted' : 'ok');
        st.textContent = p.activeConflictCount > 0 ? (p.activeConflictCount + ' 冲突') : p.conflictCount > 0 ? (p.conflictCount + ' 重叠') : '✓ 兼容';
        row.append(left, st);
        plBox.appendChild(row);
      }
    }
  }

  const modBox = document.getElementById('modToggleList');
  const cntEl = document.getElementById('modEnabledCount');
  if (modBox && mods.length) {
    const enabledCount = mods.filter(m => s[m.settingKey] !== false).length;
    if (cntEl) cntEl.textContent = enabledCount + ' / ' + mods.length + ' 已启用';
    const byMod = cf?.byModule || {};
    modBox.innerHTML = '';
    for (const m of mods) {
      const on = s[m.settingKey] !== false;
      const hits = byMod[m.id] || [];
      const activeHit = hits.find(h => h.sourceEnabled && on);
      const avoidedHit = hits.find(h => h.sourceEnabled && !on);
      const row = document.createElement('label');
      row.className = 'mod-item' + (activeHit ? ' conflict' : '');
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = on;
      chk.style.marginTop = '2px';
      chk.onchange = async () => {
        const res = await post('/api/modules/apply', { patch: { [m.settingKey]: chk.checked } });
        if (res?.conflicts && latestData) {
          latestData.settings = res.settings;
          latestData.conflicts = res.conflicts;
          renderConflictsAndModules(latestData);
        }
        lastWallpaperSig = '';
        await refresh(false);
      };
      const main = document.createElement('div');
      main.className = 'mod-item-main';
      const top = document.createElement('div');
      top.className = 'mod-item-top';
      top.innerHTML = '<span>' + m.icon + '</span><span></span><span class="mod-cat"></span>';
      top.children[1].textContent = m.name;
      top.children[2].textContent = m.category;
      const desc = document.createElement('div');
      desc.className = 'toggle-sub';
      desc.textContent = m.desc;
      main.append(top, desc);
      if (activeHit) {
        const tg = document.createElement('div');
        tg.style.marginTop = '3px';
        tg.innerHTML = '<span class="cf-tag err"></span>';
        tg.firstChild.textContent = '⚠ 与「' + activeHit.sourceName + '」冲突';
        main.appendChild(tg);
      } else if (avoidedHit) {
        const tg = document.createElement('div');
        tg.style.marginTop = '3px';
        tg.innerHTML = '<span class="cf-tag ok"></span>';
        tg.firstChild.textContent = '✓ 已关闭以避让「' + avoidedHit.sourceName + '」';
        main.appendChild(tg);
      }
      row.append(chk, main);
      modBox.appendChild(row);
    }
  }
}

function renderProxyStatus(px, s = {}) {
  const badge = document.getElementById('noTunBadge');
  const meta = document.getElementById('noTunMetaBox');
  const chkEn = document.getElementById('chkNoTunEnabled');
  const chkSc = document.getElementById('chkNoTunShortcuts');
  const chkSm = document.getElementById('chkNoTunStartMenu');
  const chkEnv = document.getElementById('chkNoTunUserEnv');
  const inp = document.getElementById('inpNoTunUrl');
  const chips = document.getElementById('proxyPortChips');
  const restartBtn = document.getElementById('btnProxyRestart');
  if (!px || !badge) return;

  if (px.running?.injected) {
    badge.textContent = '✓ 免 TUN 运行中';
    badge.className = 'badge ok';
  } else if (px.enabled) {
    badge.textContent = '已配置 · 待重启生效';
    badge.className = 'badge warn';
  } else {
    badge.textContent = '未启用';
    badge.className = 'badge';
  }

  if (chkEn) chkEn.checked = Boolean(px.enabled);
  if (chkSc) chkSc.checked = px.syncShortcuts !== false;
  if (chkSm) chkSm.checked = Boolean(px.startMenuShortcutEnabled ?? s?.noTunStartMenuShortcut);
  if (chkEnv) chkEnv.checked = Boolean(px.syncUserEnv);
  if (inp && document.activeElement !== inp) {
    inp.value = px.configuredProxyUrl || (px.source === 'manual' ? (px.effectiveProxy?.url || '') : '');
  }
  for (const b of document.querySelectorAll('#segNoTunSource button')) {
    b.classList.toggle('active', b.dataset.src === (px.source || 'auto'));
  }

  const isMac = px.platform === 'darwin';
  const isLinux = px.platform === 'linux';
  const supportsDesk = px.platform === 'win32' || isMac || isLinux;
  const deskName = px.desktopShortcutName || (isMac ? 'Antigravity (免 TUN).app' : isLinux ? 'Antigravity (免 TUN).desktop' : 'Antigravity (免 TUN).lnk');

  const scTitle = document.getElementById('noTunShortcutTitle');
  const scSub = document.getElementById('noTunShortcutSub');
  const smRow = document.getElementById('noTunStartMenuRow');
  const smTitle = document.getElementById('noTunStartMenuTitle');
  const smSub = document.getElementById('noTunStartMenuSub');
  const envTitle = document.getElementById('noTunUserEnvTitle');
  const envSub = document.getElementById('noTunUserEnvSub');
  const wpPathInp = document.getElementById('wpPathInput');
  const btnCdpOnly = document.getElementById('btnRepairCdpOnly');
  const btnRestore = document.getElementById('btnProxyRestore');
  const btnRestoreFull = document.getElementById('btnProxyRestoreFull');
  const cliDesc = document.getElementById('cliProxyDesc');
  if (smRow) smRow.style.display = supportsDesk ? 'flex' : 'none';
  if (isMac) {
    if (scTitle) scTitle.textContent = '模式一：桌面「Antigravity (免 TUN).app」无终端启动器（推荐）';
    if (scSub) scSub.textContent = '自动读取 macOS 系统代理 (scutil)，仅对 Antigravity 生效、零终端弹窗，关闭即删除';
    if (smTitle) smTitle.textContent = '同时添加到「应用程序 (~/Applications)」';
    if (smSub) smSub.textContent = '在 ~/Applications 同步生成「Antigravity (免 TUN).app」，支持 Spotlight 聚焦搜索与启动台直达';
    if (envTitle) envTitle.textContent = '模式二：同步到 macOS 会话环境变量 (launchctl)';
    if (envSub) envSub.textContent = '通过 launchctl setenv 写入大小写代理变量，让程序坞 (Dock) 与新开终端也直接免 TUN';
    if (wpPathInp) wpPathInp.placeholder = '或粘贴本地图片路径，如 ~/Pictures/bg.jpg';
    if (btnCdpOnly) btnCdpOnly.textContent = '查看终端调试启动命令';
    if (btnRestore) btnRestore.textContent = '↩ 关闭免 TUN 并还原环境变量';
    if (btnRestoreFull) btnRestoreFull.style.display = 'none';
    if (cliDesc) cliDesc.innerHTML = '开启上方「模式二 (launchctl)」可同步到图形会话；在当前 Terminal / iTerm2 中可直接复制下方单次命令，或调用零污染包装脚本 <code>agy-proxy.sh</code>：';
  } else if (isLinux) {
    if (scTitle) scTitle.textContent = '模式一：桌面「Antigravity (免 TUN).desktop」启动器（推荐）';
    if (scSub) scSub.textContent = '自动探测 GNOME / KDE 系统代理与常见本地端口，仅对 Antigravity 生效、关闭即删除';
    if (smTitle) smTitle.textContent = '同时添加到「应用菜单 (~/.local/share/applications)」';
    if (smSub) smSub.textContent = '同步写入标准 Freedesktop .desktop 入口，支持 GNOME / KDE / rofi 直接搜索启动';
    if (envTitle) envTitle.textContent = '模式二：同步到 Linux 用户会话环境变量 (environment.d)';
    if (envSub) envSub.textContent = '写入 ~/.config/environment.d/90-agy-beautify-proxy.conf 并同步 systemd 用户会话';
    if (wpPathInp) wpPathInp.placeholder = '或粘贴本地图片路径，如 ~/Pictures/bg.jpg';
    if (btnCdpOnly) btnCdpOnly.textContent = '仅修复应用菜单 (.desktop)';
    if (btnRestore) btnRestore.textContent = '↩ 关闭免 TUN（保留汉化/仪表）';
    if (btnRestoreFull) btnRestoreFull.style.display = 'inline-flex';
    if (cliDesc) cliDesc.innerHTML = '开启上方「模式二 (environment.d)」将在下次会话对图形应用生效；在当前终端中可直接复制下方单次命令，或调用零污染包装脚本 <code>agy-proxy.sh</code>：';
  }

  if (meta) {
    const lines = [];
    const sysTxt = px.osProxy?.enabled
      ? '已开启 (' + (px.osProxy.url || px.osProxy.rawServer) + ')'
      : (px.effectiveProxy?.alive ? '未开系统代理，探测到 ' + px.effectiveProxy.url : '未开启（请先打开梯子普通系统代理）');
    lines.push('系统代理：' + sysTxt);
    lines.push('当前进程：' + (px.running?.injected ? '✓ 已注入代理 (' + px.running.proxyUrl + ')，可关闭 TUN' : '尚未注入（启用后点击「重启进入免 TUN 模式」生效）'));
    if (px.tun?.active) {
      const names = (px.tun.adapters || []).map(a => a.name).join(', ');
      lines.push('TUN 状态：检测到 TUN 网卡 (' + names + ')' + (px.running?.injected ? ' — 现在可以放心关掉 TUN 了！' : ''));
    } else {
      lines.push('TUN 状态：✓ 未开启 TUN 虚拟网卡');
    }
    if (px.desktopShortcut) lines.push('桌面入口：✓ 已生成「' + deskName + '」（以后直接双击启动即可免 TUN）');
    else if (supportsDesk) lines.push('桌面入口：尚未生成（点击下方「🖥 生成桌面图标」或启用免 TUN 即可自动创建）');
    if (supportsDesk) {
      const smLbl = isMac ? '应用程序' : isLinux ? '应用菜单' : '开始菜单';
      if (px.startMenuShortcut) lines.push(smLbl + '：✓ 已同步生成「' + deskName + '」');
      else lines.push(smLbl + '：未创建（勾选下方选项即可同步发一份）');
    }
    if (px.userEnv?.synced) lines.push((isMac ? 'macOS 会话环境变量' : isLinux ? 'Linux 用户会话环境变量' : '用户环境变量') + '：已同步 (' + px.userEnv.httpsProxy + ')');
    meta.textContent = lines.join('\\n');
    meta.style.whiteSpace = 'pre-line';
  }
  const deskBtn = document.getElementById('btnProxyDesktop');
  if (deskBtn) {
    deskBtn.style.display = supportsDesk ? 'inline-flex' : 'none';
    deskBtn.textContent = px.desktopShortcut ? '↻ 修复桌面图标' : '🖥 生成桌面图标';
  }

  if (chips) {
    const presets = [];
    for (const item of (px.listening || []).slice(0, 3)) {
      presets.push({ url: item.url, label: '● ' + item.port + ' (' + item.label.split(' ')[0] + ')' });
    }
    const fallbacks = isMac
      ? [{ port: 7897, tag: 'Clash Verge' }, { port: 7890, tag: 'ClashX' }, { port: 6152, tag: 'Surge' }, { port: 10808, tag: 'V2Box' }]
      : [{ port: 7897, tag: 'Clash Verge' }, { port: 7890, tag: 'Clash' }, { port: 10808, tag: 'v2rayN' }];
    for (const fb of fallbacks) {
      const u = 'http://127.0.0.1:' + fb.port;
      if (!presets.some(x => x.url === u)) presets.push({ url: u, label: fb.port + ' ' + fb.tag });
    }
    chips.innerHTML = '';
    for (const item of presets.slice(0, 4)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'f-pill' + ((px.configuredProxyUrl || px.effectiveProxy?.url) === item.url ? ' active' : '');
      btn.textContent = item.label;
      btn.onclick = async () => {
        if (inp) inp.value = item.url;
        const msg = document.getElementById('noTunMsg');
        if (msg) msg.textContent = '正在应用代理 ' + item.url + '...';
        const res = await post('/api/proxy/apply', { noTunSource: 'manual', noTunProxyUrl: item.url, noTunEnabled: true });
        if (msg) msg.textContent = res.ok ? '✓ 已切换至 ' + item.url + '，重启 Antigravity 生效' : ('失败：' + (res.error || '未知错误'));
        if (res.status && latestData) { latestData.proxy = res.status; renderProxyStatus(res.status, res.settings); }
      };
      chips.appendChild(btn);
    }
  }

  if (restartBtn) {
    restartBtn.textContent = px.running?.injected ? '↻ 重新加载免 TUN 代理' : '⚡ 重启进入免 TUN 模式';
  }

  const cliBadge = document.getElementById('cliProxyBadge');
  const cliCmdEl = document.getElementById('cliProxyCmd');
  const cliCopyWrapBtn = document.getElementById('btnCopyCliWrapper');
  if (px.cliProxy && cliCmdEl) {
    const cmdText = px.platform === 'win32' ? px.cliProxy.powershellCmd : px.cliProxy.posixCmd;
    cliCmdEl.textContent = cmdText;
    if (cliBadge) {
      if (px.cliProxy.autoEnabledByUserEnv) {
        cliBadge.textContent = '✓ 新开终端已自动生效';
        cliBadge.className = 'badge ok';
      } else {
        cliBadge.textContent = '支持单次 / 环境变量';
        cliBadge.className = 'badge';
      }
    }
    if (cliCopyWrapBtn) {
      cliCopyWrapBtn.style.display = px.cliProxy.wrapperPath ? 'inline-flex' : 'none';
    }
  }
}

function renderWallpapers(data) {
  const s = data.settings || {};
  const grid = document.getElementById('wpGrid');
  grid.innerHTML = '';
  const items = (data.wallpapers || []).filter(wp => {
    if (wpFilter === 'all') return true;
    if (wpFilter === 'custom') return !wp.builtin;
    return wp.tone === wpFilter || wp.tone === 'both';
  });
  if (!items.length) {
    grid.innerHTML = '<div class="sub-txt" style="grid-column:1/-1;padding:12px 0;text-align:center;">该分类下暂无壁纸，拖放或点击上方按钮即可添加</div>';
    return;
  }
  const toneLabel = { light: '☀ 浅色', dark: '🌙 深色', both: '✨ 通用', custom: '🖼 自定义' };
  for (const wp of items) {
    const card = document.createElement('div');
    card.className = 'wp-card' + (wp.id === s.wallpaperId ? ' active' : '');
    const thumb = document.createElement('div');
    thumb.className = 'wp-thumb';
    if (wp.id === 'none') {
      thumb.textContent = '默认无壁纸';
    } else {
      thumb.style.backgroundImage = 'url("/wallpaper?id=' + encodeURIComponent(wp.id) + '")';
    }
    const tag = document.createElement('span');
    tag.className = 'wp-tone';
    tag.textContent = toneLabel[wp.tone] || '✨ 通用';
    thumb.appendChild(tag);

    const nm = document.createElement('div');
    nm.className = 'wp-name';
    const sp = document.createElement('span');
    sp.textContent = wp.name;
    sp.title = wp.name;
    nm.appendChild(sp);
    if (!wp.builtin) {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'wp-del';
      del.textContent = '✕';
      del.title = '删除自定义壁纸';
      del.onclick = async ev => {
        ev.stopPropagation();
        await post('/api/wallpaper/delete', { id: wp.id });
        lastWallpaperSig = '';
        await refresh(false);
      };
      nm.appendChild(del);
    }
    card.append(thumb, nm);
    card.onclick = async () => {
      await post('/api/settings', { wallpaperId: wp.id });
      lastWallpaperSig = '';
      await refresh(false);
    };
    grid.appendChild(card);
  }
}

function renderSettingsAndWallpapers(data) {
  latestData = data;
  const s = data.settings || {};
  syncPanelTheme(s.themeMode || 'auto');

  for (const el of document.querySelectorAll('input[type="checkbox"][data-setting]')) {
    el.checked = s[el.dataset.setting] !== false;
  }

  for (const b of document.querySelectorAll('#segTheme button')) {
    b.classList.toggle('active', b.dataset.theme === (s.themeMode || 'auto'));
  }
  for (const b of document.querySelectorAll('#segGlass button')) {
    b.classList.toggle('active', b.dataset.glass === (s.glassStyle || 'liquid'));
  }
  for (const b of document.querySelectorAll('#segPos button')) {
    b.classList.toggle('active', b.dataset.pos === (s.wallpaperPosition || 'top'));
  }
  for (const b of document.querySelectorAll('#segCapsule button')) {
    b.classList.toggle('active', b.dataset.cap === (s.compactCapsule || 'auto'));
  }

  // Presets
  const pGrid = document.getElementById('presetGrid');
  pGrid.innerHTML = '';
  for (const p of data.presets || []) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'preset-card' + (s.activePreset === p.id ? ' active' : '');
    btn.innerHTML = '<div class="preset-top"><span>' + p.icon + '</span><span>' + p.name + '</span></div><div class="preset-desc">' + p.desc + '</div>';
    btn.onclick = async () => {
      await post('/api/preset', { presetId: p.id });
      lastWallpaperSig = '';
      await refresh(false);
    };
    pGrid.appendChild(btn);
  }

  // Sliders
  const setRng = (id, valId, v, suffix) => {
    const el = document.getElementById(id);
    if (el) el.value = v;
    const lb = document.getElementById(valId);
    if (lb) lb.textContent = v + suffix;
  };
  setRng('rngScrim', 'valScrim', Math.round((s.wallpaperScrim ?? 0.42) * 100), '%');
  setRng('rngGlass', 'valGlass', Math.round((s.glassStrength ?? 0.78) * 100), '%');
  setRng('rngBlur', 'valBlur', Math.round(s.wallpaperBlur ?? 0), ' px');
  setRng('rngBright', 'valBright', Math.round((s.wallpaperBrightness ?? 1.0) * 100), '%');
  setRng('rngSat', 'valSat', Math.round((s.wallpaperSaturation ?? 1.08) * 100), '%');
  setRng('rngAutoCompact', 'valAutoCompact', Math.round(s.autoCompactThreshold ?? 80), '%');

  renderWallpapers(data);

  // Reveal history
  const hBox = document.getElementById('revealHistory');
  const hist = Array.isArray(s.recentReveals) ? s.recentReveals : [];
  if (!hist.length) {
    hBox.textContent = '暂无记录，右键任意文件并选择「打开所在文件夹」后会显示在这里。';
  } else {
    hBox.innerHTML = '';
    for (const item of hist) {
      const row = document.createElement('div');
      row.className = 'hist-item';
      const left = document.createElement('div');
      left.className = 'hist-main';
      const n = document.createElement('div');
      n.className = 'hist-name';
      n.textContent = item.name || item.path;
      n.title = item.path;
      const d = document.createElement('div');
      d.className = 'hist-dir';
      d.textContent = item.folder || item.path;
      left.append(n, d);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn';
      btn.textContent = '打开';
      btn.onclick = async () => {
        const res = await post('/api/reveal', { raw: item.path });
        document.getElementById('quickRevealMsg').textContent = res.message || '';
      };
      row.append(left, btn);
      hBox.appendChild(row);
    }
  }
}

let lastWallpaperSig = '';
async function refresh(includeUsage = false) {
  try {
    const convId = window.sidecar?.conversationId || new URLSearchParams(location.search).get('conversationId') || '';
    const data = await post('/api/state', { conversationId: convId, includeUsage });
    renderDashboard(data);
    const sig = JSON.stringify([data.settings, (data.wallpapers || []).map(w => w.id)]);
    if (sig !== lastWallpaperSig) {
      lastWallpaperSig = sig;
      renderSettingsAndWallpapers(data);
    }
  } catch {}
}

// Segmented controls
for (const b of document.querySelectorAll('#segTheme button')) {
  b.onclick = async () => {
    await post('/api/settings', { themeMode: b.dataset.theme });
    lastWallpaperSig = '';
    await refresh(false);
  };
}
for (const b of document.querySelectorAll('#segGlass button')) {
  b.onclick = async () => {
    await post('/api/settings', { glassStyle: b.dataset.glass, wallpaperGlass: b.dataset.glass !== 'solid' });
    lastWallpaperSig = '';
    await refresh(false);
  };
}
for (const b of document.querySelectorAll('#segPos button')) {
  b.onclick = async () => {
    await post('/api/settings', { wallpaperPosition: b.dataset.pos });
    lastWallpaperSig = '';
    await refresh(false);
  };
}
for (const b of document.querySelectorAll('#segCapsule button')) {
  b.onclick = async () => {
    await post('/api/settings', { compactCapsule: b.dataset.cap });
    lastWallpaperSig = '';
    await refresh(false);
  };
}

for (const el of document.querySelectorAll('input[type="checkbox"][data-setting]')) {
  el.onchange = async () => {
    await post('/api/settings', { [el.dataset.setting]: el.checked });
    lastWallpaperSig = '';
    await refresh(false);
  };
}

const bindRange = (id, key, scale, labelId, suffix) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.oninput = () => { document.getElementById(labelId).textContent = el.value + suffix; };
  el.onchange = async () => {
    await post('/api/settings', { [key]: Number(el.value) / scale });
    lastWallpaperSig = '';
    await refresh(false);
  };
};
bindRange('rngScrim', 'wallpaperScrim', 100, 'valScrim', '%');
bindRange('rngGlass', 'glassStrength', 100, 'valGlass', '%');
bindRange('rngBlur', 'wallpaperBlur', 1, 'valBlur', ' px');
bindRange('rngBright', 'wallpaperBrightness', 100, 'valBright', '%');
bindRange('rngSat', 'wallpaperSaturation', 100, 'valSat', '%');
bindRange('rngAutoCompact', 'autoCompactThreshold', 1, 'valAutoCompact', '%');

// File upload, drag-drop, Ctrl+V paste, and local path import
async function uploadFileObj(file) {
  if (!file) return;
  const msg = document.getElementById('wpUploadMsg');
  msg.textContent = '正在导入壁纸...';
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const name = file.name && file.name.includes('.') ? file.name : ('pasted_' + Date.now() + '.png');
      const res = await post('/api/wallpaper/upload', { filename: name, dataUri: reader.result });
      if (res.error) throw new Error(res.error);
      msg.textContent = '已添加并应用壁纸：' + name;
      lastWallpaperSig = '';
      await refresh(false);
    } catch (err) {
      msg.textContent = '导入失败：' + err.message;
    }
  };
  reader.readAsDataURL(file);
}

document.getElementById('wpUploadInput').onchange = ev => {
  const file = ev.target.files?.[0];
  if (file) void uploadFileObj(file);
  ev.target.value = '';
};

const dropzone = document.getElementById('wpDropzone');
dropzone.onclick = () => document.getElementById('wpUploadInput').click();
dropzone.ondragover = ev => { ev.preventDefault(); dropzone.classList.add('dragover'); };
dropzone.ondragleave = () => dropzone.classList.remove('dragover');
dropzone.ondrop = ev => {
  ev.preventDefault();
  dropzone.classList.remove('dragover');
  const file = ev.dataTransfer?.files?.[0];
  if (file) void uploadFileObj(file);
};

window.addEventListener('paste', ev => {
  const items = ev.clipboardData?.items || [];
  for (const item of items) {
    if (item.type && item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) {
        void uploadFileObj(file);
        break;
      }
    }
  }
});

document.getElementById('btnImportPath').onclick = async () => {
  const p = document.getElementById('wpPathInput').value.trim();
  if (!p) return;
  const msg = document.getElementById('wpUploadMsg');
  msg.textContent = '正在导入本地图片...';
  const res = await post('/api/wallpaper/import-path', { path: p });
  if (res.error) {
    msg.textContent = '导入失败：' + res.error;
  } else {
    msg.textContent = '已导入并应用本地壁纸';
    document.getElementById('wpPathInput').value = '';
    lastWallpaperSig = '';
    await refresh(false);
  }
};

document.getElementById('btnCompactNow')?.addEventListener('click', async () => {
  await post('/api/compact', {});
});

// No-TUN Proxy Bridge controls
async function applyProxyPatch(patch, doneText) {
  const msg = document.getElementById('noTunMsg');
  if (msg) msg.textContent = '正在应用免 TUN 代理配置...';
  const res = await post('/api/proxy/apply', patch);
  if (res?.status) {
    if (latestData) latestData.proxy = res.status;
    renderProxyStatus(res.status, res.settings);
  }
  if (msg) {
    msg.textContent = res?.ok ? (doneText || '✓ 免 TUN 代理配置已更新') : ('配置失败：' + (res?.error || '未知错误'));
  }
}

document.getElementById('chkNoTunEnabled')?.addEventListener('change', ev => {
  const on = ev.target.checked;
  void applyProxyPatch(
    { noTunEnabled: on },
    on ? '✓ 免 TUN 代理已开启，并在桌面生成了「Antigravity (免 TUN)」快捷方式！关闭 TUN 后双击该图标或点击「重启进入免 TUN 模式」即可使用' : '✓ 已关闭免 TUN 模式并删除桌面快捷方式、还原原有系统配置',
  );
});

document.getElementById('btnProxyDesktop')?.addEventListener('click', async () => {
  const msg = document.getElementById('noTunMsg');
  const btn = document.getElementById('btnProxyDesktop');
  const wantSm = Boolean(document.getElementById('chkNoTunStartMenu')?.checked);
  const plat = latestData?.proxy?.platform;
  const smLbl = plat === 'darwin' ? '~/Applications' : plat === 'linux' ? '应用菜单' : '开始菜单';
  if (btn) btn.disabled = true;
  if (msg) msg.textContent = wantSm ? '正在桌面与' + smLbl + '生成「Antigravity (免 TUN)」入口...' : '正在桌面生成「Antigravity (免 TUN)」入口...';
  try {
    const res = await post('/api/proxy/desktop-shortcut', { noTunStartMenuShortcut: wantSm });
    if (res?.status) {
      if (latestData) latestData.proxy = res.status;
      renderProxyStatus(res.status, res.settings);
    }
    if (msg) {
      const isMac = res?.status?.platform === 'darwin';
      const isLinux = res?.status?.platform === 'linux';
      const smTxt = res?.startMenuShortcut
        ? (isMac ? '（并已同步添加到 ~/Applications）' : isLinux ? '（并已同步添加到 Linux 应用菜单）' : '（并已同步发送到开始菜单）')
        : '';
      msg.textContent = res?.ok
        ? '✓ 已在桌面生成「' + (res?.status?.desktopShortcutName || 'Antigravity (免 TUN).lnk') + '」' + smTxt + '！以后只需保留梯子普通系统代理（关闭 TUN），双击该图标启动即可'
        : ('生成失败：' + (res?.error || '未知错误'));
    }
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById('chkNoTunShortcuts')?.addEventListener('change', ev => {
  void applyProxyPatch({ noTunSyncShortcuts: ev.target.checked }, ev.target.checked ? '✓ 已启用专属免 TUN 启动器与快捷方式接管' : '✓ 已还原原快捷方式');
});

document.getElementById('chkNoTunStartMenu')?.addEventListener('change', ev => {
  const on = ev.target.checked;
  const isMac = latestData?.proxy?.platform === 'darwin';
  const isLinux = latestData?.proxy?.platform === 'linux';
  void applyProxyPatch(
    { noTunStartMenuShortcut: on },
    on
      ? (isMac
        ? '✓ 已同步在 ~/Applications 创建「Antigravity (免 TUN).app」'
        : isLinux
          ? '✓ 已同步在应用菜单 (~/.local/share/applications) 创建「Antigravity (免 TUN).desktop」'
          : '✓ 已同步在「开始菜单」创建「Antigravity (免 TUN).lnk」')
      : (isMac
        ? '✓ 已从 ~/Applications 移除免 TUN 副本'
        : isLinux
          ? '✓ 已从 Linux 应用菜单移除免 TUN 入口'
          : '✓ 已从「开始菜单」移除「Antigravity (免 TUN).lnk」'),
  );
});

document.getElementById('chkNoTunUserEnv')?.addEventListener('change', ev => {
  const on = ev.target.checked;
  const plat = latestData?.proxy?.platform;
  const onText = plat === 'darwin'
    ? '✓ 已通过 launchctl 同步写入 macOS 会话代理环境变量'
    : plat === 'linux'
      ? '✓ 已同步写入 Linux environment.d 与 systemd 用户会话代理环境变量'
      : '✓ 已同步写入 Windows 用户级代理环境变量（支持任务栏与 CLI）';
  void applyProxyPatch(
    { noTunSyncUserEnv: on, ...(on ? { noTunEnabled: true } : {}) },
    on ? onText : '✓ 已清除并还原用户级环境变量',
  );
});

for (const b of document.querySelectorAll('#segNoTunSource button')) {
  b.onclick = () => {
    void applyProxyPatch({ noTunSource: b.dataset.src }, b.dataset.src === 'auto' ? '✓ 已设为自动跟随系统代理' : '✓ 已设为手动指定代理地址');
  };
}

document.getElementById('btnProxyApply')?.addEventListener('click', () => {
  const url = document.getElementById('inpNoTunUrl')?.value?.trim() || '';
  void applyProxyPatch(
    {
      noTunEnabled: true,
      noTunSource: url ? 'manual' : 'auto',
      noTunProxyUrl: url,
    },
    '✓ 已保存并应用免 TUN 代理配置，重启 Antigravity 生效',
  );
});

document.getElementById('btnProxyTest')?.addEventListener('click', async () => {
  const msg = document.getElementById('noTunMsg');
  const btn = document.getElementById('btnProxyTest');
  const url = document.getElementById('inpNoTunUrl')?.value?.trim() || '';
  if (btn) btn.disabled = true;
  if (msg) msg.textContent = '正在通过本地 HTTP 代理直连测试 Antigravity 接口...';
  try {
    const res = await post('/api/proxy/test', { proxyUrl: url });
    if (msg) {
      msg.textContent = res?.ok
        ? ('✓ 直通测试成功！通过 ' + res.proxyUrl + ' 往返延迟 ' + (res.rttMs || res.latencyMs) + 'ms（含首次 TLS 握手 ' + res.latencyMs + 'ms，' + (res.note || '可安全关闭 TUN 模式') + '）')
        : ('✗ 测试失败：' + (res?.error || '连接异常'));
    }
  } finally {
    if (btn) btn.disabled = false;
  }
});

let proxyRestartArmedAt = 0;
document.getElementById('btnProxyRestart')?.addEventListener('click', async () => {
  const msg = document.getElementById('noTunMsg');
  const btn = document.getElementById('btnProxyRestart');
  const now = Date.now();
  if (now - proxyRestartArmedAt > 8000) {
    proxyRestartArmedAt = now;
    if (btn) btn.textContent = '确认立即重启 Antigravity？(再次点击)';
    if (msg) msg.textContent = '提示：将关闭当前 Antigravity 并以免 TUN 代理模式重新启动，请先确认无正在运行的任务。8 秒内再次点击确认。';
    setTimeout(() => {
      if (Date.now() - proxyRestartArmedAt >= 7900 && latestData?.proxy) {
        renderProxyStatus(latestData.proxy, latestData.settings);
      }
    }, 8100);
    return;
  }
  proxyRestartArmedAt = 0;
  if (btn) { btn.disabled = true; btn.textContent = '正在重启...'; }
  const res = await post('/api/proxy/restart', {});
  if (msg) msg.textContent = res?.ok ? res.message : ('重启失败：' + (res?.error || '未知错误'));
});

document.getElementById('btnProxyRestore')?.addEventListener('click', async () => {
  const msg = document.getElementById('noTunMsg');
  if (msg) msg.textContent = '正在关闭免 TUN（保留插件调试端口，确保汉化与仪表继续生效）...';
  const res = await post('/api/proxy/restore', { keepDebugPort: true });
  if (res?.status) {
    if (latestData) latestData.proxy = res.status;
    renderProxyStatus(res.status, res.settings);
  }
  if (msg) msg.textContent = res?.ok ? '✓ 已关闭免 TUN 代理并移除桌面免 TUN 图标，同时已保留调试端口参数（汉化/仪表/监控台将继续正常生效）' : ('还原失败：' + (res?.error || '未知错误'));
});

document.getElementById('btnProxyRestoreFull')?.addEventListener('click', async () => {
  const msg = document.getElementById('noTunMsg');
  if (msg) msg.textContent = '正在彻底还原官方快捷方式原始参数与环境变量...';
  const res = await post('/api/proxy/restore', { keepDebugPort: false });
  if (res?.status) {
    if (latestData) latestData.proxy = res.status;
    renderProxyStatus(res.status, res.settings);
  }
  if (msg) msg.textContent = res?.ok ? '✓ 已彻底还原为官方原始快捷方式与环境变量（注意：若原快捷方式未带调试参数，下次启动需点顶部「修复调试端口」以启用汉化/仪表）' : ('还原失败：' + (res?.error || '未知错误'));
});

document.getElementById('btnCopyCliCmd')?.addEventListener('click', async () => {
  const txt = document.getElementById('cliProxyCmd')?.textContent || '';
  const msg = document.getElementById('noTunMsg');
  if (!txt) return;
  try {
    await navigator.clipboard.writeText(txt);
    if (msg) msg.textContent = '✓ 已复制 CLI 代理命令，直接粘贴到终端即可让 agy CLI 走代理';
  } catch {
    if (msg) msg.textContent = '请手动选中上方命令行框并按 Ctrl+C / ⌘C 复制';
  }
});

document.getElementById('btnCopyCliWrapper')?.addEventListener('click', async () => {
  const wp = latestData?.proxy?.cliProxy?.wrapperPath || '';
  const msg = document.getElementById('noTunMsg');
  if (!wp) return;
  try {
    await navigator.clipboard.writeText('"' + wp + '" agy');
    if (msg) msg.textContent = '✓ 已复制独立 CLI 包装脚本调用命令（零污染全局环境变量）';
  } catch {
    if (msg) msg.textContent = '脚本路径：' + wp;
  }
});

document.getElementById('btnRepairCdpRestart')?.addEventListener('click', async () => {
  const msg = document.getElementById('cdpRepairMsg');
  const btn = document.getElementById('btnRepairCdpRestart');
  const plat = latestData?.proxy?.platform;
  if (btn) btn.disabled = true;
  if (msg) {
    msg.textContent = plat === 'darwin'
      ? '正在以调试端口模式重启 Antigravity...'
      : plat === 'linux'
        ? '正在为应用菜单 (.desktop) 补齐调试端口并准备重启...'
        : '正在为官方快捷方式补齐调试端口并准备重启...';
  }
  const res = await post('/api/cdp/repair', { restart: true });
  if (msg) msg.textContent = res?.ok ? res.message : ('修复失败：' + (res?.error || '未知错误'));
  if (!res?.ok && btn) btn.disabled = false;
});

document.getElementById('btnRepairCdpOnly')?.addEventListener('click', async () => {
  const msg = document.getElementById('cdpRepairMsg');
  const res = await post('/api/cdp/repair', { restart: false });
  if (res?.command) {
    try { await navigator.clipboard.writeText(res.command); } catch {}
  }
  if (msg) msg.textContent = res?.ok ? res.message : ('修复失败：' + (res?.error || '未知错误'));
});

document.getElementById('btnSafeMode')?.addEventListener('click', async () => {
  const msg = document.getElementById('offActionMsg');
  const res = await post('/api/plugin/safe-mode', {});
  if (res?.conflicts && latestData) {
    latestData.settings = res.settings;
    latestData.conflicts = res.conflicts;
    lastConflictUiSig = '';
    renderConflictsAndModules(latestData);
  }
  if (msg) msg.textContent = '🛡️ 已开启安全模式（12 项模块已全部静音），Antigravity 已恢复原生外观，可随时重新勾选启用';
  lastWallpaperSig = '';
  await refresh(false);
});

let uninstallArmedAt = 0;
document.getElementById('btnUninstallPlugin')?.addEventListener('click', async () => {
  const btn = document.getElementById('btnUninstallPlugin');
  const msg = document.getElementById('offActionMsg');
  const now = Date.now();
  if (now - uninstallArmedAt > 8000) {
    uninstallArmedAt = now;
    if (btn) btn.textContent = '⚠ 再次点击确认彻底卸载';
    if (msg) msg.textContent = '将自动还原快捷方式与环境变量，并删除 agy-beautify 插件目录。8 秒内再次点击确认卸载。';
    setTimeout(() => {
      if (Date.now() - uninstallArmedAt >= 7900 && btn) btn.textContent = '🗑️ 一键彻底卸载本插件';
    }, 8100);
    return;
  }
  uninstallArmedAt = 0;
  const wipe = Boolean(document.getElementById('chkUninstallWipeData')?.checked);
  if (btn) { btn.disabled = true; btn.textContent = '正在安全卸载...'; }
  const res = await post('/api/plugin/uninstall', { removeUserData: wipe });
  if (msg) msg.textContent = res?.ok ? res.message : ('卸载失败：' + (res?.error || '未知错误'));
});

document.getElementById('hdrUpdBtn')?.addEventListener('click', () => {
  for (const b of document.querySelectorAll('.tab')) b.classList.toggle('active', b.dataset.tab === 'ui');
  for (const p of document.querySelectorAll('.panel')) p.classList.toggle('active', p.id === 'tab-ui');
  document.getElementById('updateCard')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});

document.getElementById('btnCheckUpdate')?.addEventListener('click', async () => {
  const stEl = document.getElementById('updStatusText');
  if (stEl) stEl.textContent = '正在连接 GitHub 检查最新 Release...';
  const res = await post('/api/update/check', { force: true });
  if (res?.update) {
    if (latestData) latestData.update = res.update;
    renderUpdateStatus(res.update);
  } else {
    await refresh(false);
  }
});

document.getElementById('btnInstallUpdate')?.addEventListener('click', async () => {
  const stEl = document.getElementById('updStatusText');
  const btn = document.getElementById('btnInstallUpdate');
  if (btn) { btn.disabled = true; btn.textContent = '正在下载安装...'; }
  if (stEl) stEl.textContent = '正在从 GitHub Release 下载更新包并校验完整性...';
  const res = await post('/api/update/install', {});
  if (res?.update) {
    if (latestData) latestData.update = res.update;
    renderUpdateStatus(res.update);
  } else if (stEl && res?.message) {
    stEl.textContent = res.message;
  }
});

document.getElementById('btnQuickReveal').onclick = async () => {
  const raw = document.getElementById('quickPath').value.trim();
  if (!raw) return;
  const res = await post('/api/reveal', { raw });
  document.getElementById('quickRevealMsg').textContent = res.message || '';
  lastWallpaperSig = '';
  await refresh(false);
};

document.getElementById('btnClearReveals').onclick = async () => {
  await post('/api/clear-reveals');
  lastWallpaperSig = '';
  await refresh(false);
};

// Modular DIY & Plugin Conflict Detection actions
document.getElementById('btnEnableAppearance')?.addEventListener('click', async () => {
  await post('/api/modules/apply', { patch: { appearanceEnabled: true } });
  lastWallpaperSig = '';
  await refresh(false);
});

document.getElementById('btnRescanConflicts')?.addEventListener('click', async () => {
  const msg = document.getElementById('cfActionMsg');
  const btn = document.getElementById('btnRescanConflicts');
  if (btn) btn.disabled = true;
  if (msg) msg.textContent = '正在扫描已安装插件与页面实时 DOM 注入...';
  try {
    const res = await post('/api/conflicts', { force: true });
    if (res?.conflicts && latestData) {
      latestData.conflicts = res.conflicts;
      latestData.settings = res.settings || latestData.settings;
      renderConflictsAndModules(latestData);
    }
    const n = res?.conflicts?.summary?.activeConflicts || 0;
    if (msg) msg.textContent = n > 0
      ? ('扫描完成：发现 ' + n + ' 项活跃冲突，可点击上方按钮一键避让')
      : '✓ 扫描完成：当前无活跃插件冲突';
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById('btnAvoidAllConflicts')?.addEventListener('click', async () => {
  const msg = document.getElementById('cfActionMsg');
  if (msg) msg.textContent = '正在自动禁用冲突模块...';
  const res = await post('/api/conflicts/avoid-all', {});
  if (res?.conflicts && latestData) {
    latestData.conflicts = res.conflicts;
    latestData.settings = res.settings || latestData.settings;
    renderConflictsAndModules(latestData);
  }
  if (msg) msg.textContent = res?.disabledCount > 0
    ? ('✓ 已自动禁用 ' + res.disabledCount + ' 项冲突模块，所有活跃冲突已安全避让！')
    : '✓ 当前没有需要处理的活跃冲突';
  lastWallpaperSig = '';
  await refresh(false);
});

document.getElementById('btnOpenWizardModal')?.addEventListener('click', async () => {
  const msg = document.getElementById('cfActionMsg');
  const res = await post('/api/wizard/open', { step: 1 });
  if (msg) msg.textContent = res?.ok ? '✓ 已在 Antigravity 主界面弹出欢迎与模块 DIY 向导' : '未连接到主界面（请确认 Antigravity 已开启调试端口）';
});

for (const btn of document.querySelectorAll('#modProfileBtns .f-pill')) {
  btn.onclick = async () => {
    const pid = btn.dataset.mprof;
    const msg = document.getElementById('cfActionMsg');
    let patch = {};
    if (pid === 'smart-avoid') {
      const mods = latestData?.modules || [];
      for (const m of mods) patch[m.settingKey] = true;
      const items = latestData?.conflicts?.conflicts || [];
      for (const c of items) {
        if (c.sourceEnabled && (c.severity === 'high' || c.severity === 'medium')) {
          patch[c.settingKey] = false;
        }
      }
    } else {
      const prof = (latestData?.moduleProfiles || []).find(p => p.id === pid);
      if (prof?.patch) patch = { ...prof.patch };
    }
    const res = await post('/api/modules/apply', { patch, completeOnboarding: true });
    if (res?.conflicts && latestData) {
      latestData.conflicts = res.conflicts;
      latestData.settings = res.settings || latestData.settings;
      renderConflictsAndModules(latestData);
    }
    if (msg) msg.textContent = '✓ 已应用模块组合方案并实时生效';
    lastWallpaperSig = '';
    await refresh(false);
  };
}

refresh(true);
setInterval(() => refresh(false), 3000);
setInterval(() => refresh(true), 20000);
`;
}
