import { execFile, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { homedir, networkInterfaces } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_NO_PROXY = 'localhost,127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,.local';
export const COMMON_PROXY_PORTS = [
  { port: 7897, label: 'Clash Verge / Mihomo' },
  { port: 7890, label: 'Clash / ClashX' },
  { port: 6152, label: 'Surge (macOS)' },
  { port: 10808, label: 'v2rayN / V2Box' },
  { port: 10809, label: 'v2rayN (HTTP)' },
  { port: 20171, label: 'v2rayA' },
  { port: 1087, label: 'Shadowsocks / ClashX' },
  { port: 7891, label: 'Clash Mixed' },
  { port: 8080, label: 'Local HTTP Proxy' },
];

export function getProxyLauncherDir(configDir = join(homedir(), '.gemini', 'config', 'agy-beautify')) {
  return join(configDir, 'proxy-launcher');
}

/**
 * Normalizes user input or Windows WinINet ProxyServer strings into a safe proxy URL.
 * Rejects shell metacharacters to guarantee safe propagation to scripts and arguments.
 */
export function normalizeProxyUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  // Reject control chars / shell metacharacters
  if (/[\r\n\0"'`$<>|&]/.test(s)) return '';

  // Handle Windows WinINet per-protocol string: "http=127.0.0.1:7897;https=127.0.0.1:7897"
  if (s.includes('=') && s.includes(';')) {
    const parts = s.split(';').map(p => p.trim()).filter(Boolean);
    const httpsPart = parts.find(p => /^https=/i.test(p));
    const httpPart = parts.find(p => /^http=/i.test(p));
    const socksPart = parts.find(p => /^socks=/i.test(p));
    if (httpsPart) s = 'http://' + httpsPart.slice(6).replace(/^https?:\/\//i, '');
    else if (httpPart) s = 'http://' + httpPart.slice(5).replace(/^https?:\/\//i, '');
    else if (socksPart) s = 'socks5://' + socksPart.slice(6).replace(/^socks5?:\/\//i, '');
    else s = parts[0].replace(/^[a-z0-9]+=/i, '');
  } else if (/^(https?|socks5?)=/i.test(s)) {
    const idx = s.indexOf('=');
    const proto = s.slice(0, idx).toLowerCase();
    const rest = s.slice(idx + 1).replace(/^[a-z0-9]+:\/\//i, '');
    s = (proto.startsWith('socks') ? 'socks5://' : 'http://') + rest;
  }

  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    s = 'http://' + s;
  }
  try {
    const u = new URL(s);
    if (!['http:', 'https:', 'socks5:', 'socks5h:', 'socks:'].includes(u.protocol)) return '';
    if (!u.hostname || !u.port) return '';
    const portNum = Number(u.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return '';
    const auth = u.username ? `${u.username}${u.password ? ':' + u.password : ''}@` : '';
    const proto = u.protocol === 'socks:' ? 'socks5:' : u.protocol;
    return `${proto}//${auth}${u.hostname}:${portNum}`;
  } catch {
    return '';
  }
}

export function parseProxyHostPort(proxyUrl) {
  const norm = normalizeProxyUrl(proxyUrl);
  if (!norm) return null;
  try {
    const u = new URL(norm);
    return {
      url: norm,
      protocol: u.protocol.replace(':', ''),
      host: u.hostname,
      port: Number(u.port),
    };
  } catch {
    return null;
  }
}

export function probeLocalPort(host, port, timeoutMs = 140) {
  return new Promise(resolve => {
    let settled = false;
    const done = ok => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    const sock = netConnect({ host, port });
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

export async function readOsSystemProxy() {
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { timeout: 3000, windowsHide: true },
      );
      const enableMatch = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i.exec(stdout);
      const serverMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout);
      const enabled = enableMatch ? parseInt(enableMatch[1], 16) === 1 : false;
      const rawServer = serverMatch ? serverMatch[1].trim() : '';
      const url = normalizeProxyUrl(rawServer);
      return { enabled, rawServer, url: enabled ? url : '', configuredUrl: url };
    } catch {
      return { enabled: false, rawServer: '', url: '', configuredUrl: '' };
    }
  }
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('scutil', ['--proxy'], { timeout: 3000 });
      const getVal = key => {
        const m = new RegExp(`\\b${key}\\s*:\\s*([^\\r\\n]+)`).exec(stdout);
        return m ? m[1].trim() : '';
      };
      const httpsOn = getVal('HTTPSEnable') === '1';
      const httpOn = getVal('HTTPEnable') === '1';
      const socksOn = getVal('SOCKSEnable') === '1';
      let url = '';
      let rawServer = '';
      if (httpsOn && getVal('HTTPSProxy') && getVal('HTTPSPort')) {
        rawServer = `${getVal('HTTPSProxy')}:${getVal('HTTPSPort')}`;
        url = normalizeProxyUrl(`http://${rawServer}`);
      } else if (httpOn && getVal('HTTPProxy') && getVal('HTTPPort')) {
        rawServer = `${getVal('HTTPProxy')}:${getVal('HTTPPort')}`;
        url = normalizeProxyUrl(`http://${rawServer}`);
      } else if (socksOn && getVal('SOCKSProxy') && getVal('SOCKSPort')) {
        rawServer = `${getVal('SOCKSProxy')}:${getVal('SOCKSPort')}`;
        url = normalizeProxyUrl(`socks5://${rawServer}`);
      }
      return { enabled: Boolean(url), rawServer, url, configuredUrl: url };
    } catch {
      return { enabled: false, rawServer: '', url: '', configuredUrl: '' };
    }
  }
  const envUrl = normalizeProxyUrl(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '');
  return { enabled: Boolean(envUrl), rawServer: envUrl, url: envUrl, configuredUrl: envUrl };
}

export async function scanListeningProxies(osProxy = null) {
  const seen = new Set();
  const candidates = [];
  const addCand = (host, port, label, source) => {
    const key = `${host}:${port}`;
    if (!port || seen.has(key)) return;
    seen.add(key);
    candidates.push({ host, port, label, source, url: `http://${host}:${port}` });
  };
  if (osProxy?.url) {
    const parsed = parseProxyHostPort(osProxy.url);
    if (parsed) addCand(parsed.host, parsed.port, '系统代理', 'system');
  } else if (osProxy?.configuredUrl) {
    const parsed = parseProxyHostPort(osProxy.configuredUrl);
    if (parsed) addCand(parsed.host, parsed.port, '已配置的系统代理端口', 'system-saved');
  }
  for (const item of COMMON_PROXY_PORTS) {
    addCand('127.0.0.1', item.port, item.label, 'scan');
  }
  const results = await Promise.all(
    candidates.map(async c => ({ ...c, alive: await probeLocalPort(c.host, c.port, 140) })),
  );
  return results.filter(r => r.alive);
}

export function detectActiveTunAdapter(ifaces = networkInterfaces()) {
  const matched = [];
  for (const [name, addrs] of Object.entries(ifaces || {})) {
    const list = Array.isArray(addrs) ? addrs : [];
    const hasFakeIp = list.some(a => a && !a.internal && typeof a.address === 'string' && a.address.startsWith('198.18.'));
    const hasTunName = /\b(mihomo|clash|wintun|sing-?tun|meta|tun\d*|utun\d+|flclash|nekobox)\b/i.test(name);
    if (hasFakeIp || hasTunName) {
      const ipv4 = list.find(a => a?.family === 'IPv4')?.address || '';
      matched.push({ name, address: ipv4 });
    }
  }
  return { active: matched.length > 0, adapters: matched };
}

export function detectRunningProcessProxy(env = process.env) {
  const httpsProxy = normalizeProxyUrl(env.HTTPS_PROXY || env.https_proxy || '');
  const httpProxy = normalizeProxyUrl(env.HTTP_PROXY || env.http_proxy || '');
  const activeUrl = httpsProxy || httpProxy;
  const noProxy = String(env.NO_PROXY || env.no_proxy || '');
  return {
    injected: Boolean(activeUrl),
    proxyUrl: activeUrl,
    noProxy,
    nodeUseEnvProxy: String(env.NODE_USE_ENV_PROXY || '') === '1',
  };
}

export function resolveAntigravityExecutable(execPath = process.execPath) {
  if (execPath && /antigravity(\.exe)?$/i.test(basename(execPath)) && existsSync(execPath)) {
    return execPath;
  }
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    const cands = [
      join(localApp, 'Programs', 'antigravity', 'Antigravity.exe'),
      join(localApp, 'Programs', 'Antigravity', 'Antigravity.exe'),
    ];
    for (const c of cands) {
      if (existsSync(c)) return c;
    }
  }
  if (process.platform === 'darwin') {
    const macCands = [
      '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
      join(homedir(), 'Applications', 'Antigravity.app', 'Contents', 'MacOS', 'Antigravity'),
    ];
    for (const c of macCands) {
      if (existsSync(c)) return c;
    }
  }
  return '';
}

/**
 * Tests real TLS reachability to Google Antigravity's API host strictly over the
 * specified local HTTP CONNECT proxy (bypasses TUN by dialing localhost proxy directly).
 */
export function testProxyConnectivity(proxyUrl, targetHost = 'daily-cloudcode-pa.googleapis.com', timeoutMs = 10000) {
  const parsed = parseProxyHostPort(proxyUrl);
  if (!parsed) {
    return Promise.resolve({ ok: false, error: '代理地址格式无效，请填写如 http://127.0.0.1:7897' });
  }
  if (parsed.protocol.startsWith('socks')) {
    // Quick TCP liveness check for SOCKS5 (direct CONNECT test only applies to HTTP proxies)
    const t0 = Date.now();
    return probeLocalPort(parsed.host, parsed.port, 800).then(alive => (
      alive
        ? { ok: true, latencyMs: Date.now() - t0, proxyUrl: parsed.url, targetHost, note: 'SOCKS5 端口在线（推荐使用混合 HTTP 端口以兼容全部子进程）' }
        : { ok: false, error: `无法连接到 ${parsed.host}:${parsed.port}，请先启动代理软件` }
    ));
  }

  return new Promise(resolve => {
    const t0 = Date.now();
    let settled = false;
    let rawSock = null;
    let tlsSock = null;
    const finish = res => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { tlsSock?.destroy(); } catch {}
      try { rawSock?.destroy(); } catch {}
      resolve(res);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `通过 ${parsed.host}:${parsed.port} 连接超时（>${timeoutMs}ms）` }), timeoutMs);

    rawSock = netConnect({ host: parsed.host, port: parsed.port });
    rawSock.once('error', err => {
      finish({ ok: false, error: `本地代理 ${parsed.host}:${parsed.port} 未启动或拒绝连接 (${err.code || err.message})` });
    });

    rawSock.once('connect', () => {
      rawSock.write(`CONNECT ${targetHost}:443 HTTP/1.1\r\nHost: ${targetHost}:443\r\nProxy-Connection: Keep-Alive\r\n\r\n`);
      let hdrBuf = '';
      const onData = chunk => {
        hdrBuf += chunk.toString('latin1');
        const idx = hdrBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        rawSock.off('data', onData);
        rawSock.pause();
        const statusLine = hdrBuf.slice(0, hdrBuf.indexOf('\r\n'));
        const codeMatch = /HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine);
        const code = codeMatch ? Number(codeMatch[1]) : 0;
        if (code !== 200) {
          finish({ ok: false, error: `代理隧道握手失败：${statusLine || '未知响应'}` });
          return;
        }
        tlsSock = tlsConnect({ socket: rawSock, servername: targetHost });
        tlsSock.once('error', err => finish({ ok: false, error: `TLS 握手失败：${err.message}` }));
        tlsSock.once('secureConnect', () => {
          const tReq = Date.now();
          tlsSock.write(`GET / HTTP/1.1\r\nHost: ${targetHost}\r\nUser-Agent: agy-beautify-proxy-test\r\nConnection: close\r\n\r\n`);
          let respBuf = '';
          tlsSock.on('data', d => {
            respBuf += d.toString('latin1');
            const nl = respBuf.indexOf('\r\n');
            if (nl !== -1) {
              const firstLine = respBuf.slice(0, nl);
              const httpCode = Number((/HTTP\/\d\.\d\s+(\d{3})/.exec(firstLine) || [])[1]) || 0;
              const nowTs = Date.now();
              finish({
                ok: httpCode > 0,
                httpStatus: httpCode,
                latencyMs: nowTs - t0,
                rttMs: Math.max(1, nowTs - tReq),
                proxyUrl: parsed.url,
                targetHost,
              });
            }
          });
        });
      };
      rawSock.on('data', onData);
    });
  });
}

