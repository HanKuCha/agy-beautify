import { request } from 'node:http';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function ensureLoopbackNoProxy(env = process.env) {
  if (!env || typeof env !== 'object') return '';
  const raw = String(env.NO_PROXY || env.no_proxy || '').trim();
  const entries = raw ? raw.split(',').map(s => s.trim()).filter(Boolean) : [];
  const lower = new Set(entries.map(s => s.toLowerCase()));
  for (const host of ['127.0.0.1', 'localhost', '::1', '[::1]']) {
    if (!lower.has(host)) {
      entries.unshift(host);
      lower.add(host);
    }
  }
  const joined = entries.join(',');
  env.NO_PROXY = joined;
  env.no_proxy = joined;
  return joined;
}

export function isLoopbackUrl(input) {
  try {
    const u = input instanceof URL ? input : new URL(input);
    return LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Performs a direct loopback HTTP request with `agent: false` so neither
 * Chromium/Undici BAD_PORTS nor `HTTP_PROXY` + `NODE_USE_ENV_PROXY=1` can ever
 * hijack localhost CDP / LanguageServer calls (critical on Linux desktops).
 */
export function loopbackFetch(input, init = {}) {
  const url = input instanceof URL ? input : new URL(input);
  if (url.protocol !== 'http:' || !isLoopbackUrl(url)) {
    return fetch(input, init);
  }
  return new Promise((resolve, reject) => {
    const { signal } = init;
    const fail = error => reject(signal?.aborted ? signal.reason : new TypeError('fetch failed', { cause: error }));
    const req = request(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || 80,
        path: `${url.pathname}${url.search}`,
        method: init.method || 'GET',
        headers: init.headers,
        agent: false,
        signal,
      },
      res => {
        const status = res.statusCode || 500;
        if (status >= 300 && status < 400 && init.redirect === 'error') {
          res.destroy();
          return fail(new Error('unexpected redirect'));
        }
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', fail);
        res.on('end', () => resolve(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status })));
      },
    );
    req.on('error', fail);
    req.end(init.body);
  });
}