export function buildWindowsLauncherPs1() {
  return `# AGY Beautify No-TUN Proxy Launcher (auto-generated, zero app.asar modification)
$ErrorActionPreference = "SilentlyContinue"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$cfgPath = Join-Path $scriptDir "launcher_config.json"
if (-not (Test-Path $cfgPath)) { exit 1 }
$cfg = Get-Content -Raw -Encoding UTF8 $cfgPath | ConvertFrom-Json

function Normalize-Proxy([string]$raw) {
  if (-not $raw) { return "" }
  $s = $raw.Trim()
  if (-not $s) { return "" }
  if ($s -match "=" -and $s -match ";") {
    $parts = $s -split ";" | ForEach-Object { $_.Trim() } | Where-Object { $_ }
    $httpsP = $parts | Where-Object { $_ -match "^https=" } | Select-Object -First 1
    $httpP = $parts | Where-Object { $_ -match "^http=" } | Select-Object -First 1
    if ($httpsP) { $s = "http://" + ($httpsP.Substring(6) -replace "^https?://", "") }
    elseif ($httpP) { $s = "http://" + ($httpP.Substring(5) -replace "^https?://", "") }
    else { $s = ($parts[0] -replace "^[a-zA-Z0-9]+=", "") }
  } elseif ($s -match "^(https?|socks5?)=") {
    $idx = $s.IndexOf("=")
    $proto = $s.Substring(0, $idx).ToLower()
    $rest = $s.Substring($idx + 1) -replace "^[a-zA-Z0-9]+://", ""
    if ($proto.StartsWith("socks")) { $s = "socks5://" + $rest } else { $s = "http://" + $rest }
  }
  if ($s -notmatch "^[a-zA-Z][a-zA-Z0-9+.-]*://") { $s = "http://" + $s }
  return $s
}

function Test-PortAlive([string]$proxyUrl) {
  try {
    $u = [Uri]$proxyUrl
    if (-not $u.Host -or $u.Port -le 0) { return $false }
    $c = New-Object System.Net.Sockets.TcpClient
    $ar = $c.BeginConnect($u.Host, $u.Port, $null, $null)
    $ok = $ar.AsyncWaitHandle.WaitOne(180, $false)
    if ($ok -and $c.Connected) { $c.EndConnect($ar); $c.Close(); return $true }
    $c.Close()
    return $false
  } catch { return $false }
}

function Resolve-LiveProxy($cfg) {
  if ($cfg.source -eq "manual" -and $cfg.proxyUrl) {
    $m = Normalize-Proxy $cfg.proxyUrl
    if ($m -and (Test-PortAlive $m)) { return $m }
  }
  # 1. Read live Windows System Proxy (WinINet)
  try {
    $reg = Get-ItemProperty "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"
    if ($reg.ProxyEnable -eq 1 -and $reg.ProxyServer) {
      $sys = Normalize-Proxy $reg.ProxyServer
      if ($sys -and (Test-PortAlive $sys)) { return $sys }
    }
  } catch {}
  # 2. Fallback to configured manual proxy
  if ($cfg.proxyUrl) {
    $fb = Normalize-Proxy $cfg.proxyUrl
    if ($fb -and (Test-PortAlive $fb)) { return $fb }
  }
  # 3. Auto-probe common local proxy ports
  foreach ($p in @(7897, 7890, 10808, 10809, 20171, 1087, 7891)) {
    $cand = "http://127.0.0.1:$p"
    if (Test-PortAlive $cand) { return $cand }
  }
  return ""
}

$exe = $cfg.antigravityExe
if (-not $exe -or -not (Test-Path $exe)) {
  $exe = Join-Path $env:LOCALAPPDATA "Programs\\antigravity\\Antigravity.exe"
}
if (-not (Test-Path $exe)) { exit 2 }

$forceNoTun = $false
$argList = New-Object System.Collections.Generic.List[string]
if ($cfg.extraArgs) {
  foreach ($a in $cfg.extraArgs) {
    if ($a) { $argList.Add([string]$a) }
  }
}
foreach ($a in $args) {
  if ([string]$a -eq "--agy-force-notun") {
    $forceNoTun = $true
  } elseif ($a) {
    $argList.Add([string]$a)
  }
}

if ($forceNoTun -or $cfg.enabled -ne $false) {
  $liveProxy = Resolve-LiveProxy $cfg
  if ($liveProxy) {
    $noProxy = if ($cfg.noProxy) { [string]$cfg.noProxy } else { "${DEFAULT_NO_PROXY}" }
    $env:HTTP_PROXY = $liveProxy
    $env:http_proxy = $liveProxy
    $env:HTTPS_PROXY = $liveProxy
    $env:https_proxy = $liveProxy
    $env:NO_PROXY = $noProxy
    $env:no_proxy = $noProxy
    $env:NODE_USE_ENV_PROXY = "1"
    $hasProxyFlag = $false
    foreach ($x in $argList) { if ($x -like "--proxy-server=*") { $hasProxyFlag = $true } }
    if (-not $hasProxyFlag) {
      $argList.Add("--proxy-server=$liveProxy")
      $argList.Add('"--proxy-bypass-list=localhost;127.0.0.1;::1;<local>"')
    }
  }
}

$quotedArgs = @()
foreach ($a in $argList) {
  $s = [string]$a
  if ($s -match '\s' -and -not ($s.StartsWith('"') -and $s.EndsWith('"'))) {
    $quotedArgs += ('"' + ($s -replace '"', '\"') + '"')
  } else {
    $quotedArgs += $s
  }
}

if ($quotedArgs.Count -gt 0) {
  Start-Process -FilePath $exe -ArgumentList $quotedArgs
} else {
  Start-Process -FilePath $exe
}
`;
}

export function buildWindowsLauncherVbs() {
  return `' AGY Beautify silent No-TUN launcher wrapper (no console window flash)
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = dir & "\\launch_antigravity_notun.ps1"
extra = ""
For i = 0 To WScript.Arguments.Count - 1
  extra = extra & " """ & Replace(WScript.Arguments(i), """", """""") & """"
Next
cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1 & """" & extra
shell.Run cmd, 0, False
`;
}

export function buildPosixLauncherSh() {
  return `#!/usr/bin/env bash
# AGY Beautify No-TUN Proxy Launcher (macOS / Linux — pure POSIX shell, zero PATH dependency)
set -e
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
DIR="$(cd "$(dirname "$0")" && pwd)"
CFG="$DIR/launcher_config.json"

FORCE_NOTUN=0
PASS_ARGS=()
for a in "$@"; do
  if [ "$a" = "--agy-force-notun" ]; then
    FORCE_NOTUN=1
  else
    PASS_ARGS+=("$a")
  fi
done

json_str() {
  local key="$1"
  [ -f "$CFG" ] || return 0
  sed -n "s/^[[:space:]]*\\"$key\\"[[:space:]]*:[[:space:]]*\\"\\([^\\"]*\\)\\".*/\\1/p" "$CFG" | head -n 1
}

json_enabled() {
  [ -f "$CFG" ] || { echo "1"; return 0; }
  if grep -q '"enabled"[[:space:]]*:[[:space:]]*false' "$CFG" 2>/dev/null; then
    echo "0"
  else
    echo "1"
  fi
}

port_alive() {
  local host="$1"
  local port="$2"
  [ -n "$host" ] && [ -n "$port" ] || return 1
  if command -v nc >/dev/null 2>&1; then
    nc -z -w 1 "$host" "$port" >/dev/null 2>&1 && return 0
  fi
  (exec 3<>"/dev/tcp/$host/$port") >/dev/null 2>&1 && { exec 3>&- 2>/dev/null || true; return 0; }
  return 1
}

url_alive() {
  local u="$1"
  local hp="\${u#*://}"
  hp="\${hp##*@}"
  hp="\${hp%%/*}"
  local h="\${hp%:*}"
  local p="\${hp##*:}"
  port_alive "$h" "$p"
}

read_macos_proxy() {
  command -v scutil >/dev/null 2>&1 || return 0
  local out
  out="$(scutil --proxy 2>/dev/null || true)"
  local https_en http_en socks_en host port
  https_en="$(printf '%s\\n' "$out" | awk '/HTTPSEnable/{print $3; exit}')"
  if [ "$https_en" = "1" ]; then
    host="$(printf '%s\\n' "$out" | awk '/HTTPSProxy/{print $3; exit}')"
    port="$(printf '%s\\n' "$out" | awk '/HTTPSPort/{print $3; exit}')"
    [ -n "$host" ] && [ -n "$port" ] && { echo "http://$host:$port"; return 0; }
  fi
  http_en="$(printf '%s\\n' "$out" | awk '/HTTPEnable/{print $3; exit}')"
  if [ "$http_en" = "1" ]; then
    host="$(printf '%s\\n' "$out" | awk '/HTTPProxy/{print $3; exit}')"
    port="$(printf '%s\\n' "$out" | awk '/HTTPPort/{print $3; exit}')"
    [ -n "$host" ] && [ -n "$port" ] && { echo "http://$host:$port"; return 0; }
  fi
  socks_en="$(printf '%s\\n' "$out" | awk '/SOCKSEnable/{print $3; exit}')"
  if [ "$socks_en" = "1" ]; then
    host="$(printf '%s\\n' "$out" | awk '/SOCKSProxy/{print $3; exit}')"
    port="$(printf '%s\\n' "$out" | awk '/SOCKSPort/{print $3; exit}')"
    [ -n "$host" ] && [ -n "$port" ] && { echo "socks5://$host:$port"; return 0; }
  fi
}

CFG_EXE="$(json_str antigravityExe)"
if [ -z "$CFG_EXE" ] || [ ! -x "$CFG_EXE" ]; then
  if [ -x "/Applications/Antigravity.app/Contents/MacOS/Antigravity" ]; then
    CFG_EXE="/Applications/Antigravity.app/Contents/MacOS/Antigravity"
  elif [ -x "$HOME/Applications/Antigravity.app/Contents/MacOS/Antigravity" ]; then
    CFG_EXE="$HOME/Applications/Antigravity.app/Contents/MacOS/Antigravity"
  fi
fi
[ -n "$CFG_EXE" ] && [ -x "$CFG_EXE" ] || exit 2

CFG_ENABLED="$(json_enabled)"
CFG_SRC="$(json_str source)"
CFG_URL="$(json_str proxyUrl)"
CFG_NOPROXY="$(json_str noProxy)"
[ -n "$CFG_NOPROXY" ] || CFG_NOPROXY="${DEFAULT_NO_PROXY}"

LIVE_PROXY=""
if [ "$FORCE_NOTUN" = "1" ] || [ "$CFG_ENABLED" = "1" ]; then
  if [ "$CFG_SRC" = "manual" ] && [ -n "$CFG_URL" ] && url_alive "$CFG_URL"; then
    LIVE_PROXY="$CFG_URL"
  fi
  if [ -z "$LIVE_PROXY" ] && [ "$(uname -s)" = "Darwin" ]; then
    SYS_P="$(read_macos_proxy)"
    if [ -n "$SYS_P" ] && url_alive "$SYS_P"; then
      LIVE_PROXY="$SYS_P"
    fi
  fi
  if [ -z "$LIVE_PROXY" ] && [ -n "$CFG_URL" ] && url_alive "$CFG_URL"; then
    LIVE_PROXY="$CFG_URL"
  fi
  if [ -z "$LIVE_PROXY" ]; then
    for p in 7897 7890 6152 10808 10809 20171 1087 7891; do
      if port_alive 127.0.0.1 "$p"; then
        LIVE_PROXY="http://127.0.0.1:$p"
        break
      fi
    done
  fi
fi

LAUNCH_ARGS=("--remote-debugging-port=0" "--remote-debugging-address=127.0.0.1")
if [ "\${#PASS_ARGS[@]}" -gt 0 ]; then
  LAUNCH_ARGS+=("\${PASS_ARGS[@]}")
fi

if [ -n "$LIVE_PROXY" ]; then
  export HTTP_PROXY="$LIVE_PROXY"
  export http_proxy="$LIVE_PROXY"
  export HTTPS_PROXY="$LIVE_PROXY"
  export https_proxy="$LIVE_PROXY"
  export NO_PROXY="$CFG_NOPROXY"
  export no_proxy="$CFG_NOPROXY"
  export NODE_USE_ENV_PROXY="1"
  LAUNCH_ARGS+=("--proxy-server=$LIVE_PROXY" "--proxy-bypass-list=localhost;127.0.0.1;::1;<local>")
fi

nohup "$CFG_EXE" "\${LAUNCH_ARGS[@]}" >/dev/null 2>&1 &
`;
}

export function writeLauncherFiles({ configDir, settings, antigravityExe, extraArgs = [] }) {
  const launcherDir = getProxyLauncherDir(configDir);
  mkdirSync(launcherDir, { recursive: true });
  const cfgPath = join(launcherDir, 'launcher_config.json');
  const prevCfg = (() => {
    try { return JSON.parse(readFileSync(cfgPath, 'utf8')); } catch { return {}; }
  })();
  const resolvedExe = antigravityExe || prevCfg.antigravityExe || resolveAntigravityExecutable();
  const mergedArgs = extraArgs.length
    ? extraArgs
    : (Array.isArray(prevCfg.extraArgs) && prevCfg.extraArgs.length
        ? prevCfg.extraArgs
        : ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1']);

  const configObj = {
    enabled: Boolean(settings?.noTunEnabled),
    source: settings?.noTunSource === 'manual' ? 'manual' : 'auto',
    proxyUrl: normalizeProxyUrl(settings?.noTunProxyUrl || ''),
    noProxy: String(settings?.noTunNoProxy || DEFAULT_NO_PROXY).trim() || DEFAULT_NO_PROXY,
    antigravityExe: resolvedExe,
    extraArgs: mergedArgs,
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(cfgPath, JSON.stringify(configObj, null, 2) + '\n', 'utf8');

  if (process.platform === 'win32') {
    const ps1Path = join(launcherDir, 'launch_antigravity_notun.ps1');
    const vbsPath = join(launcherDir, 'launch_antigravity_notun.vbs');
    writeFileSync(ps1Path, buildWindowsLauncherPs1(), 'utf8');
    writeFileSync(vbsPath, buildWindowsLauncherVbs(), 'utf8');
    return { launcherDir, cfgPath, entryPath: vbsPath, ps1Path, config: configObj };
  }
  const shPath = join(launcherDir, 'launch_antigravity_notun.sh');
  writeFileSync(shPath, buildPosixLauncherSh(), { encoding: 'utf8', mode: 0o755 });
  return { launcherDir, cfgPath, entryPath: shPath, config: configObj };
}

async function runPowerShellJson(script, envVars = {}) {
  const fullScript = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n' + script;
  const encoded = Buffer.from(fullScript, 'utf16le').toString('base64');
  const { stdout } = await execFileAsync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    {
      env: { ...process.env, ...envVars },
      timeout: 12_000,
      windowsHide: true,
    },
  );
  const text = String(stdout || '').trim();
  if (!text) return {};
  return JSON.parse(text);
}

export async function syncWindowsShortcuts({
  enable,
  configDir,
  antigravityExe,
  vbsPath,
  shortcutTargets = null,
  desktopDir = '',
  includeStartMenu = false,
  startMenuDir = '',
}) {
  if (process.platform !== 'win32') {
    return { ok: true, managed: [], desktopShortcut: '', startMenuShortcut: '' };
  }
  const launcherDir = getProxyLauncherDir(configDir);
  mkdirSync(launcherDir, { recursive: true });
  const backupPath = join(launcherDir, 'shortcut_backup.json');
  const desktopShortcut = desktopDir ? join(desktopDir, 'Antigravity (免 TUN).lnk') : '';
  const startMenuShortcut = startMenuDir ? join(startMenuDir, 'Antigravity (免 TUN).lnk') : '';

  if (!enable) {
    // Restore backed-up official shortcuts & remove dedicated desktop + Start Menu shortcuts
    const script = `
$ErrorActionPreference = "Stop"
$ws = New-Object -ComObject WScript.Shell
$backupPath = $env:AGY_BACKUP
$desk = if ($env:AGY_DESK_LNK) { $env:AGY_DESK_LNK } else { Join-Path ([Environment]::GetFolderPath('Desktop')) 'Antigravity (免 TUN).lnk' }
$sm = if ($env:AGY_SM_LNK) { $env:AGY_SM_LNK } else { Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs\\Antigravity (免 TUN).lnk' }
$restored = @()
if (Test-Path $backupPath) {
  $items = Get-Content -Raw -Encoding UTF8 $backupPath | ConvertFrom-Json
  if ($items -and -not ($items -is [System.Array])) { $items = @($items) }
  foreach ($it in $items) {
    if ($it.path -and (Test-Path $it.path)) {
      $sc = $ws.CreateShortcut($it.path)
      $sc.TargetPath = [string]$it.targetPath
      $sc.Arguments = [string]$it.arguments
      $sc.WorkingDirectory = [string]$it.workingDirectory
      if ($it.iconLocation) { $sc.IconLocation = [string]$it.iconLocation }
      if ($it.description) { $sc.Description = [string]$it.description }
      $sc.Save()
      $restored += $it.path
    }
  }
  Remove-Item -Force -ErrorAction SilentlyContinue $backupPath
}
if ($desk -and (Test-Path $desk)) {
  Remove-Item -Force -ErrorAction SilentlyContinue $desk
}
if ($sm -and (Test-Path $sm)) {
  Remove-Item -Force -ErrorAction SilentlyContinue $sm
}
@{ ok = $true; restored = $restored } | ConvertTo-Json -Compress
`;
    return await runPowerShellJson(script, {
      AGY_BACKUP: backupPath,
      AGY_DESK_LNK: desktopShortcut,
      AGY_SM_LNK: startMenuShortcut,
    });
  }

  const exe = antigravityExe || resolveAntigravityExecutable();
  if (!exe) {
    return { ok: false, error: '未找到 Antigravity.exe 安装路径' };
  }

  const targetsJson = Array.isArray(shortcutTargets) ? JSON.stringify(shortcutTargets) : '';
  const script = `
$ErrorActionPreference = "Stop"
$ws = New-Object -ComObject WScript.Shell
$backupPath = $env:AGY_BACKUP
$exe = $env:AGY_EXE
$vbs = $env:AGY_VBS
$deskDir = if ($env:AGY_DESK_DIR) { $env:AGY_DESK_DIR } else { [Environment]::GetFolderPath('Desktop') }
$desk = Join-Path $deskDir 'Antigravity (免 TUN).lnk'
$smDir = if ($env:AGY_SM_DIR) { $env:AGY_SM_DIR } else { Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs' }
$sm = Join-Path $smDir 'Antigravity (免 TUN).lnk'
$wantSm = ($env:AGY_INCLUDE_SM -eq '1')
$wscript = Join-Path $env:SystemRoot "System32\\wscript.exe"
$vbsArg = '"' + $vbs + '"'

$existingBackups = @{}
if (Test-Path $backupPath) {
  try {
    $prev = Get-Content -Raw -Encoding UTF8 $backupPath | ConvertFrom-Json
    if ($prev -and -not ($prev -is [System.Array])) { $prev = @($prev) }
    foreach ($b in $prev) { if ($b.path) { $existingBackups[$b.path] = $b } }
  } catch {}
}

if ($env:AGY_TARGETS_JSON) {
  $parsedTargets = ConvertFrom-Json $env:AGY_TARGETS_JSON
  $targets = if ($parsedTargets -is [System.Array]) { $parsedTargets } else { @($parsedTargets) }
} else {
  $targets = @(
    (Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs\\Antigravity.lnk"),
    (Join-Path $deskDir "Antigravity.lnk")
  )
}
$managed = @()
$preservedArgs = ""

foreach ($rawP in $targets) {
  $p = [string]$rawP
  if (-not $p -or -not (Test-Path $p)) { continue }
  $sc = $ws.CreateShortcut($p)
  $tPath = [string]$sc.TargetPath
  $tArgs = [string]$sc.Arguments
  $isOfficial = ($tPath -and ($tPath -ieq $exe -or $tPath -match "Antigravity\\.exe$"))
  $isAlreadyOurs = ($tArgs -and $tArgs -like "*launch_antigravity_notun.vbs*")
  if (-not $isOfficial -and -not $isAlreadyOurs) { continue }

  if ($isOfficial -and -not $existingBackups.ContainsKey($p)) {
    $existingBackups[$p] = @{
      path = $p
      targetPath = $tPath
      arguments = $tArgs
      workingDirectory = [string]$sc.WorkingDirectory
      iconLocation = [string]$sc.IconLocation
      description = [string]$sc.Description
    }
  }
  $bkEntry = $existingBackups[$p]
  $bkArgs = if ($bkEntry -is [hashtable]) { [string]$bkEntry["arguments"] } elseif ($bkEntry) { [string]$bkEntry.arguments } else { "" }
  if (-not $preservedArgs -and $bkArgs) {
    $preservedArgs = $bkArgs
  }

  $sc.TargetPath = $wscript
  $sc.Arguments = $vbsArg
  $sc.WorkingDirectory = Split-Path -Parent $exe
  $sc.IconLocation = "$exe,0"
  $sc.Description = "Antigravity (AGY Beautify 免 TUN 代理启动)"
  $sc.Save()
  $managed += $p
}

if ($existingBackups.Count -gt 0) {
  $arr = @($existingBackups.Values)
  $json = ConvertTo-Json -InputObject $arr -Depth 4
  [System.IO.File]::WriteAllText($backupPath, $json, [System.Text.UTF8Encoding]::new($false))
}

# Also create dedicated Desktop shortcut "Antigravity (免 TUN).lnk" (passes --agy-force-notun so it always works immediately)
if ($deskDir -and (Test-Path $deskDir)) {
  $dsc = $ws.CreateShortcut($desk)
  $dsc.TargetPath = $wscript
  $dsc.Arguments = $vbsArg + " --agy-force-notun"
  $dsc.WorkingDirectory = Split-Path -Parent $exe
  $dsc.IconLocation = "$exe,0"
  $dsc.Description = "Antigravity 免 TUN 代理启动 (AGY Beautify)"
  $dsc.Save()
}

$smOut = ""
if ($wantSm) {
  if ($smDir -and -not (Test-Path $smDir)) { New-Item -ItemType Directory -Path $smDir -Force | Out-Null }
  if ($smDir -and (Test-Path $smDir)) {
    $ssc = $ws.CreateShortcut($sm)
    $ssc.TargetPath = $wscript
    $ssc.Arguments = $vbsArg + " --agy-force-notun"
    $ssc.WorkingDirectory = Split-Path -Parent $exe
    $ssc.IconLocation = "$exe,0"
    $ssc.Description = "Antigravity 免 TUN 代理启动 (AGY Beautify)"
    $ssc.Save()
    $smOut = $sm
  }
} else {
  if ($sm -and (Test-Path $sm)) {
    Remove-Item -Force -ErrorAction SilentlyContinue $sm
  }
}

@{ ok = $true; managed = $managed; desktopShortcut = $desk; startMenuShortcut = $smOut; preservedArgs = $preservedArgs } | ConvertTo-Json -Compress
`;
  return await runPowerShellJson(script, {
    AGY_BACKUP: backupPath,
    AGY_EXE: exe,
    AGY_VBS: vbsPath,
    AGY_DESK_DIR: desktopDir || '',
    AGY_SM_DIR: startMenuDir || '',
    AGY_INCLUDE_SM: includeStartMenu ? '1' : '0',
    AGY_TARGETS_JSON: targetsJson,
  });
}

/**
 * Creates ONLY the dedicated Desktop shortcut "Antigravity (免 TUN).lnk" (and optionally
 * a matching Start Menu copy when includeStartMenu is true) without modifying any existing
 * official Antigravity shortcuts. Reads existing official shortcut arguments in read-only
 * mode so CDP debug flags are preserved.
 */
export async function ensureDesktopShortcutOnly({
  configDir,
  antigravityExe,
  vbsPath,
  shortcutTargets = null,
  desktopDir = '',
  includeStartMenu = false,
  startMenuDir = '',
}) {
  if (process.platform !== 'win32') {
    return { ok: true, created: false, existed: false, desktopShortcut: '', startMenuShortcut: '', preservedArgs: '' };
  }
  const exe = antigravityExe || resolveAntigravityExecutable();
  if (!exe) {
    return { ok: false, error: '未找到 Antigravity.exe 安装路径' };
  }
  const targetsJson = Array.isArray(shortcutTargets) ? JSON.stringify(shortcutTargets) : '';
  const script = `
$ErrorActionPreference = "Stop"
$ws = New-Object -ComObject WScript.Shell
$exe = $env:AGY_EXE
$vbs = $env:AGY_VBS
$deskDir = if ($env:AGY_DESK_DIR) { $env:AGY_DESK_DIR } else { [Environment]::GetFolderPath('Desktop') }
$desk = Join-Path $deskDir 'Antigravity (免 TUN).lnk'
$smDir = if ($env:AGY_SM_DIR) { $env:AGY_SM_DIR } else { Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs' }
$sm = Join-Path $smDir 'Antigravity (免 TUN).lnk'
$wantSm = ($env:AGY_INCLUDE_SM -eq '1')
$wscript = Join-Path $env:SystemRoot "System32\\wscript.exe"
$vbsArg = '"' + $vbs + '" --agy-force-notun'

if ($env:AGY_TARGETS_JSON) {
  $parsedTargets = ConvertFrom-Json $env:AGY_TARGETS_JSON
  $targets = if ($parsedTargets -is [System.Array]) { $parsedTargets } else { @($parsedTargets) }
} else {
  $targets = @(
    (Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs\\Antigravity.lnk"),
    (Join-Path $deskDir "Antigravity.lnk")
  )
}
$preservedArgs = ""
foreach ($rawP in $targets) {
  $p = [string]$rawP
  if (-not $p -or -not (Test-Path $p)) { continue }
  $sc = $ws.CreateShortcut($p)
  $tPath = [string]$sc.TargetPath
  $tArgs = [string]$sc.Arguments
  if ($tPath -and ($tPath -ieq $exe -or $tPath -match "Antigravity\\.exe$") -and $tArgs) {
    $preservedArgs = $tArgs
    break
  }
}

$existed = Test-Path $desk
$created = $false
if ($deskDir -and (Test-Path $deskDir)) {
  $dsc = $ws.CreateShortcut($desk)
  $dsc.TargetPath = $wscript
  $dsc.Arguments = $vbsArg
  $dsc.WorkingDirectory = Split-Path -Parent $exe
  $dsc.IconLocation = "$exe,0"
  $dsc.Description = "Antigravity 免 TUN 代理启动 (AGY Beautify)"
  $dsc.Save()
  $created = -not $existed
}

$smOut = ""
if ($wantSm) {
  if ($smDir -and -not (Test-Path $smDir)) { New-Item -ItemType Directory -Path $smDir -Force | Out-Null }
  if ($smDir -and (Test-Path $smDir)) {
    $ssc = $ws.CreateShortcut($sm)
    $ssc.TargetPath = $wscript
    $ssc.Arguments = $vbsArg
    $ssc.WorkingDirectory = Split-Path -Parent $exe
    $ssc.IconLocation = "$exe,0"
    $ssc.Description = "Antigravity 免 TUN 代理启动 (AGY Beautify)"
    $ssc.Save()
    $smOut = $sm
  }
} else {
  if ($sm -and (Test-Path $sm)) {
    Remove-Item -Force -ErrorAction SilentlyContinue $sm
  }
}

@{ ok = $true; created = $created; existed = $existed; desktopShortcut = $desk; startMenuShortcut = $smOut; preservedArgs = $preservedArgs } | ConvertTo-Json -Compress
`;
  return await runPowerShellJson(script, {
    AGY_EXE: exe,
    AGY_VBS: vbsPath,
    AGY_DESK_DIR: desktopDir || '',
    AGY_SM_DIR: startMenuDir || '',
    AGY_INCLUDE_SM: includeStartMenu ? '1' : '0',
    AGY_TARGETS_JSON: targetsJson,
  });
}

function writeMacAppBundle({ appPath, antigravityExe = '', shPath = '' }) {
  const existed = existsSync(appPath);
  const contentsDir = join(appPath, 'Contents');
  const macOsDir = join(contentsDir, 'MacOS');
  const resDir = join(contentsDir, 'Resources');
  mkdirSync(macOsDir, { recursive: true });
  mkdirSync(resDir, { recursive: true });

  let iconCopied = false;
  const appBundleRoot = antigravityExe ? dirname(dirname(dirname(antigravityExe))) : '/Applications/Antigravity.app';
  const srcResDir = join(appBundleRoot, 'Contents', 'Resources');
  try {
    if (existsSync(srcResDir)) {
      const icns = readdirSync(srcResDir).find(n => /\.icns$/i.test(n));
      if (icns) {
        copyFileSync(join(srcResDir, icns), join(resDir, 'AppIcon.icns'));
        iconCopied = true;
      }
    }
  } catch {}

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>Antigravity (免 TUN)</string>
  <key>CFBundleExecutable</key>
  <string>launcher</string>
  <key>CFBundleIdentifier</key>
  <string>io.agy-beautify.antigravity-notun</string>
  <key>CFBundleName</key>
  <string>Antigravity (免 TUN)</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.7.0</string>
  <key>CFBundleVersion</key>
  <string>1.7.0</string>
  ${iconCopied ? '<key>CFBundleIconFile</key>\n  <string>AppIcon</string>' : ''}
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
`;
  const escapedSh = String(shPath).replace(/'/g, "'\\''");
  const launcherSh = `#!/usr/bin/env bash
exec /bin/bash '${escapedSh}' --agy-force-notun "$@"
`;
  writeFileSync(join(contentsDir, 'Info.plist'), plist, 'utf8');
  writeFileSync(join(macOsDir, 'launcher'), launcherSh, { encoding: 'utf8', mode: 0o755 });
  return { created: !existed, existed, iconCopied, appPath };
}

/**
 * Creates or removes the native macOS Desktop launcher bundle "Antigravity (免 TUN).app"
 * (and optionally a matching copy in ~/Applications when includeStartMenu is true).
 * Locally created .app bundles have no quarantine attribute, run with zero Terminal window
 * flash (LSUIElement=true), inherit Antigravity's native .icns icon, and pass --agy-force-notun.
 */
export function syncMacDesktopApp({
  enable,
  antigravityExe = '',
  shPath = '',
  desktopDir = '',
  includeStartMenu = false,
  appsDir = '',
}) {
  const deskDir = desktopDir || join(homedir(), 'Desktop');
  const appPath = join(deskDir, 'Antigravity (免 TUN).app');
  const userAppsDir = appsDir || join(homedir(), 'Applications');
  const userAppPath = join(userAppsDir, 'Antigravity (免 TUN).app');

  if (!enable) {
    let removed = false;
    if (existsSync(appPath)) {
      rmSync(appPath, { recursive: true, force: true });
      removed = true;
    }
    if (existsSync(userAppPath)) {
      rmSync(userAppPath, { recursive: true, force: true });
      removed = true;
    }
    return { ok: true, removed, desktopShortcut: '', startMenuShortcut: '' };
  }

  if (!shPath) {
    return { ok: false, error: '未生成 macOS 免 TUN 启动脚本' };
  }
  const deskRes = writeMacAppBundle({ appPath, antigravityExe, shPath });
  let startMenuShortcut = '';
  if (includeStartMenu) {
    mkdirSync(userAppsDir, { recursive: true });
    writeMacAppBundle({ appPath: userAppPath, antigravityExe, shPath });
    startMenuShortcut = userAppPath;
  } else if (existsSync(userAppPath)) {
    rmSync(userAppPath, { recursive: true, force: true });
  }
  return {
    ok: true,
    created: deskRes.created,
    existed: deskRes.existed,
    iconCopied: deskRes.iconCopied,
    desktopShortcut: appPath,
    startMenuShortcut,
  };
}

export async function syncMacUserEnv({ enable, configDir, proxyUrl, noProxy = DEFAULT_NO_PROXY }) {
  if (process.platform !== 'darwin') {
    return { ok: false, supported: false, error: '当前系统不支持 launchctl 环境变量同步' };
  }
  const launcherDir = getProxyLauncherDir(configDir);
  mkdirSync(launcherDir, { recursive: true });
  const backupPath = join(launcherDir, 'env_backup_mac.json');
  const keys = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY'];

  if (!enable) {
    let restored = false;
    try {
      if (existsSync(backupPath)) {
        const bk = JSON.parse(readFileSync(backupPath, 'utf8'));
        for (const k of keys) {
          if (bk[k]) await execFileAsync('launchctl', ['setenv', k, String(bk[k])], { timeout: 3000 });
          else await execFileAsync('launchctl', ['unsetenv', k], { timeout: 3000 }).catch(() => {});
        }
        try { unlinkSync(backupPath); } catch {}
        restored = true;
      } else {
        for (const k of keys) {
          await execFileAsync('launchctl', ['unsetenv', k], { timeout: 3000 }).catch(() => {});
        }
      }
      return { ok: true, restored };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  const norm = normalizeProxyUrl(proxyUrl);
  if (!norm) {
    return { ok: false, error: '未检测到可用代理地址，请先打开代理软件系统代理或手动填写代理地址' };
  }
  try {
    if (!existsSync(backupPath)) {
      const bk = {};
      for (const k of keys) {
        try {
          const { stdout } = await execFileAsync('launchctl', ['getenv', k], { timeout: 3000 });
          bk[k] = stdout.trim() || null;
        } catch {
          bk[k] = null;
        }
      }
      writeFileSync(backupPath, JSON.stringify(bk, null, 2) + '\n', 'utf8');
    }
    const cleanNoProxy = String(noProxy || DEFAULT_NO_PROXY).trim() || DEFAULT_NO_PROXY;
    await execFileAsync('launchctl', ['setenv', 'HTTP_PROXY', norm], { timeout: 3000 });
    await execFileAsync('launchctl', ['setenv', 'HTTPS_PROXY', norm], { timeout: 3000 });
    await execFileAsync('launchctl', ['setenv', 'NO_PROXY', cleanNoProxy], { timeout: 3000 });
    await execFileAsync('launchctl', ['setenv', 'NODE_USE_ENV_PROXY', '1'], { timeout: 3000 });
    return { ok: true, proxyUrl: norm };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export async function readMacUserEnvState() {
  if (process.platform !== 'darwin') return { synced: false, httpsProxy: '' };
  try {
    const getOne = async k => {
      try {
        const { stdout } = await execFileAsync('launchctl', ['getenv', k], { timeout: 2500 });
        return stdout.trim();
      } catch {
        return '';
      }
    };
    const [httpsRaw, httpRaw, noProxy] = await Promise.all([getOne('HTTPS_PROXY'), getOne('HTTP_PROXY'), getOne('NO_PROXY')]);
    const httpsProxy = normalizeProxyUrl(httpsRaw || httpRaw || '');
    return { synced: Boolean(httpsProxy), httpsProxy, noProxy };
  } catch {
    return { synced: false, httpsProxy: '' };
  }
}

export async function syncWindowsUserEnv({ enable, configDir, proxyUrl, noProxy = DEFAULT_NO_PROXY }) {
  if (process.platform !== 'win32') {
    return { ok: false, supported: false, error: '用户级环境变量自动同步仅支持 Windows（macOS/Linux 请使用免 TUN 启动脚本）' };
  }
  const launcherDir = getProxyLauncherDir(configDir);
  mkdirSync(launcherDir, { recursive: true });
  const backupPath = join(launcherDir, 'env_backup.json');
  const keys = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY'];

  if (!enable) {
    const script = `
$ErrorActionPreference = "Stop"
$backupPath = $env:AGY_ENV_BACKUP
$keys = @("HTTP_PROXY","HTTPS_PROXY","NO_PROXY","NODE_USE_ENV_PROXY")
$restored = $false
if (Test-Path $backupPath) {
  $bk = Get-Content -Raw -Encoding UTF8 $backupPath | ConvertFrom-Json
  foreach ($k in $keys) {
    $val = $null
    if ($bk.PSObject.Properties.Name -contains $k) { $val = $bk.$k }
    [Environment]::SetEnvironmentVariable($k, $val, "User")
  }
  Remove-Item -Force -ErrorAction SilentlyContinue $backupPath
  $restored = $true
}
@{ ok = $true; restored = $restored } | ConvertTo-Json -Compress
`;
    return await runPowerShellJson(script, { AGY_ENV_BACKUP: backupPath });
  }

  const norm = normalizeProxyUrl(proxyUrl);
  if (!norm) {
    return { ok: false, error: '未检测到可用代理地址，请先打开梯子系统代理或手动填写代理地址' };
  }

  const script = `
$ErrorActionPreference = "Stop"
$backupPath = $env:AGY_ENV_BACKUP
$keys = @("HTTP_PROXY","HTTPS_PROXY","NO_PROXY","NODE_USE_ENV_PROXY")
if (-not (Test-Path $backupPath)) {
  $bk = @{}
  foreach ($k in $keys) {
    $bk[$k] = [Environment]::GetEnvironmentVariable($k, "User")
  }
  [System.IO.File]::WriteAllText($backupPath, ($bk | ConvertTo-Json), [System.Text.UTF8Encoding]::new($false))
}
[Environment]::SetEnvironmentVariable("HTTP_PROXY", $env:AGY_PROXY_URL, "User")
[Environment]::SetEnvironmentVariable("HTTPS_PROXY", $env:AGY_PROXY_URL, "User")
[Environment]::SetEnvironmentVariable("NO_PROXY", $env:AGY_NO_PROXY, "User")
[Environment]::SetEnvironmentVariable("NODE_USE_ENV_PROXY", "1", "User")
@{ ok = $true; proxyUrl = $env:AGY_PROXY_URL } | ConvertTo-Json -Compress
`;
  return await runPowerShellJson(script, {
    AGY_ENV_BACKUP: backupPath,
    AGY_PROXY_URL: norm,
    AGY_NO_PROXY: String(noProxy || DEFAULT_NO_PROXY).trim() || DEFAULT_NO_PROXY,
  });
}

export async function readWindowsUserEnvState() {
  if (process.platform !== 'win32') return { synced: false, httpsProxy: '' };
  try {
    const res = await runPowerShellJson(`
@{
  httpProxy = [Environment]::GetEnvironmentVariable("HTTP_PROXY", "User")
  httpsProxy = [Environment]::GetEnvironmentVariable("HTTPS_PROXY", "User")
  noProxy = [Environment]::GetEnvironmentVariable("NO_PROXY", "User")
  nodeUseEnvProxy = [Environment]::GetEnvironmentVariable("NODE_USE_ENV_PROXY", "User")
} | ConvertTo-Json -Compress
`);
    const httpsProxy = normalizeProxyUrl(res.httpsProxy || res.httpProxy || '');
    return { synced: Boolean(httpsProxy), httpsProxy, noProxy: res.noProxy || '' };
  } catch {
    return { synced: false, httpsProxy: '' };
  }
}

export function createProxyBridge({ configDir = join(homedir(), '.gemini', 'config', 'agy-beautify'), getSettings }) {
  let cachedStatus = null;
  let cachedAt = 0;

  async function resolveEffectiveProxy(settings, osProxy, listening) {
    if (settings?.noTunSource === 'manual') {
      const m = normalizeProxyUrl(settings?.noTunProxyUrl || '');
      if (m) {
        const parsed = parseProxyHostPort(m);
        const alive = parsed ? await probeLocalPort(parsed.host, parsed.port, 160) : false;
        return { url: m, source: 'manual', alive };
      }
    }
    if (osProxy?.url) {
      const hit = listening.find(x => x.url === osProxy.url);
      return { url: osProxy.url, source: 'system', alive: Boolean(hit) };
    }
    const saved = normalizeProxyUrl(settings?.noTunProxyUrl || '');
    if (saved) {
      const parsed = parseProxyHostPort(saved);
      const alive = parsed ? await probeLocalPort(parsed.host, parsed.port, 160) : false;
      if (alive) return { url: saved, source: 'saved', alive: true };
    }
    if (listening.length > 0) {
      return { url: listening[0].url, source: 'scan', alive: true };
    }
    return { url: saved || osProxy?.configuredUrl || '', source: 'none', alive: false };
  }

  async function getStatus({ force = false } = {}) {
    const now = Date.now();
    if (!force && cachedStatus && now - cachedAt < 5000) return cachedStatus;

    const settings = getSettings?.() || {};
    const osProxy = await readOsSystemProxy();
    const listening = await scanListeningProxies(osProxy);
    const effective = await resolveEffectiveProxy(settings, osProxy, listening);
    const tun = detectActiveTunAdapter();
    const running = detectRunningProcessProxy();
    const userEnv = process.platform === 'win32'
      ? await readWindowsUserEnvState()
      : process.platform === 'darwin'
        ? await readMacUserEnvState()
        : { synced: false, httpsProxy: '' };
    const launcherDir = getProxyLauncherDir(configDir);
    const shortcutBackupExists = existsSync(join(launcherDir, 'shortcut_backup.json'));
    const envBackupExists = existsSync(join(launcherDir, process.platform === 'darwin' ? 'env_backup_mac.json' : 'env_backup.json'));
    const desktopShortcut = process.platform === 'win32'
      ? join(homedir(), 'Desktop', 'Antigravity (免 TUN).lnk')
      : process.platform === 'darwin'
        ? join(homedir(), 'Desktop', 'Antigravity (免 TUN).app')
        : '';
    const desktopShortcutExists = Boolean(desktopShortcut && existsSync(desktopShortcut));
    const desktopShortcutName = process.platform === 'darwin' ? 'Antigravity (免 TUN).app' : 'Antigravity (免 TUN).lnk';
    const startMenuShortcut = process.platform === 'win32'
      ? join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Antigravity (免 TUN).lnk')
      : process.platform === 'darwin'
        ? join(homedir(), 'Applications', 'Antigravity (免 TUN).app')
        : '';
    const startMenuShortcutExists = Boolean(startMenuShortcut && existsSync(startMenuShortcut));
    const antigravityExe = resolveAntigravityExecutable();

    const needsRestart = Boolean(settings.noTunEnabled) && !running.injected;

    cachedStatus = {
      platform: process.platform,
      enabled: Boolean(settings.noTunEnabled),
      source: settings.noTunSource || 'auto',
      configuredProxyUrl: settings.noTunProxyUrl || '',
      noProxy: settings.noTunNoProxy || DEFAULT_NO_PROXY,
      syncShortcuts: settings.noTunSyncShortcuts !== false,
      startMenuShortcutEnabled: Boolean(settings.noTunStartMenuShortcut),
      syncUserEnv: Boolean(settings.noTunSyncUserEnv),
      osProxy,
      listening,
      effectiveProxy: effective,
      tun,
      running,
      userEnv,
      shortcutBackupExists,
      envBackupExists,
      desktopShortcut: desktopShortcutExists ? desktopShortcut : '',
      desktopShortcutName,
      startMenuShortcut: startMenuShortcutExists ? startMenuShortcut : '',
      launcherDir,
      antigravityExe,
      needsRestart,
      checkedAt: now,
    };
    cachedAt = now;
    return cachedStatus;
  }

  async function applySettings(settings) {
    const osProxy = await readOsSystemProxy();
    const listening = await scanListeningProxies(osProxy);
    const effective = await resolveEffectiveProxy(settings, osProxy, listening);
    const antigravityExe = resolveAntigravityExecutable();

    // Always keep launcher_config.json up to date
    const launcher = writeLauncherFiles({ configDir, settings, antigravityExe });

    let shortcutRes = { ok: true, managed: [] };
    let envRes = { ok: true };

    const includeStartMenu = Boolean(settings.noTunStartMenuShortcut);
    if (settings.noTunEnabled) {
      if (settings.noTunSyncShortcuts !== false) {
        if (process.platform === 'win32') {
          shortcutRes = await syncWindowsShortcuts({
            enable: true,
            configDir,
            antigravityExe,
            vbsPath: launcher.entryPath,
            includeStartMenu,
          });
          // Preserve original shortcut arguments (e.g. --remote-debugging-port=0) inside launcher_config.json
          if (shortcutRes.preservedArgs) {
            const parsedArgs = shortcutRes.preservedArgs.match(/"[^"]+"|\S+/g)?.map(a => a.replace(/^"|"$/g, '')) || [];
            if (parsedArgs.length) {
              writeLauncherFiles({ configDir, settings, antigravityExe, extraArgs: parsedArgs });
            }
          }
        } else if (process.platform === 'darwin') {
          shortcutRes = syncMacDesktopApp({
            enable: true,
            antigravityExe,
            shPath: launcher.entryPath,
            includeStartMenu,
          });
        }
      } else {
        shortcutRes = process.platform === 'darwin'
          ? syncMacDesktopApp({ enable: false })
          : await syncWindowsShortcuts({ enable: false, configDir });
      }

      if (settings.noTunSyncUserEnv) {
        envRes = process.platform === 'darwin'
          ? await syncMacUserEnv({
              enable: true,
              configDir,
              proxyUrl: effective.url || settings.noTunProxyUrl,
              noProxy: settings.noTunNoProxy || DEFAULT_NO_PROXY,
            })
          : await syncWindowsUserEnv({
              enable: true,
              configDir,
              proxyUrl: effective.url || settings.noTunProxyUrl,
              noProxy: settings.noTunNoProxy || DEFAULT_NO_PROXY,
            });
      } else {
        envRes = process.platform === 'darwin'
          ? await syncMacUserEnv({ enable: false, configDir })
          : await syncWindowsUserEnv({ enable: false, configDir });
      }
    } else {
      // Disable: restore both shortcuts and user env cleanly!
      shortcutRes = process.platform === 'darwin'
        ? syncMacDesktopApp({ enable: false })
        : await syncWindowsShortcuts({ enable: false, configDir });
      envRes = process.platform === 'darwin'
        ? await syncMacUserEnv({ enable: false, configDir })
        : await syncWindowsUserEnv({ enable: false, configDir });
    }

    cachedAt = 0;
    const status = await getStatus({ force: true });
    const errors = [];
    if (shortcutRes && shortcutRes.ok === false && shortcutRes.error) errors.push(shortcutRes.error);
    if (envRes && envRes.ok === false && envRes.error) errors.push(envRes.error);

    return {
      ok: errors.length === 0,
      error: errors.join('；'),
      status,
      shortcutRes,
      envRes,
    };
  }

  async function testConnectivity(overrideUrl = '') {
    const st = await getStatus({ force: true });
    const targetUrl = normalizeProxyUrl(overrideUrl) || st.effectiveProxy?.url || '';
    if (!targetUrl) {
      return { ok: false, error: '未检测到本地代理端口，请先开启代理软件（普通系统代理模式即可）或手动填写地址' };
    }
    return await testProxyConnectivity(targetUrl);
  }

  async function restartIntoNoTun(settings) {
    const applied = await applySettings({ ...settings, noTunEnabled: true });
    const launcherDir = getProxyLauncherDir(configDir);

    if (process.platform === 'darwin') {
      const shPath = join(launcherDir, 'launch_antigravity_notun.sh');
      if (!existsSync(shPath)) {
        return { ok: false, error: '未生成 macOS 免 TUN 启动脚本' };
      }
      const restartSh = join(launcherDir, 'restart_antigravity.sh');
      const escapedSh = shPath.replace(/'/g, "'\\''");
      const script = `#!/usr/bin/env bash
sleep 1.2
osascript -e 'tell application "Antigravity" to quit' >/dev/null 2>&1 || true
for i in $(seq 1 16); do
  sleep 0.35
  pgrep -x "Antigravity" >/dev/null 2>&1 || break
done
pkill -x "Antigravity" >/dev/null 2>&1 || true
sleep 0.6
/bin/bash '${escapedSh}' --agy-force-notun
`;
      writeFileSync(restartSh, script, { encoding: 'utf8', mode: 0o755 });
      const child = spawn('/bin/bash', [restartSh], { detached: true, stdio: 'ignore' });
      child.unref();
      return {
        ok: true,
        message: '将在 1 秒后重启 Antigravity 进入免 TUN 代理模式，重启后即可关闭梯子的 TUN 模式',
        status: applied.status,
      };
    }

    if (process.platform !== 'win32') {
      return { ok: false, error: '当前系统请退出 Antigravity 后运行 ~/.gemini/config/agy-beautify/proxy-launcher/launch_antigravity_notun.sh 重启' };
    }

    const vbsPath = join(launcherDir, 'launch_antigravity_notun.vbs');
    if (!existsSync(vbsPath)) {
      return { ok: false, error: '未生成免 TUN 启动器脚本' };
    }
    const restartPs1 = join(launcherDir, 'restart_antigravity.ps1');
    const script = `
Start-Sleep -Milliseconds 1200
$procs = Get-Process -Name "Antigravity" -ErrorAction SilentlyContinue
foreach ($p in $procs) { try { $null = $p.CloseMainWindow() } catch {} }
for ($i = 0; $i -lt 16; $i++) {
  Start-Sleep -Milliseconds 350
  if (-not (Get-Process -Name "Antigravity" -ErrorAction SilentlyContinue)) { break }
}
$left = Get-Process -Name "Antigravity" -ErrorAction SilentlyContinue
if ($left) { $left | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 700 }
Start-Process -FilePath "wscript.exe" -ArgumentList ('"' + $env:AGY_VBS + '" --agy-force-notun')
`;
    writeFileSync(restartPs1, script, 'utf8');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', restartPs1],
      {
        env: { ...process.env, AGY_VBS: vbsPath },
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    child.unref();
    return {
      ok: true,
      message: '将在 1 秒后重启 Antigravity 进入免 TUN 代理模式，重启后即可关闭梯子的 TUN 模式',
      status: applied.status,
    };
  }

  async function ensureDesktopShortcut(settings) {
    const antigravityExe = resolveAntigravityExecutable();
    const launcher = writeLauncherFiles({ configDir, settings, antigravityExe });
    const includeStartMenu = Boolean(settings?.noTunStartMenuShortcut);
    let res;
    if (process.platform === 'darwin') {
      res = syncMacDesktopApp({
        enable: true,
        antigravityExe,
        shPath: launcher.entryPath,
        includeStartMenu,
      });
    } else if (process.platform === 'win32') {
      res = await ensureDesktopShortcutOnly({
        configDir,
        antigravityExe,
        vbsPath: launcher.entryPath,
        includeStartMenu,
      });
      if (res?.preservedArgs) {
        const parsedArgs = res.preservedArgs.match(/"[^"]+"|\S+/g)?.map(a => a.replace(/^"|"$/g, '')) || [];
        if (parsedArgs.length) {
          writeLauncherFiles({ configDir, settings, antigravityExe, extraArgs: parsedArgs });
        }
      }
    } else {
      res = { ok: true, created: false, existed: false, desktopShortcut: launcher.entryPath, startMenuShortcut: '' };
    }
    cachedAt = 0;
    const status = await getStatus({ force: true });
    return {
      ok: Boolean(res?.ok !== false),
      created: Boolean(res?.created),
      existed: Boolean(res?.existed),
      desktopShortcut: res?.desktopShortcut || status.desktopShortcut || '',
      startMenuShortcut: res?.startMenuShortcut || status.startMenuShortcut || '',
      error: res?.error || '',
      status,
    };
  }

  return {
    getStatus,
    getCachedStatus: () => cachedStatus,
    applySettings,
    ensureDesktopShortcut,
    testConnectivity,
    restartIntoNoTun,
  };
}
