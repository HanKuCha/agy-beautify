import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import { platform as osPlatform } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { renderQrSvg } from './qr_svg.mjs';

// ============================================================================
// AGY Beautify Module #14: Zero-Dependency IM Remote Bridge
//   - Feishu / Lark WebSocket Long Connection (pbbp2 Protobuf binary frames)
//   - WeCom Smart Robot (企业微信智能机器人) WebSocket Long Connection (JSON)
//   - Official One-Click QR Code Onboarding (Feishu Device Reg + WeCom AIBot QR)
//   - Direct Domestic HTTPS & RFC 6455 DirectWebSocket (immune to HTTP_PROXY)
//   - Universal Group Webhook Push (Feishu / WeCom / DingTalk)
//   - 6-digit One-Time Pairing Code Owner Allowlist + LRU Dedup + Safe Secrets
// ============================================================================

const WECOM_DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com';
const WECOM_QR_GENERATE_BASE = 'https://work.weixin.qq.com/ai/qc/generate';
const WECOM_QR_QUERY_BASE = 'https://work.weixin.qq.com/ai/qc/query_result';
const WECOM_QR_PAGE_BASE = 'https://work.weixin.qq.com/ai/qc/gen';
const FEISHU_DOMAINS = {
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
};
const FEISHU_ACCOUNTS_DOMAINS = {
  feishu: 'https://accounts.feishu.cn',
  lark: 'https://accounts.larksuite.com',
};
const DOMESTIC_DIRECT_HOSTS = new Set([
  'accounts.feishu.cn',
  'open.feishu.cn',
  'work.weixin.qq.com',
  'openws.work.weixin.qq.com',
  'qyapi.weixin.qq.com',
  'oapi.dingtalk.com',
]);

const MAX_LOG_ENTRIES = 60;
const DEDUP_MAX = 600;
const PAIR_TTL_MS = 10 * 60_000;
const WECOM_AUTO_CLAIM_TTL_MS = 5 * 60_000;

const directHttpsAgent = new https.Agent({ keepAlive: false, proxyEnv: {} });

function shouldBypassProxyForHost(host) {
  const h = String(host || '').toLowerCase();
  return DOMESTIC_DIRECT_HOSTS.has(h) || h.endsWith('.feishu.cn') || h.endsWith('.work.weixin.qq.com');
}

export function createDomesticFetch(fallbackFetch = fetch) {
  return async function domesticFetch(url, opts = {}) {
    let parsed;
    try { parsed = new URL(String(url)); } catch { return await fallbackFetch(url, opts); }
    if (parsed.protocol !== 'https:' || !shouldBypassProxyForHost(parsed.hostname)) {
      return await fallbackFetch(url, opts);
    }
    return await new Promise((resolve, reject) => {
      const headers = { ...(opts.headers || {}) };
      let bodyBuf = null;
      if (opts.body !== undefined && opts.body !== null) {
        bodyBuf = Buffer.isBuffer(opts.body)
          ? opts.body
          : opts.body instanceof Uint8Array
            ? Buffer.from(opts.body)
            : Buffer.from(String(opts.body), 'utf8');
        if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
          headers['content-length'] = String(bodyBuf.length);
        }
      }
      const req = https.request(parsed, {
        method: opts.method || 'GET',
        headers,
        agent: directHttpsAgent,
        timeout: 15_000,
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const status = res.statusCode || 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: res.headers,
            text: async () => buf.toString('utf8'),
            json: async () => JSON.parse(buf.toString('utf8')),
            arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
          });
        });
      });
      const onAbort = () => {
        req.destroy(new Error('Request aborted'));
      };
      if (opts.signal) {
        if (opts.signal.aborted) { req.destroy(new Error('Request aborted')); return; }
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      req.on('timeout', () => req.destroy(new Error('Request timeout')));
      req.on('error', err => {
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
        reject(err);
      });
      req.on('close', () => {
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      });
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  };
}

// Pure-Node RFC 6455 Direct WebSocket (bypasses HTTP_PROXY & compatible with Tencent Wwebsvr + Feishu Frontier)
export class DirectWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url) {
    this.url = String(url);
    this.readyState = DirectWebSocket.CONNECTING;
    this.binaryType = 'arraybuffer';
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;

    this._socket = null;
    this._upgraded = false;
    this._recvBuf = Buffer.alloc(0);
    this._fragOpcode = 0;
    this._fragChunks = [];
    this._closedNotified = false;
    this._connect();
  }

  _connect() {
    let parsed;
    try {
      parsed = new URL(this.url);
    } catch (err) {
      queueMicrotask(() => this._fail(err));
      return;
    }
    const isSecure = parsed.protocol === 'wss:';
    const host = parsed.hostname;
    const port = Number(parsed.port) || (isSecure ? 443 : 80);
    const pathAndQuery = (parsed.pathname || '/') + (parsed.search || '');
    const wsKey = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1')
      .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');

    const sock = isSecure
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });
    this._socket = sock;
    sock.setNoDelay?.(true);

    const handshakeTimer = setTimeout(() => {
      if (!this._upgraded) this._fail(new Error('WebSocket handshake timeout'));
    }, 15_000);
    handshakeTimer.unref?.();

    const onConnected = () => {
      const hostHeader = parsed.port ? `${host}:${parsed.port}` : host;
      sock.write(
        `GET ${pathAndQuery} HTTP/1.1\r\n` +
        `Host: ${hostHeader}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${wsKey}\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        `User-Agent: AGY-Beautify/2.2\r\n\r\n`,
      );
    };
    if (isSecure) sock.once('secureConnect', onConnected);
    else sock.once('connect', onConnected);

    sock.on('data', chunk => {
      this._recvBuf = this._recvBuf.length ? Buffer.concat([this._recvBuf, chunk]) : Buffer.from(chunk);
      if (!this._upgraded) {
        const sep = this._recvBuf.indexOf('\r\n\r\n');
        if (sep === -1) {
          if (this._recvBuf.length > 16_384) this._fail(new Error('WebSocket handshake header too large'));
          return;
        }
        clearTimeout(handshakeTimer);
        const hdrText = this._recvBuf.subarray(0, sep).toString('utf8');
        this._recvBuf = this._recvBuf.subarray(sep + 4);
        const lines = hdrText.split('\r\n');
        const statusLine = lines[0] || '';
        if (!/^HTTP\/1\.[01]\s+101\b/i.test(statusLine)) {
          this._fail(new Error(`WebSocket upgrade failed: ${statusLine}`));
          return;
        }
        const acceptLine = lines.find(l => /^sec-websocket-accept\s*:/i.test(l));
        const acceptVal = acceptLine ? acceptLine.split(':').slice(1).join(':').trim() : '';
        if (acceptVal && acceptVal !== expectedAccept) {
          this._fail(new Error('WebSocket accept key mismatch'));
          return;
        }
        this._upgraded = true;
        this.readyState = DirectWebSocket.OPEN;
        try { this.onopen?.({}); } catch {}
      }
      this._drainFrames();
    });

    sock.on('error', err => {
      clearTimeout(handshakeTimer);
      this._fail(err);
    });

    sock.on('close', () => {
      clearTimeout(handshakeTimer);
      this._notifyClose(1006, '');
    });
  }

  _fail(err) {
    try { this.onerror?.({ error: err, message: err?.message || 'WebSocket error' }); } catch {}
    try { this._socket?.destroy(); } catch {}
    this._notifyClose(1006, err?.message || '');
  }

  _notifyClose(code = 1000, reason = '') {
    if (this._closedNotified) return;
    this._closedNotified = true;
    this.readyState = DirectWebSocket.CLOSED;
    try { this.onclose?.({ code, reason }); } catch {}
  }

  _writeFrame(opcode, payloadBuf) {
    if (!this._socket || this.readyState !== DirectWebSocket.OPEN) return;
    const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '');
    const len = payload.length;
    const mask = randomBytes(4);
    let hdr;
    if (len < 126) {
      hdr = Buffer.alloc(6);
      hdr[0] = 0x80 | (opcode & 0x0f);
      hdr[1] = 0x80 | len;
      mask.copy(hdr, 2);
    } else if (len < 65536) {
      hdr = Buffer.alloc(8);
      hdr[0] = 0x80 | (opcode & 0x0f);
      hdr[1] = 0x80 | 126;
      hdr.writeUInt16BE(len, 2);
      mask.copy(hdr, 4);
    } else {
      hdr = Buffer.alloc(14);
      hdr[0] = 0x80 | (opcode & 0x0f);
      hdr[1] = 0x80 | 127;
      hdr.writeBigUInt64BE(BigInt(len), 2);
      mask.copy(hdr, 10);
    }
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
    try {
      this._socket.write(Buffer.concat([hdr, masked]));
    } catch {}
  }

  _drainFrames() {
    while (this._recvBuf.length >= 2) {
      const b0 = this._recvBuf[0];
      const b1 = this._recvBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const isMasked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._recvBuf.length < offset + 2) return;
        payloadLen = this._recvBuf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this._recvBuf.length < offset + 8) return;
        const bigLen = this._recvBuf.readBigUInt64BE(offset);
        if (bigLen > 32_000_000n) { this._fail(new Error('WebSocket frame too large')); return; }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      let maskKey = null;
      if (isMasked) {
        if (this._recvBuf.length < offset + 4) return;
        maskKey = this._recvBuf.subarray(offset, offset + 4);
        offset += 4;
      }

      if (this._recvBuf.length < offset + payloadLen) return;
      let payload = Buffer.from(this._recvBuf.subarray(offset, offset + payloadLen));
      this._recvBuf = this._recvBuf.subarray(offset + payloadLen);

      if (maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }

      if (opcode === 0x8) {
        // Close frame
        const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const closeReason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        try { this._writeFrame(0x8, Buffer.alloc(0)); } catch {}
        try { this._socket?.end(); } catch {}
        this._notifyClose(closeCode, closeReason);
        return;
      }
      if (opcode === 0x9) {
        // Ping -> immediate Pong
        this._writeFrame(0x0a, payload);
        continue;
      }
      if (opcode === 0x0a) continue; // Pong

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this._emitData(opcode, payload);
        } else {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
        }
      } else if (opcode === 0x0 && this._fragOpcode) {
        this._fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragChunks);
          const op = this._fragOpcode;
          this._fragOpcode = 0;
          this._fragChunks = [];
          this._emitData(op, full);
        }
      }
    }
  }

  _emitData(opcode, payload) {
    try {
      if (opcode === 0x1) {
        this.onmessage?.({ data: payload.toString('utf8') });
      } else {
        const ab = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
        this.onmessage?.({ data: ab });
      }
    } catch {}
  }

  send(data) {
    if (this.readyState !== DirectWebSocket.OPEN) return;
    if (typeof data === 'string') {
      this._writeFrame(0x1, Buffer.from(data, 'utf8'));
    } else if (Buffer.isBuffer(data)) {
      this._writeFrame(0x2, data);
    } else if (data instanceof Uint8Array) {
      this._writeFrame(0x2, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    } else if (data instanceof ArrayBuffer) {
      this._writeFrame(0x2, Buffer.from(data));
    }
  }

  close(code = 1000, reason = '') {
    if (this.readyState === DirectWebSocket.CLOSED || this.readyState === DirectWebSocket.CLOSING) return;
    if (this.readyState === DirectWebSocket.OPEN) {
      const rBuf = Buffer.from(String(reason || ''), 'utf8');
      const body = Buffer.alloc(2 + rBuf.length);
      body.writeUInt16BE(code, 0);
      rBuf.copy(body, 2);
      this._writeFrame(0x8, body);
    }
    this.readyState = DirectWebSocket.CLOSING;
    try { this._socket?.end(); } catch {}
    setTimeout(() => { try { this._socket?.destroy(); } catch {} }, 500).unref?.();
    this._notifyClose(code, reason);
  }
}

// ----------------------------------------------------------------------------
// 1. Zero-Dependency Protobuf Wire Codec for Feishu pbbp2 (Frame & Header)
//    Exact wire tags verified against larksuite/node-sdk ws-client/proto-buf/pbbp2.js:
//      Header: 1:key(string), 2:value(string)
//      Frame:  1:SeqID(uint64), 2:LogID(uint64), 3:service(int32), 4:method(int32),
//              5:headers(repeated Header), 6:payloadEncoding(string),
//              7:payloadType(string), 8:payload(bytes), 9:LogIDNew(string)
// ----------------------------------------------------------------------------

export function encodeVarint(val) {
  let n = typeof val === 'bigint' ? val : BigInt(Math.trunc(Number(val) || 0));
  if (n < 0n) n = BigInt.asUintN(64, n);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}

export function decodeVarint(buf, offset = 0) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result, next: pos };
    shift += 7n;
    if (shift > 70n) throw new Error('Malformed varint');
  }
  throw new Error('Unexpected EOF reading varint');
}

function writeFieldBytes(tagByte, payloadBuf) {
  return Buffer.concat([encodeVarint(tagByte), encodeVarint(payloadBuf.length), payloadBuf]);
}

function writeFieldString(tagByte, str) {
  const b = Buffer.from(String(str ?? ''), 'utf8');
  return writeFieldBytes(tagByte, b);
}

export function encodePbbp2Header(header) {
  const parts = [];
  parts.push(writeFieldString(10, header?.key ?? ''));   // field 1, wireType 2
  parts.push(writeFieldString(18, header?.value ?? '')); // field 2, wireType 2
  return Buffer.concat(parts);
}

export function decodePbbp2Header(buf) {
  let key = '';
  let value = '';
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = decodeVarint(buf, pos);
    pos = tagRes.next;
    const tag = Number(tagRes.value);
    const fieldNo = tag >>> 3;
    const wireType = tag & 7;
    if (wireType === 2) {
      const lenRes = decodeVarint(buf, pos);
      pos = lenRes.next;
      const len = Number(lenRes.value);
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      if (fieldNo === 1) key = slice.toString('utf8');
      else if (fieldNo === 2) value = slice.toString('utf8');
    } else if (wireType === 0) {
      pos = decodeVarint(buf, pos).next;
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      break;
    }
  }
  return { key, value };
}

export function encodePbbp2Frame(frame) {
  const parts = [];
  // Required fields in pbbp2.Frame (always emitted just like official SDK)
  parts.push(Buffer.from([8]), encodeVarint(frame.SeqID ?? 0n));    // field 1, uint64
  parts.push(Buffer.from([16]), encodeVarint(frame.LogID ?? 0n));   // field 2, uint64
  parts.push(Buffer.from([24]), encodeVarint(frame.service ?? 0));  // field 3, int32
  parts.push(Buffer.from([32]), encodeVarint(frame.method ?? 0));   // field 4, int32
  if (Array.isArray(frame.headers)) {
    for (const h of frame.headers) {
      parts.push(writeFieldBytes(42, encodePbbp2Header(h)));        // field 5, repeated Header
    }
  }
  if (frame.payloadEncoding !== undefined && frame.payloadEncoding !== null) {
    parts.push(writeFieldString(50, frame.payloadEncoding));        // field 6, string
  }
  if (frame.payloadType !== undefined && frame.payloadType !== null) {
    parts.push(writeFieldString(58, frame.payloadType));            // field 7, string
  }
  if (frame.payload !== undefined && frame.payload !== null) {
    const pBuf = Buffer.isBuffer(frame.payload)
      ? frame.payload
      : (frame.payload instanceof Uint8Array ? Buffer.from(frame.payload) : Buffer.from(String(frame.payload), 'utf8'));
    parts.push(writeFieldBytes(66, pBuf));                          // field 8, bytes
  }
  if (frame.LogIDNew !== undefined && frame.LogIDNew !== null) {
    parts.push(writeFieldString(74, frame.LogIDNew));               // field 9, string
  }
  return Buffer.concat(parts);
}

export function decodePbbp2Frame(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const frame = {
    SeqID: 0n,
    LogID: 0n,
    service: 0,
    method: 0,
    headers: [],
    payloadEncoding: undefined,
    payloadType: undefined,
    payload: undefined,
    LogIDNew: undefined,
  };
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = decodeVarint(buf, pos);
    pos = tagRes.next;
    const tag = Number(tagRes.value);
    const fieldNo = tag >>> 3;
    const wireType = tag & 7;
    if (wireType === 0) {
      const vRes = decodeVarint(buf, pos);
      pos = vRes.next;
      if (fieldNo === 1) frame.SeqID = vRes.value;
      else if (fieldNo === 2) frame.LogID = vRes.value;
      else if (fieldNo === 3) frame.service = Number(BigInt.asIntN(32, vRes.value));
      else if (fieldNo === 4) frame.method = Number(BigInt.asIntN(32, vRes.value));
    } else if (wireType === 2) {
      const lenRes = decodeVarint(buf, pos);
      pos = lenRes.next;
      const len = Number(lenRes.value);
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      if (fieldNo === 5) frame.headers.push(decodePbbp2Header(slice));
      else if (fieldNo === 6) frame.payloadEncoding = slice.toString('utf8');
      else if (fieldNo === 7) frame.payloadType = slice.toString('utf8');
      else if (fieldNo === 8) frame.payload = Buffer.from(slice);
      else if (fieldNo === 9) frame.LogIDNew = slice.toString('utf8');
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      break;
    }
  }
  return frame;
}

// ----------------------------------------------------------------------------
// 2. Fragment Assembler & Message Deduplicator Helpers
// ----------------------------------------------------------------------------

export class FeishuFragmentAssembler {
  constructor(ttlMs = 60_000) {
    this.ttlMs = ttlMs;
    this.buckets = new Map();
  }

  merge({ messageId, sum, seq, data }) {
    const total = Number(sum) || 1;
    const idx = Number(seq) || 0;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || '');
    if (total <= 1 || !messageId) return buf;
    this.prune();
    let entry = this.buckets.get(messageId);
    if (!entry) {
      entry = { parts: new Array(total).fill(null), received: 0, at: Date.now() };
      this.buckets.set(messageId, entry);
    }
    if (idx >= 0 && idx < total && entry.parts[idx] === null) {
      entry.parts[idx] = buf;
      entry.received++;
      entry.at = Date.now();
    }
    if (entry.received >= total) {
      this.buckets.delete(messageId);
      return Buffer.concat(entry.parts.filter(Boolean));
    }
    return null;
  }

  prune() {
    const now = Date.now();
    for (const [k, v] of this.buckets) {
      if (now - v.at > this.ttlMs) this.buckets.delete(k);
    }
  }
}

function createDedupSet(maxSize = DEDUP_MAX) {
  const seen = new Set();
  return {
    hasOrAdd(key) {
      if (!key) return false;
      if (seen.has(key)) return true;
      seen.add(key);
      if (seen.size > maxSize) {
        const first = seen.values().next().value;
        if (first !== undefined) seen.delete(first);
      }
      return false;
    },
  };
}

function stripMentions(text) {
  return String(text || '')
    .replace(/@_user_\d+\s*/g, '')
    .replace(/^@[^\s@]+\s+/g, '')
    .trim();
}

function maskSecret(secret) {
  const s = String(secret || '').trim();
  if (!s) return '';
  if (s.length <= 6) return '••••••';
  return `${s.slice(0, 2)}••••••${s.slice(-4)}`;
}

function md5Hex(buf) {
  return createHash('md5').update(buf).digest('hex');
}

function makeReqId(prefix = 'agy') {
  return `${prefix}_${Date.now()}_${randomBytes(4).toString('hex')}`;
}

function detectWebhookKind(url) {
  const u = String(url || '').trim();
  if (!u) return 'none';
  if (/open\.(feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\//i.test(u)) return 'feishu';
  if (/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send/i.test(u)) return 'wecom';
  if (/oapi\.dingtalk\.com\/robot\/send/i.test(u)) return 'dingtalk';
  return 'generic';
}

export function buildWebhookPayload(url, title, markdown) {
  const kind = detectWebhookKind(url);
  const fullText = title ? `**${title}**\n${markdown}` : markdown;
  if (kind === 'feishu') {
    return {
      msg_type: 'interactive',
      card: {
        header: {
          title: { tag: 'plain_text', content: title || 'AGY Beautify 通知' },
          template: /告警|审批|错误|异常|告急/.test(title) ? 'orange' : 'indigo',
        },
        elements: [{ tag: 'markdown', content: markdown }],
      },
    };
  }
  if (kind === 'wecom') {
    return {
      msgtype: 'markdown',
      markdown: { content: title ? `### ${title}\n${markdown}` : markdown },
    };
  }
  if (kind === 'dingtalk') {
    return {
      msgtype: 'markdown',
      markdown: { title: title || 'AGY Beautify 通知', text: title ? `### ${title}\n${markdown}` : markdown },
    };
  }
  return { title, text: fullText, content: fullText };
}

export async function sendGroupWebhook(url, title, markdown, fetchImpl = fetch) {
  const target = String(url || '').trim();
  if (!target) return { ok: false, error: '未配置群机器人 Webhook URL' };
  const body = buildWebhookPayload(target, title, markdown);
  const res = await fetchImpl(target, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12_000),
  });
  const text = await res.text().catch(() => '');
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  const apiErr = (parsed?.errcode && parsed.errcode !== 0) || (parsed?.code && parsed.code !== 0) || (parsed?.StatusCode && parsed.StatusCode !== 0);
  if (!res.ok || apiErr) {
    return { ok: false, error: parsed?.errmsg || parsed?.msg || parsed?.StatusMessage || `HTTP ${res.status}` };
  }
  return { ok: true, kind: detectWebhookKind(target) };
}

// ----------------------------------------------------------------------------
// 3. Feishu Long-Connection Client (Zero-Dep WebSocket + REST Reply/Image)
// ----------------------------------------------------------------------------

class FeishuWsBridge {
  constructor({ onInbound, onStateChange, log, fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket }) {
    this.onInbound = onInbound;
    this.onStateChange = onStateChange;
    this.log = log;
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;

    this.appId = '';
    this.appSecret = '';
    this.domainKey = 'feishu';
    this.state = 'disconnected'; // disconnected | connecting | connected | reconnecting | error
    this.lastError = '';
    this.connectedAt = 0;
    this.lastPongAt = 0;
    this.serviceId = 0;
    this.pingIntervalMs = 120_000;

    this.ws = null;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.closed = true;
    this.assembler = new FeishuFragmentAssembler();
    this.dedup = createDedupSet();
    this.tenantToken = '';
    this.tenantTokenExpAt = 0;
  }

  get baseUrl() {
    return FEISHU_DOMAINS[this.domainKey] || FEISHU_DOMAINS.feishu;
  }

  setState(state, err = '') {
    this.state = state;
    this.lastError = err || '';
    if (state === 'connected') this.connectedAt = Date.now();
    this.onStateChange?.();
  }

  getStatus() {
    return {
      state: this.state,
      domain: this.domainKey,
      lastError: this.lastError,
      connectedAt: this.connectedAt,
      lastPongAt: this.lastPongAt,
    };
  }

  start({ appId, appSecret, domain = 'feishu' }) {
    this.stop();
    this.appId = String(appId || '').trim();
    this.appSecret = String(appSecret || '').trim();
    this.domainKey = domain === 'lark' ? 'lark' : 'feishu';
    if (!this.appId || !this.appSecret) {
      this.setState('disconnected', '请先填写飞书 App ID 与 App Secret');
      return;
    }
    this.closed = false;
    this.reconnectAttempt = 0;
    void this.connectOnce();
  }

  stop() {
    this.closed = true;
    clearTimeout(this.pingTimer);
    clearTimeout(this.reconnectTimer);
    this.pingTimer = null;
    this.reconnectTimer = null;
    if (this.ws) {
      try { this.ws.onopen = this.ws.onmessage = this.ws.onerror = this.ws.onclose = null; this.ws.close(); } catch {}
      this.ws = null;
    }
    this.setState('disconnected', '');
  }

  async connectOnce() {
    if (this.closed) return;
    this.setState(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting', '');
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/callback/ws/endpoint`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', locale: 'zh' },
        body: JSON.stringify({ AppID: this.appId, AppSecret: this.appSecret }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.code !== 0 || !data?.data?.URL) {
        throw new Error(data?.msg || `拉取长连接地址失败 (code=${data?.code ?? res.status})`);
      }
      const wsUrl = data.data.URL;
      const cfg = data.data.ClientConfig || {};
      this.pingIntervalMs = Math.max(15, Number(cfg.PingInterval) || 120) * 1000;
      try {
        const u = new URL(wsUrl);
        this.serviceId = Number(u.searchParams.get('service_id') || 0);
      } catch {
        this.serviceId = 0;
      }

      if (this.closed) return;
      const ws = new this.WebSocketImpl(wsUrl);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      ws.onopen = () => {
        if (this.closed || this.ws !== ws) return;
        this.reconnectAttempt = 0;
        this.lastPongAt = Date.now();
        this.setState('connected', '');
        this.log('feishu', `长连接已建立 (service=${this.serviceId}, ping=${Math.round(this.pingIntervalMs / 1000)}s)`);
        this.schedulePing();
      };

      ws.onmessage = ev => {
        if (this.closed || this.ws !== ws) return;
        void this.handleBinaryMessage(ev.data);
      };

      ws.onerror = () => {
        if (this.closed || this.ws !== ws) return;
        this.lastError = '飞书 WebSocket 传输异常';
      };

      ws.onclose = ev => {
        if (this.closed || this.ws !== ws) return;
        clearTimeout(this.pingTimer);
        this.ws = null;
        const reason = ev?.reason || `code=${ev?.code ?? 'unknown'}`;
        this.log('feishu', `长连接断开 (${reason})，准备重连`);
        this.scheduleReconnect(`连接断开 (${reason})`);
      };
    } catch (err) {
      const msg = err?.message || String(err);
      this.log('feishu', `连接失败: ${msg}`);
      // Fatal auth error shouldn't spin aggressively
      if (/514|403|AppID|Secret|auth/i.test(msg)) {
        this.setState('error', msg);
      } else {
        this.scheduleReconnect(msg);
      }
    }
  }

  schedulePing() {
    clearTimeout(this.pingTimer);
    if (this.closed) return;
    this.pingTimer = setTimeout(() => {
      if (this.closed || !this.ws || this.ws.readyState !== 1) return;
      try {
        const bin = encodePbbp2Frame({
          SeqID: 0n,
          LogID: 0n,
          service: this.serviceId,
          method: 0,
          headers: [{ key: 'type', value: 'ping' }],
        });
        this.ws.send(bin);
      } catch {}
      this.schedulePing();
    }, this.pingIntervalMs);
    this.pingTimer.unref?.();
  }

  scheduleReconnect(reason) {
    if (this.closed) return;
    this.reconnectAttempt++;
    const delayMs = Math.min(30_000, 3000 * Math.pow(1.6, Math.min(this.reconnectAttempt - 1, 6)));
    this.setState('reconnecting', `${reason} · ${Math.round(delayMs / 1000)}s 后重连`);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => { void this.connectOnce(); }, delayMs);
    this.reconnectTimer.unref?.();
  }

  async handleBinaryMessage(rawData) {
    let buf;
    try {
      if (Buffer.isBuffer(rawData)) buf = rawData;
      else if (rawData instanceof ArrayBuffer) buf = Buffer.from(rawData);
      else if (ArrayBuffer.isView(rawData)) buf = Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength);
      else if (rawData && typeof rawData.arrayBuffer === 'function') buf = Buffer.from(await rawData.arrayBuffer());
      else return;
    } catch { return; }

    let frame;
    try {
      frame = decodePbbp2Frame(buf);
    } catch (err) {
      this.log('feishu', `解码帧失败: ${err.message}`);
      return;
    }

    const hMap = Object.fromEntries((frame.headers || []).map(h => [h.key, h.value]));
    if (frame.method === 0) {
      // Control frame
      if (hMap.type === 'pong') {
        this.lastPongAt = Date.now();
        if (frame.payload?.length) {
          try {
            const cfg = JSON.parse(frame.payload.toString('utf8'));
            if (cfg.PingInterval) this.pingIntervalMs = Math.max(15, Number(cfg.PingInterval)) * 1000;
          } catch {}
        }
      }
      return;
    }

    if (frame.method !== 1 || hMap.type !== 'event') return;

    const merged = this.assembler.merge({
      messageId: hMap.message_id,
      sum: hMap.sum,
      seq: hMap.seq,
      data: frame.payload,
    });
    if (!merged) return;

    // Immediately ACK within 3s window so Feishu never retries delivery!
    const t0 = Date.now();
    try {
      if (this.ws && this.ws.readyState === 1) {
        const ackBin = encodePbbp2Frame({
          ...frame,
          headers: [...(frame.headers || []), { key: 'biz_rt', value: String(Date.now() - t0) }],
          payload: Buffer.from(JSON.stringify({ code: 200 }), 'utf8'),
        });
        this.ws.send(ackBin);
      }
    } catch {}

    let evt;
    try {
      evt = JSON.parse(merged.toString('utf8'));
    } catch {
      return;
    }
    const eventType = evt?.header?.event_type || '';
    if (eventType !== 'im.message.receive_v1') return;

    const msg = evt?.event?.message;
    const sender = evt?.event?.sender;
    if (!msg || sender?.sender_type === 'app') return;

    const msgId = msg.message_id || evt?.header?.event_id;
    if (this.dedup.hasOrAdd(msgId)) return;

    const userId = sender?.sender_id?.open_id || sender?.sender_id?.user_id || '';
    const chatId = msg.chat_id || '';
    const chatType = msg.chat_type === 'p2p' ? 'single' : 'group';

    let text = '';
    try {
      const contentObj = JSON.parse(msg.content || '{}');
      if (msg.message_type === 'text') {
        text = stripMentions(contentObj.text || '');
      } else if (msg.message_type === 'post') {
        const blocks = contentObj.content || contentObj.zh_cn?.content || [];
        text = stripMentions(blocks.flat().map(n => n?.text || '').join(' '));
      }
    } catch {
      text = stripMentions(msg.content || '');
    }
    if (!text) return;

    await this.onInbound?.({
      platform: 'feishu',
      msgId,
      userId,
      chatId,
      chatType,
      text,
      reply: async (replyText, { title = '', imageJpeg = null } = {}) => {
        if (replyText) await this.sendMarkdown(chatId, replyText, { title, receiveIdType: 'chat_id' });
        if (imageJpeg) await this.sendImage(chatId, imageJpeg, 'chat_id');
      },
    });
  }

  async getTenantAccessToken() {
    if (this.tenantToken && Date.now() < this.tenantTokenExpAt) return this.tenantToken;
    const res = await this.fetchImpl(`${this.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
      signal: AbortSignal.timeout(12_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.code !== 0 || !data.tenant_access_token) {
      throw new Error(data?.msg || `获取飞书 tenant_access_token 失败 (${res.status})`);
    }
    this.tenantToken = data.tenant_access_token;
    const expireSec = Math.max(60, Number(data.expire) || 7200);
    this.tenantTokenExpAt = Date.now() + (expireSec - 300) * 1000;
    return this.tenantToken;
  }

  async sendMarkdown(receiveId, markdown, { title = 'AGY Beautify', receiveIdType = '' } = {}) {
    if (!receiveId || !this.appId || !this.appSecret) return { ok: false, error: '未配置飞书会话或凭据' };
    const effectiveIdType = receiveIdType || (String(receiveId).startsWith('ou_') ? 'open_id' : 'chat_id');
    const token = await this.getTenantAccessToken();
    const cardObj = {
      config: { wide_screen_mode: true },
      header: {
        title: { tag: 'plain_text', content: title || 'AGY Beautify' },
        template: /审批|告警|异常|中止/.test(title) ? 'orange' : 'indigo',
      },
      elements: [{ tag: 'markdown', content: String(markdown || '').slice(0, 12_000) }],
    };
    const res = await this.fetchImpl(
      `${this.baseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(effectiveIdType)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          receive_id: receiveId,
          msg_type: 'interactive',
          content: JSON.stringify(cardObj),
        }),
        signal: AbortSignal.timeout(12_000),
      },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.code !== 0) {
      // Fallback to plain text if card fails
      const fb = await this.fetchImpl(
        `${this.baseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(effectiveIdType)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({
            receive_id: receiveId,
            msg_type: 'text',
            content: JSON.stringify({ text: `${title ? `[${title}]\n` : ''}${markdown}`.slice(0, 4000) }),
          }),
          signal: AbortSignal.timeout(12_000),
        },
      );
      const fbData = await fb.json().catch(() => ({}));
      if (!fb.ok || fbData.code !== 0) {
        return { ok: false, error: fbData?.msg || data?.msg || `HTTP ${res.status}` };
      }
    }
    return { ok: true };
  }

  async sendImage(receiveId, imageBuf, receiveIdType = '') {
    if (!receiveId || !imageBuf?.length) return { ok: false, error: '无图片数据' };
    const effectiveIdType = receiveIdType || (String(receiveId).startsWith('ou_') ? 'open_id' : 'chat_id');
    const token = await this.getTenantAccessToken();
    const boundary = `----AgyBeautify${randomBytes(8).toString('hex')}`;
    const head1 = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="image_type"\r\n\r\nmessage\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="antigravity.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`,
      'utf8',
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const multipartBody = Buffer.concat([head1, imageBuf, tail]);

    const up = await this.fetchImpl(`${this.baseUrl}/open-apis/im/v1/images`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      body: multipartBody,
      signal: AbortSignal.timeout(20_000),
    });
    const upData = await up.json().catch(() => ({}));
    const imageKey = upData?.data?.image_key;
    if (!up.ok || upData.code !== 0 || !imageKey) {
      return { ok: false, error: upData?.msg || `图片上传失败 (${up.status})` };
    }
    const res = await this.fetchImpl(
      `${this.baseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(effectiveIdType)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          receive_id: receiveId,
          msg_type: 'image',
          content: JSON.stringify({ image_key: imageKey }),
        }),
        signal: AbortSignal.timeout(12_000),
      },
    );
    const d = await res.json().catch(() => ({}));
    return { ok: res.ok && d.code === 0, error: d?.msg || '' };
  }
}

// ----------------------------------------------------------------------------
// 4. WeCom Smart Robot Long-Connection Client (wss://openws.work.weixin.qq.com)
//    Exact frame spec verified against WecomTeam/aibot-node-sdk
// ----------------------------------------------------------------------------

class WeComAiBotBridge {
  constructor({ onInbound, onStateChange, log, WebSocketImpl = globalThis.WebSocket }) {
    this.onInbound = onInbound;
    this.onStateChange = onStateChange;
    this.log = log;
    this.WebSocketImpl = WebSocketImpl;

    this.botId = '';
    this.secret = '';
    this.wsUrl = WECOM_DEFAULT_WS_URL;
    this.state = 'disconnected';
    this.lastError = '';
    this.connectedAt = 0;
    this.lastPongAt = 0;

    this.ws = null;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.closed = true;
    this.subReqId = '';
    this.dedup = createDedupSet();
    this.pendingAcks = new Map(); // req_id -> { resolve, timer }
  }

  setState(state, err = '') {
    this.state = state;
    this.lastError = err || '';
    if (state === 'connected') this.connectedAt = Date.now();
    this.onStateChange?.();
  }

  getStatus() {
    return {
      state: this.state,
      wsUrl: this.wsUrl,
      lastError: this.lastError,
      connectedAt: this.connectedAt,
      lastPongAt: this.lastPongAt,
    };
  }

  start({ botId, secret, wsUrl = WECOM_DEFAULT_WS_URL }) {
    this.stop();
    this.botId = String(botId || '').trim();
    this.secret = String(secret || '').trim();
    this.wsUrl = String(wsUrl || WECOM_DEFAULT_WS_URL).trim() || WECOM_DEFAULT_WS_URL;
    if (!this.botId || !this.secret) {
      this.setState('disconnected', '请先填写企业微信智能机器人 Bot ID 与 Secret');
      return;
    }
    this.closed = false;
    this.reconnectAttempt = 0;
    this.connectOnce();
  }

  stop() {
    this.closed = true;
    clearInterval(this.pingTimer);
    clearTimeout(this.reconnectTimer);
    this.pingTimer = null;
    this.reconnectTimer = null;
    for (const [, p] of this.pendingAcks) {
      clearTimeout(p.timer);
      p.resolve({ errcode: -1, errmsg: 'closed' });
    }
    this.pendingAcks.clear();
    if (this.ws) {
      try { this.ws.onopen = this.ws.onmessage = this.ws.onerror = this.ws.onclose = null; this.ws.close(); } catch {}
      this.ws = null;
    }
    this.setState('disconnected', '');
  }

  connectOnce() {
    if (this.closed) return;
    this.setState(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting', '');
    try {
      const ws = new this.WebSocketImpl(this.wsUrl);
      this.ws = ws;

      ws.onopen = () => {
        if (this.closed || this.ws !== ws) return;
        this.subReqId = makeReqId('aibot_subscribe');
        this.sendRaw({
          cmd: 'aibot_subscribe',
          headers: { req_id: this.subReqId },
          body: { bot_id: this.botId, secret: this.secret },
        });
      };

      ws.onmessage = ev => {
        if (this.closed || this.ws !== ws) return;
        const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
        void this.handleJsonFrame(text);
      };

      ws.onerror = () => {
        if (this.closed || this.ws !== ws) return;
        this.lastError = '企业微信智能机器人 WebSocket 传输异常';
      };

      ws.onclose = ev => {
        if (this.closed || this.ws !== ws) return;
        clearInterval(this.pingTimer);
        this.pingTimer = null;
        this.ws = null;
        const reason = ev?.reason || `code=${ev?.code ?? 'unknown'}`;
        this.log('wecom', `长连接断开 (${reason})`);
        if (this.state !== 'error') {
          this.scheduleReconnect(`连接断开 (${reason})`);
        }
      };
    } catch (err) {
      this.scheduleReconnect(err?.message || String(err));
    }
  }

  sendRaw(obj) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  sendWithAck(frame, timeoutMs = 10_000) {
    return new Promise(resolve => {
      const reqId = frame?.headers?.req_id;
      if (!this.sendRaw(frame)) {
        resolve({ errcode: -1, errmsg: 'WebSocket 未连接' });
        return;
      }
      if (!reqId) {
        resolve({ errcode: 0, errmsg: 'ok' });
        return;
      }
      const timer = setTimeout(() => {
        this.pendingAcks.delete(reqId);
        resolve({ errcode: -2, errmsg: '回执超时' });
      }, timeoutMs);
      timer.unref?.();
      this.pendingAcks.set(reqId, { resolve, timer });
    });
  }

  startHeartbeat() {
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.closed || !this.ws || this.ws.readyState !== 1) return;
      this.sendRaw({ cmd: 'ping', headers: { req_id: makeReqId('ping') } });
    }, 30_000);
    this.pingTimer.unref?.();
  }

  scheduleReconnect(reason) {
    if (this.closed) return;
    this.reconnectAttempt++;
    const delayMs = Math.min(30_000, 3000 * Math.pow(1.6, Math.min(this.reconnectAttempt - 1, 6)));
    this.setState('reconnecting', `${reason} · ${Math.round(delayMs / 1000)}s 后重连`);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => { this.connectOnce(); }, delayMs);
    this.reconnectTimer.unref?.();
  }

  async handleJsonFrame(rawText) {
    let frame;
    try { frame = JSON.parse(rawText); } catch { return; }
    const reqId = frame?.headers?.req_id || '';

    // 1. Auth response
    if (reqId && reqId === this.subReqId) {
      if (Number(frame.errcode) === 0) {
        this.reconnectAttempt = 0;
        this.lastPongAt = Date.now();
        this.setState('connected', '');
        this.log('wecom', '企业微信智能机器人鉴权订阅成功');
        this.startHeartbeat();
      } else {
        const err = `认证失败 (errcode=${frame.errcode}: ${frame.errmsg || '请检查 Bot ID / Secret'})`;
        this.log('wecom', err);
        this.setState('error', err);
        try { this.ws?.close(); } catch {}
      }
      return;
    }

    // 2. Heartbeat pong (server omits cmd, matches ping_ req_id prefix)
    if (!frame.cmd && reqId.startsWith('ping_')) {
      this.lastPongAt = Date.now();
      return;
    }

    // 3. Pending command ACK
    if (!frame.cmd && reqId && this.pendingAcks.has(reqId)) {
      const p = this.pendingAcks.get(reqId);
      this.pendingAcks.delete(reqId);
      clearTimeout(p.timer);
      p.resolve(frame);
      return;
    }

    // 4. Event callbacks (e.g. disconnected_event when another client kicks us)
    if (frame.cmd === 'aibot_event_callback') {
      const evType = frame?.body?.event?.eventtype || frame?.body?.event_type || '';
      if (evType === 'disconnected_event') {
        this.log('wecom', '检测到同 Bot ID 在其他端上线，当前连接被服务端断开');
        this.setState('error', '同 Bot ID 已在另一处建立连接（企微智能机器人仅允许单连接）');
        this.closed = true;
      } else if (evType === 'enter_chat' && reqId) {
        this.sendRaw({
          cmd: 'aibot_respond_welcome_msg',
          headers: { req_id: reqId },
          body: {
            msgtype: 'text',
            text: { content: '你好！已连接 AGY Beautify 远程桥接。发送 /help 查看全部遥控指令，首次使用请发送侧边栏显示的 6 位配对码完成绑定。' },
          },
        });
      }
      return;
    }

    // 5. Inbound message callback
    if (frame.cmd !== 'aibot_msg_callback') return;
    const body = frame.body || {};
    const msgId = body.msgid || reqId;
    if (this.dedup.hasOrAdd(msgId)) return;

    const userId = body.from?.userid || '';
    const chatType = body.chattype === 'group' ? 'group' : 'single';
    const chatId = chatType === 'group' ? (body.chatid || userId) : userId;

    let text = '';
    if (body.msgtype === 'text') {
      text = stripMentions(body.text?.content || '');
    } else if (body.msgtype === 'voice') {
      text = stripMentions(body.voice?.content || '');
    } else if (body.msgtype === 'mixed' && Array.isArray(body.mixed?.msg_item)) {
      text = stripMentions(body.mixed.msg_item.filter(x => x?.msgtype === 'text').map(x => x.text?.content || '').join(' '));
    }
    if (!text) return;

    const streamId = makeReqId('stream');
    await this.onInbound?.({
      platform: 'wecom',
      msgId,
      userId,
      chatId,
      chatType,
      text,
      reply: async (replyText, { title = '', imageJpeg = null } = {}) => {
        const md = title ? `### ${title}\n${replyText}` : replyText;
        const streamBody = {
          id: streamId,
          finish: true,
          content: String(md || '').slice(0, 18_000),
        };
        if (imageJpeg?.length) {
          streamBody.msg_item = [{
            msgtype: 'image',
            image: {
              base64: imageJpeg.toString('base64'),
              md5: md5Hex(imageJpeg),
            },
          }];
        }
        const ack = await this.sendWithAck({
          cmd: 'aibot_respond_msg',
          headers: { req_id: reqId },
          body: { msgtype: 'stream', stream: streamBody },
        });
        if (ack && Number(ack.errcode) !== 0 && chatId) {
          await this.sendProactive(chatId, md);
        }
      },
    });
  }

  async sendProactive(chatid, markdown, title = '') {
    if (!chatid) return { ok: false, error: '未绑定企业微信接收会话（请先发配对码）' };
    if (this.state !== 'connected') return { ok: false, error: '企业微信智能机器人未在线' };
    const content = (title ? `### ${title}\n${markdown}` : markdown).slice(0, 18_000);
    const ack = await this.sendWithAck({
      cmd: 'aibot_send_msg',
      headers: { req_id: makeReqId('aibot_send_msg') },
      body: {
        chatid,
        msgtype: 'markdown',
        markdown: { content },
      },
    });
    return { ok: Number(ack?.errcode) === 0, error: ack?.errmsg || '' };
  }
}

// ----------------------------------------------------------------------------
// 5. Unified IM Remote Bridge Manager (Secrets, Pairing, Command Router, Push)
// ----------------------------------------------------------------------------

export function createImBridgeManager({
  configDir,
  getSettings,
  updateSettings,
  getActiveTarget,
  getRemoteRuntime,
  onChanged,
  fetchImpl = createDomesticFetch(),
  WebSocketImpl = DirectWebSocket,
} = {}) {
  const secretsFile = join(configDir, 'im-secrets.json');
  const bindingsFile = join(configDir, 'im-bindings.json');

  let secrets = { feishuAppSecret: '', wecomBotSecret: '', webhookUrl: '' };
  let bindings = {
    feishu: { allowedUserIds: [], pushChatId: '', pinnedConvId: '' },
    wecom: { allowedUserIds: [], pushChatId: '', pinnedConvId: '' },
  };
  let pairCode = '';
  let pairExpiresAt = 0;
  let autoClaimUntil = { feishu: 0, wecom: 0 };
  let qrSession = null; // { id, platform, status, qrUrl, qrSvg, qrPageUrl, userCode, chatUrl, chatQrSvg, message, expiresAt, startedAt }
  let qrPollTimer = null;
  let qrSeq = 0;
  let cachedChatQrAppId = '';
  let cachedChatQrSvg = '';
  const lastListedConvs = new Map();
  const pendingNewConv = new Map();
  const recentTurnNotified = new Map();
  let logs = [];
  let lastApprovalNotifiedAt = 0;
  let configSig = '';

  const formatConvBadge = ({ convId = '', title = '', workspace = '' } = {}) => {
    const t = String(title || '').trim() || (convId ? `会话 ${String(convId).slice(0, 8)}` : '当前对话');
    const ws = String(workspace || '').trim();
    const sid = convId ? String(convId).slice(0, 8) : '';
    const extra = [ws, sid ? `\`${sid}\`` : ''].filter(Boolean).join(' · ');
    return extra ? `**${t}**（${extra}）` : `**${t}**`;
  };

  const addLog = (source, text) => {
    logs.unshift({ at: Date.now(), source, text: String(text || '').slice(0, 260) });
    if (logs.length > MAX_LOG_ENTRIES) logs = logs.slice(0, MAX_LOG_ENTRIES);
    onChanged?.();
  };

  const loadFiles = () => {
    try {
      if (existsSync(secretsFile)) {
        const s = JSON.parse(readFileSync(secretsFile, 'utf8'));
        secrets = {
          feishuAppSecret: String(s?.feishuAppSecret || '').trim(),
          wecomBotSecret: String(s?.wecomBotSecret || '').trim(),
          webhookUrl: String(s?.webhookUrl || '').trim(),
        };
      }
    } catch {}
    try {
      if (existsSync(bindingsFile)) {
        const b = JSON.parse(readFileSync(bindingsFile, 'utf8'));
        bindings = {
          feishu: {
            allowedUserIds: Array.isArray(b?.feishu?.allowedUserIds) ? b.feishu.allowedUserIds.filter(Boolean) : [],
            pushChatId: String(b?.feishu?.pushChatId || '').trim(),
            pinnedConvId: String(b?.feishu?.pinnedConvId || '').trim(),
          },
          wecom: {
            allowedUserIds: Array.isArray(b?.wecom?.allowedUserIds) ? b.wecom.allowedUserIds.filter(Boolean) : [],
            pushChatId: String(b?.wecom?.pushChatId || '').trim(),
            pinnedConvId: String(b?.wecom?.pinnedConvId || '').trim(),
          },
        };
      }
    } catch {}
  };

  const saveSecrets = () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(secretsFile, JSON.stringify(secrets, null, 2), { encoding: 'utf8', mode: 0o600 });
  };

  const saveBindings = () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(bindingsFile, JSON.stringify(bindings, null, 2), { encoding: 'utf8', mode: 0o600 });
  };

  loadFiles();

  const feishu = new FeishuWsBridge({
    onInbound: msg => handleInboundMessage(msg),
    onStateChange: () => onChanged?.(),
    log: addLog,
    fetchImpl,
    WebSocketImpl,
  });

  const wecom = new WeComAiBotBridge({
    onInbound: msg => handleInboundMessage(msg),
    onStateChange: () => onChanged?.(),
    log: addLog,
    WebSocketImpl,
  });

  function generatePairingCode() {
    pairCode = String(100000 + (randomBytes(4).readUInt32BE(0) % 900000));
    pairExpiresAt = Date.now() + PAIR_TTL_MS;
    addLog('pair', `已生成 6 位配对码 (${pairCode})，10 分钟内有效`);
    onChanged?.();
    return { code: pairCode, expiresAt: pairExpiresAt };
  }

  function buildFeishuBotAppLink(appId, domain = 'feishu') {
    const clean = String(appId || '').trim();
    if (!clean) return { chatUrl: '', chatQrSvg: '' };
    const host = domain === 'lark' ? 'applink.larksuite.com' : 'applink.feishu.cn';
    const chatUrl = `https://${host}/client/bot/open?appId=${encodeURIComponent(clean)}`;
    const cacheKey = `${host}:${clean}`;
    if (cachedChatQrAppId !== cacheKey) {
      cachedChatQrAppId = cacheKey;
      try { cachedChatQrSvg = renderQrSvg(chatUrl, { pxSize: 164, quietZone: 3 }); } catch { cachedChatQrSvg = ''; }
    }
    return { chatUrl, chatQrSvg: cachedChatQrSvg };
  }

  function cancelQrOnboarding({ keepState = false } = {}) {
    qrSeq++;
    if (qrPollTimer) {
      clearTimeout(qrPollTimer);
      qrPollTimer = null;
    }
    if (!keepState) {
      qrSession = null;
      onChanged?.();
    }
  }

  async function startQrOnboarding(platform, { domain = 'feishu', pollIntervalMs = 0 } = {}) {
    const plat = platform === 'wecom' ? 'wecom' : 'feishu';
    cancelQrOnboarding({ keepState: true });
    const mySeq = ++qrSeq;

    if (plat === 'feishu') {
      let currentDomain = domain === 'lark' ? 'lark' : 'feishu';
      let baseUrl = FEISHU_ACCOUNTS_DOMAINS[currentDomain] || FEISHU_ACCOUNTS_DOMAINS.feishu;
      qrSession = {
        id: mySeq,
        platform: 'feishu',
        status: 'loading',
        qrUrl: '',
        qrSvg: '',
        qrPageUrl: '',
        userCode: '',
        chatUrl: '',
        chatQrSvg: '',
        message: '正在向飞书开放平台申请扫码授权二维码...',
        startedAt: Date.now(),
        expiresAt: Date.now() + 300_000,
      };
      onChanged?.();

      try {
        const initRes = await fetchImpl(`${baseUrl}/oauth/v1/app/registration`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ action: 'init' }).toString(),
          signal: AbortSignal.timeout(12_000),
        });
        const initData = await initRes.json().catch(() => ({}));
        if (!initRes.ok || !Array.isArray(initData?.supported_auth_methods) || !initData.supported_auth_methods.includes('client_secret')) {
          throw new Error(initData?.error_description || initData?.msg || '飞书扫码注册接口暂不可用');
        }

        const beginRes = await fetchImpl(`${baseUrl}/oauth/v1/app/registration`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            action: 'begin',
            archetype: 'PersonalAgent',
            auth_method: 'client_secret',
            request_user_info: 'open_id',
          }).toString(),
          signal: AbortSignal.timeout(12_000),
        });
        const beginData = await beginRes.json().catch(() => ({}));
        if (!beginRes.ok || !beginData?.device_code || !beginData?.verification_uri_complete) {
          throw new Error(beginData?.error_description || beginData?.msg || '获取飞书扫码二维码失败');
        }
        if (mySeq !== qrSeq) return { ok: false, error: '已取消' };

        const qrUrlObj = new URL(beginData.verification_uri_complete);
        qrUrlObj.searchParams.set('from', 'onboard');
        const qrUrl = qrUrlObj.toString();
        const qrSvg = renderQrSvg(qrUrl, { pxSize: 196, quietZone: 4 });
        const ttlSec = Math.min(900, Math.max(60, Number(beginData.expires_in) || 300));
        let intervalMs = pollIntervalMs > 0 ? pollIntervalMs : Math.max(2000, (Number(beginData.interval) || 5) * 1000);
        const deviceCode = String(beginData.device_code);

        qrSession = {
          id: mySeq,
          platform: 'feishu',
          status: 'waiting',
          qrUrl,
          qrSvg,
          qrPageUrl: qrUrl,
          userCode: String(beginData.user_code || ''),
          chatUrl: '',
          chatQrSvg: '',
          message: '请用手机飞书「扫一扫」扫描上方二维码，并在手机上确认创建/绑定个人机器人',
          startedAt: Date.now(),
          expiresAt: Date.now() + ttlSec * 1000,
        };
        addLog('feishu', '已生成飞书扫码一键绑定二维码，等待手机确认...');
        onChanged?.();

        const schedulePoll = (delay) => {
          qrPollTimer = setTimeout(async () => {
            if (mySeq !== qrSeq || !qrSession) return;
            if (Date.now() > qrSession.expiresAt) {
              qrSession = { ...qrSession, status: 'expired', message: '二维码已过期，请重新点击「飞书扫码一键绑定」' };
              onChanged?.();
              return;
            }
            try {
              const pRes = await fetchImpl(`${baseUrl}/oauth/v1/app/registration`, {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ action: 'poll', device_code: deviceCode }).toString(),
                signal: AbortSignal.timeout(12_000),
              });
              const pData = await pRes.json().catch(() => ({}));
              if (mySeq !== qrSeq) return;

              if (pData?.user_info?.tenant_brand === 'lark' && currentDomain !== 'lark') {
                currentDomain = 'lark';
                baseUrl = FEISHU_ACCOUNTS_DOMAINS.lark;
                addLog('feishu', '检测到国际版 Lark 租户，自动切换 Lark 域名继续轮询...');
                schedulePoll(500);
                return;
              }

              if (pData?.client_id && pData?.client_secret) {
                const appId = String(pData.client_id).trim();
                const appSecret = String(pData.client_secret).trim();
                const openId = String(pData.user_info?.open_id || '').trim();
                const nextSettings = updateSettings?.({
                  imBridgeEnabled: true,
                  imFeishuEnabled: true,
                  imFeishuAppId: appId,
                  imFeishuDomain: currentDomain,
                }) || {
                  ...(getSettings?.() || {}),
                  imBridgeEnabled: true,
                  imFeishuEnabled: true,
                  imFeishuAppId: appId,
                  imFeishuDomain: currentDomain,
                };
                secrets.feishuAppSecret = appSecret;
                saveSecrets();
                if (openId) {
                  if (!bindings.feishu.allowedUserIds.includes(openId)) bindings.feishu.allowedUserIds.push(openId);
                  if (!bindings.feishu.pushChatId) bindings.feishu.pushChatId = openId;
                  saveBindings();
                }
                syncFromSettings(nextSettings, { force: true });
                const { chatUrl, chatQrSvg } = buildFeishuBotAppLink(appId, currentDomain);
                qrSession = {
                  ...qrSession,
                  status: 'success',
                  chatUrl,
                  chatQrSvg,
                  message: openId
                    ? '✅ 飞书扫码绑定成功！已自动连线并绑定你的本人账号，扫码下方二维码即可直接和机器人对话。'
                    : '✅ 飞书扫码绑定成功！机器人已自动连线，请生成 6 位配对码或给机器人发消息确认身份。',
                };
                addLog('feishu', `扫码一键绑定成功！App ID=${appId}${openId ? ' · 已自动绑定本人账号' : ''}`);
                onChanged?.();
                return;
              }

              const errCode = String(pData?.error || '');
              if (errCode === 'slow_down') {
                intervalMs += 5000;
                schedulePoll(intervalMs);
                return;
              }
              if (errCode === 'access_denied') {
                qrSession = { ...qrSession, status: 'error', message: '手机端取消了本次授权，请重新点击扫码绑定' };
                onChanged?.();
                return;
              }
              if (errCode === 'expired_token') {
                qrSession = { ...qrSession, status: 'expired', message: '二维码已失效，请重新点击扫码绑定' };
                onChanged?.();
                return;
              }
              schedulePoll(intervalMs);
            } catch {
              schedulePoll(intervalMs);
            }
          }, delay);
          qrPollTimer.unref?.();
        };
        schedulePoll(intervalMs);
        return { ok: true, imBridge: getSnapshot() };
      } catch (err) {
        qrSession = {
          ...qrSession,
          status: 'error',
          message: `获取飞书二维码失败：${err.message}`,
        };
        addLog('feishu', `获取飞书扫码二维码失败: ${err.message}`);
        onChanged?.();
        return { ok: false, error: err.message, imBridge: getSnapshot() };
      }
    }

    // WeCom Smart Robot official QR code onboarding (https://work.weixin.qq.com/ai/qc/generate)
    qrSession = {
      id: mySeq,
      platform: 'wecom',
      status: 'loading',
      qrUrl: '',
      qrSvg: '',
      qrPageUrl: '',
      userCode: '',
      chatUrl: '',
      chatQrSvg: '',
      message: '正在向企业微信申请智能机器人扫码绑定二维码...',
      startedAt: Date.now(),
      expiresAt: Date.now() + 300_000,
    };
    onChanged?.();

    try {
      const platCode = osPlatform() === 'darwin' ? 1 : osPlatform() === 'win32' ? 2 : osPlatform() === 'linux' ? 3 : 0;
      const genUrl = `${WECOM_QR_GENERATE_BASE}?source=wecom-cli&plat=${platCode}`;
      const genRes = await fetchImpl(genUrl, { signal: AbortSignal.timeout(12_000) });
      const genData = await genRes.json().catch(() => ({}));
      const scode = String(genData?.data?.scode || '').trim();
      const authUrl = String(genData?.data?.auth_url || '').trim();
      if (!genRes.ok || !scode || !authUrl) {
        throw new Error(genData?.errmsg || `企业微信二维码申请失败 (${genRes.status})`);
      }
      if (mySeq !== qrSeq) return { ok: false, error: '已取消' };

      const qrSvg = renderQrSvg(authUrl, { pxSize: 196, quietZone: 4 });
      const qrPageUrl = `${WECOM_QR_PAGE_BASE}?source=wecom-cli&scode=${encodeURIComponent(scode)}`;
      const intervalMs = pollIntervalMs > 0 ? pollIntervalMs : 3000;

      qrSession = {
        id: mySeq,
        platform: 'wecom',
        status: 'waiting',
        qrUrl: authUrl,
        qrSvg,
        qrPageUrl,
        userCode: '',
        chatUrl: '',
        chatQrSvg: '',
        message: '请用手机企业微信「扫一扫」扫描上方二维码，确认一键创建/绑定智能机器人',
        startedAt: Date.now(),
        expiresAt: Date.now() + 300_000,
      };
      addLog('wecom', '已生成企业微信智能机器人扫码二维码，等待手机确认...');
      onChanged?.();

      const scheduleWecomPoll = (delay) => {
        qrPollTimer = setTimeout(async () => {
          if (mySeq !== qrSeq || !qrSession) return;
          if (Date.now() > qrSession.expiresAt) {
            qrSession = { ...qrSession, status: 'expired', message: '二维码已超时（5 分钟），请重新点击「企微扫码一键绑定」' };
            onChanged?.();
            return;
          }
          try {
            const qRes = await fetchImpl(`${WECOM_QR_QUERY_BASE}?scode=${encodeURIComponent(scode)}`, {
              signal: AbortSignal.timeout(10_000),
            });
            const qData = await qRes.json().catch(() => ({}));
            if (mySeq !== qrSeq) return;
            const st = String(qData?.data?.status || '');
            if (st === 'success') {
              const botId = String(qData?.data?.bot_info?.botid || '').trim();
              const botSecret = String(qData?.data?.bot_info?.secret || '').trim();
              if (!botId || !botSecret) {
                qrSession = { ...qrSession, status: 'error', message: '扫码成功但未返回 Bot ID / Secret，请重试' };
                onChanged?.();
                return;
              }
              const nextSettings = updateSettings?.({
                imBridgeEnabled: true,
                imWecomEnabled: true,
                imWecomBotId: botId,
              }) || {
                ...(getSettings?.() || {}),
                imBridgeEnabled: true,
                imWecomEnabled: true,
                imWecomBotId: botId,
              };
              secrets.wecomBotSecret = botSecret;
              saveSecrets();
              if (!bindings.wecom.allowedUserIds.length) {
                autoClaimUntil.wecom = Date.now() + WECOM_AUTO_CLAIM_TTL_MS;
              }
              syncFromSettings(nextSettings, { force: true });
              qrSession = {
                ...qrSession,
                status: 'success',
                message: bindings.wecom.allowedUserIds.length
                  ? '✅ 企业微信智能机器人已创建并自动连线！直接发消息即可遥控。'
                  : '✅ 企业微信智能机器人已创建并自动连线！请在 5 分钟内打开企微给它发第一条消息（如“你好”），即可自动认主绑定。',
              };
              addLog('wecom', `扫码一键绑定成功！Bot ID=${botId} · 已开启 5 分钟首次对话自动认主窗口`);
              onChanged?.();
              return;
            }
            if (st === 'expired' || st === 'cancel') {
              qrSession = { ...qrSession, status: 'expired', message: '扫码已取消或过期，请重新点击绑定' };
              onChanged?.();
              return;
            }
            scheduleWecomPoll(intervalMs);
          } catch {
            scheduleWecomPoll(intervalMs);
          }
        }, delay);
        qrPollTimer.unref?.();
      };
      scheduleWecomPoll(intervalMs);
      return { ok: true, imBridge: getSnapshot() };
    } catch (err) {
      qrSession = {
        ...qrSession,
        status: 'error',
        message: `获取企业微信二维码失败：${err.message}`,
      };
      addLog('wecom', `获取企业微信扫码二维码失败: ${err.message}`);
      onChanged?.();
      return { ok: false, error: err.message, imBridge: getSnapshot() };
    }
  }

  function clearBindings(platform = 'all') {
    if (platform === 'feishu' || platform === 'all') {
      bindings.feishu = { allowedUserIds: [], pushChatId: '', pinnedConvId: '' };
      autoClaimUntil.feishu = 0;
      pendingNewConv.delete('feishu');
    }
    if (platform === 'wecom' || platform === 'all') {
      bindings.wecom = { allowedUserIds: [], pushChatId: '', pinnedConvId: '' };
      autoClaimUntil.wecom = 0;
      pendingNewConv.delete('wecom');
    }
    saveBindings();
    addLog('pair', `已清空 ${platform === 'all' ? '全部' : platform} 绑定白名单`);
    onChanged?.();
  }

  function setPinnedConversation(platform = 'all', convId = '') {
    const cid = String(convId || '').trim();
    if (platform === 'feishu' || platform === 'all') {
      bindings.feishu.pinnedConvId = cid;
      pendingNewConv.delete('feishu');
    }
    if (platform === 'wecom' || platform === 'all') {
      bindings.wecom.pinnedConvId = cid;
      pendingNewConv.delete('wecom');
    }
    saveBindings();
    addLog(platform === 'all' ? 'route' : platform, cid ? `已后台静默锁定对话 ${cid.slice(0, 8)}` : '已取消后台锁定，恢复跟随桌面当前对话');
    onChanged?.();
  }

  function updateSecrets(patch = {}) {
    if (typeof patch.feishuAppSecret === 'string') secrets.feishuAppSecret = patch.feishuAppSecret.trim();
    if (typeof patch.wecomBotSecret === 'string') secrets.wecomBotSecret = patch.wecomBotSecret.trim();
    if (typeof patch.webhookUrl === 'string') secrets.webhookUrl = patch.webhookUrl.trim();
    saveSecrets();
    syncFromSettings(getSettings?.() || {}, { force: true });
    onChanged?.();
    return getSnapshot();
  }

  function syncFromSettings(s = {}, { force = false } = {}) {
    const modOn = Boolean(s.imBridgeEnabled);
    const fOn = modOn && Boolean(s.imFeishuEnabled) && Boolean(String(s.imFeishuAppId || '').trim()) && Boolean(secrets.feishuAppSecret);
    const wOn = modOn && Boolean(s.imWecomEnabled) && Boolean(String(s.imWecomBotId || '').trim()) && Boolean(secrets.wecomBotSecret);
    const nextSig = JSON.stringify({
      fOn,
      fId: s.imFeishuAppId || '',
      fSec: secrets.feishuAppSecret ? md5Hex(Buffer.from(secrets.feishuAppSecret)) : '',
      fDom: s.imFeishuDomain || 'feishu',
      wOn,
      wId: s.imWecomBotId || '',
      wSec: secrets.wecomBotSecret ? md5Hex(Buffer.from(secrets.wecomBotSecret)) : '',
      wUrl: s.imWecomWsUrl || WECOM_DEFAULT_WS_URL,
    });
    if (!force && nextSig === configSig) return;
    configSig = nextSig;

    if (fOn) {
      feishu.start({ appId: s.imFeishuAppId, appSecret: secrets.feishuAppSecret, domain: s.imFeishuDomain || 'feishu' });
    } else if (feishu.state !== 'disconnected') {
      feishu.stop();
    }

    if (wOn) {
      wecom.start({ botId: s.imWecomBotId, secret: secrets.wecomBotSecret, wsUrl: s.imWecomWsUrl || WECOM_DEFAULT_WS_URL });
    } else if (wecom.state !== 'disconnected') {
      wecom.stop();
    }
  }

  async function handleInboundMessage(msg) {
    const { platform, userId, chatId, text, reply } = msg;
    const label = platform === 'feishu' ? '飞书' : '企微';
    const b = bindings[platform];

    // 1. Pairing flow (/pair 123456 or raw 6-digit code)
    const pairMatch = text.match(/^(?:\/pair\s+)?(\d{6})$/i);
    if (pairMatch) {
      const code = pairMatch[1];
      if (!pairCode || Date.now() > pairExpiresAt) {
        await reply('配对码已过期或尚未生成，请在桌面端 AGY Beautify →「📱 远程」页点击「生成配对码」。', { title: '配对失败' });
        return;
      }
      if (code !== pairCode) {
        await reply('配对码不正确，请核对桌面端显示的 6 位数字。', { title: '配对失败' });
        return;
      }
      if (userId && !b.allowedUserIds.includes(userId)) b.allowedUserIds.push(userId);
      if (chatId) b.pushChatId = chatId;
      pairCode = '';
      pairExpiresAt = 0;
      saveBindings();
      addLog(platform, `配对成功！已绑定账号 ${userId.slice(0, 12)}…`);
      await reply(
        `✅ **绑定成功！** 本机 Antigravity 现已受控于你的${label}账号。\n\n` +
        `常用指令：\n` +
        `- 直接发文字：投递到桌面当前对话执行\n` +
        `- \`/list\`（或 \`对话\`）：查看全部对话并确认当前连线目标\n` +
        `- \`/use 序号\`（或 \`切换 2\`）：切换到指定对话\n` +
        `- \`/new [需求]\`（或 \`新建\`）：开启新对话\n` +
        `- \`/status\`：查看运行状态、花费与配额\n` +
        `- \`/approve\` / \`/cancel\`：远程审批放行 / 中止任务\n` +
        `- \`/shot\`：截一张桌面实时画面发回\n` +
        `- \`/dsh on|off\`：开关外部 DSH 子代理`,
        { title: 'AGY Beautify 远程绑定成功' },
      );
      return;
    }

    // 1.5 Safe first-message auto-claim right after WeCom QR creation (5-min window, only when 0 users bound)
    if (!b.allowedUserIds.length && userId && Date.now() < (autoClaimUntil[platform] || 0)) {
      b.allowedUserIds.push(userId);
      if (chatId) b.pushChatId = chatId;
      autoClaimUntil[platform] = 0;
      saveBindings();
      addLog(platform, `扫码后首次对话自动认主成功！已绑定账号 ${userId.slice(0, 12)}…`);
      await reply(
        `✅ **自动认主绑定成功！** 本机 Antigravity 现已安全绑定到你的${label}账号（后续其他陌生人消息将被自动拦截）。\n\n` +
        `常用指令：\n` +
        `- 直接发文字：投递到桌面当前对话执行\n` +
        `- \`/list\` / \`/use 序号\` / \`/new\`：查看、切换或新建对话\n` +
        `- \`/status\`：查看当前对话、运行状态、花费与配额\n` +
        `- \`/approve\` / \`/cancel\`：远程审批放行 / 中止任务\n` +
        `- \`/shot\`：截一张桌面实时画面发回\n` +
        `- \`/dsh on|off\`：开关外部 DSH 子代理`,
        { title: 'AGY Beautify 远程绑定成功' },
      );
      if (!text.trim().startsWith('/')) return;
    }

    // 2. Enforce strict owner allowlist
    if (!b.allowedUserIds.length || !b.allowedUserIds.includes(userId)) {
      addLog(platform, `拦截未授权消息 (user=${userId.slice(0, 10)}…)`);
      await reply(
        `🔒 当前机器人尚未绑定你的账号。请先在电脑端 **AGY Beautify →「📱 远程」** 点击「扫码一键绑定」或「生成 6 位配对码」完成安全绑定。`,
        { title: '需要完成配对验证' },
      );
      return;
    }

    // Update latest push chat target when owner talks directly
    if (chatId && b.pushChatId !== chatId) {
      b.pushChatId = chatId;
      saveBindings();
    }

    addLog(platform, `收到指令: ${text.slice(0, 80)}`);
    const rt = getRemoteRuntime?.();
    if (!rt) {
      await reply('Sidecar 遥控桥接尚未就绪，请检查桌面端 Antigravity 状态。', { title: '遥控暂不可用' });
      return;
    }

    const trimmed = text.trim();
    const lower = trimmed.toLowerCase();

    // /help
    if (lower === '/help' || lower === '帮助' || lower === '?') {
      await reply(
        `- **直接发任意文本**：**后台静默投递**到当前锁定对话执行（不切电脑桌面窗口、不抢焦点）\n` +
        `- \`/list\`（或 \`对话\` / \`列表\`）：列出最近对话，标出手机静默锁定目标与桌面当前对话\n` +
        `- \`/use 序号或关键词\`（或 \`切换 2\`）：**仅在后台静默切换**手机连线目标，电脑界面保持不动\n` +
        `- \`/use auto\`（或 \`跟随桌面\`）：取消后台锁定，默认跟随电脑当前对话\n` +
        `- \`/new [首条指令]\`（或 \`新建 ...\`）：**后台静默新建对话**并自动锁定（不切电脑桌面）\n` +
        `- \`/open\`（或 \`桌面打开\`）：需要时手动把当前锁定对话展示到电脑屏幕\n` +
        `- \`/status\`（或 \`状态\`）：当前连接对话、运行状态、今日花费、5h/周配额、DSH 状态\n` +
        `- \`/shot\`（或 \`截图\`）：截取当前桌面 Antigravity 实时画面\n` +
        `- \`/approve\`（或 \`同意\`）：点击桌面审批放行按钮\n` +
        `- \`/cancel\`（或 \`停止\`）：中止桌面正在执行的任务\n` +
        `- \`/compact\`：触发 \`/compact\` 上下文压缩\n` +
        `- \`/dsh on\` / \`/dsh off\`：开启或关闭当前会话外部子代理`,
        { title: 'AGY Beautify 远程指令手册（后台静默版）' },
      );
      return;
    }

    // /list — inspect current conversation & list recent Antigravity conversations
    if (lower === '/list' || lower === '/convs' || lower === '对话' || lower === '列表' || lower === '会话' || lower === '查看对话') {
      if (typeof rt.listConversations !== 'function') {
        await reply('当前版本暂不支持对话列表查询，请升级重启侧边栏。', { title: '对话列表' });
        return;
      }
      const res = await rt.listConversations({ pinnedConvId: b.pinnedConvId || '' });
      const convs = Array.isArray(res?.conversations) ? res.conversations : [];
      lastListedConvs.set(platform, convs);
      if (!convs.length) {
        await reply('暂未扫描到 Antigravity 对话记录，发 `/new 你的需求` 可直接在后台静默新建对话。', { title: 'Antigravity 对话列表' });
        return;
      }
      const modeTag = b.pinnedConvId ? '🔇 后台静默锁定（不影响桌面）' : '🖥️ 默认跟随桌面（静默投递）';
      const activeLine = res?.active?.convId
        ? `🎯 **当前连接**：${formatConvBadge(res.active)}\n📡 **模式**：${modeTag}\n\n`
        : '';
      const rows = convs.map((c, idx) => {
        const mark = c.isPinned ? '🔇👉 ' : c.isActive ? '👉 ' : '';
        const tags = [];
        if (c.isDesktopActive && b.pinnedConvId && !c.isPinned) tags.push('🖥️桌面打开中');
        if (c.running) tags.push('⚡运行中');
        const extra = tags.length ? ` · ${tags.join(' · ')}` : '';
        return `${mark}**${idx + 1}.** ${c.title}（${c.workspace || '全局对话'} · \`${c.shortId || c.id.slice(0, 8)}\`${extra}）`;
      });
      await reply(
        `${activeLine}${rows.join('\n')}\n\n` +
        `💡 回复 \`/use 2\`（或 \`切换 2\` / \`切到 关键词\`）**后台静默锁定**（不会切换电脑界面）；回复 \`/new 你的需求\` 后台静默新建对话；回复 \`/use auto\` 恢复跟随桌面。`,
        { title: `Antigravity 对话列表 (${convs.length})` },
      );
      return;
    }

    // /use auto | 跟随桌面 | 取消锁定 — return to follow-desktop mode
    if (/^(?:\/use\s+(?:auto|desktop|none|reset|off)|跟随桌面|取消锁定|解除锁定)$/i.test(trimmed)) {
      b.pinnedConvId = '';
      pendingNewConv.delete(platform);
      saveBindings();
      onChanged?.();
      const cur = typeof rt.getActiveConversation === 'function' ? await rt.getActiveConversation({ targetConvId: '' }).catch(() => null) : null;
      const curLine = cur?.convId ? `\n📌 当前桌面对话：${formatConvBadge(cur)}` : '';
      await reply(
        `🔓 **已取消后台锁定**，后续消息将默认静默投递到电脑当前激活的对话。${curLine}`,
        { title: '已恢复跟随桌面对话' },
      );
      return;
    }

    // /use <index | id prefix | title keyword> — SILENT background pin (NEVER switches desktop UI!)
    const useMatch = trimmed.match(/^(?:\/use|\/switch|切换|切到|锁定)\s+(.+)$/i);
    if (useMatch) {
      const query = useMatch[1].trim();
      let list = lastListedConvs.get(platform);
      if (!Array.isArray(list) || !list.length) {
        const fetched = typeof rt.listConversations === 'function' ? await rt.listConversations({ pinnedConvId: b.pinnedConvId || '' }) : null;
        list = Array.isArray(fetched?.conversations) ? fetched.conversations : [];
        lastListedConvs.set(platform, list);
      }
      let target = null;
      if (/^\d{1,2}$/.test(query)) {
        const idx = Number(query) - 1;
        if (idx >= 0 && idx < list.length) target = list[idx];
      }
      if (!target) {
        const qLow = query.toLowerCase();
        target = list.find(c => String(c.id || '').toLowerCase().startsWith(qLow))
          || list.find(c => String(c.title || '').toLowerCase().includes(qLow))
          || list.find(c => String(c.workspace || '').toLowerCase().includes(qLow));
      }
      const targetId = target?.id || (/^[0-9a-f-]{8,64}$/i.test(query) ? query : '');
      if (!targetId) {
        await reply(`未找到匹配「${query}」的对话。请先发 \`/list\` 查看编号列表，再回复 \`/use 编号\`。`, { title: '未找到目标对话' });
        return;
      }
      b.pinnedConvId = targetId;
      pendingNewConv.delete(platform);
      saveBindings();
      onChanged?.();
      const resolved = typeof rt.resolveConversation === 'function'
        ? await rt.resolveConversation(targetId).catch(() => null)
        : null;
      const labelMd = formatConvBadge({
        convId: targetId,
        title: resolved?.title || target?.title || '',
        workspace: resolved?.workspace || target?.workspace || '',
      });
      addLog(platform, `已后台静默锁定对话 ${resolved?.title || target?.title || targetId.slice(0, 8)}`);
      await reply(
        `🔇 **已在后台静默锁定目标对话**（电脑桌面保持当前画面不变）\n\n` +
        `📌 当前连线：${labelMd}\n\n` +
        `接下来直接发文字会静默投递给该对话在后台执行，完成后自动推送回复给你（如需把该对话切到电脑屏幕查看，可发 \`/open\`；发 \`/use auto\` 解除锁定）。`,
        { title: '已后台静默切换对话' },
      );
      return;
    }

    // /open — explicitly show the silently-pinned conversation on desktop screen (opt-in only!)
    if (lower === '/open' || lower === '桌面打开' || lower === '打开到桌面') {
      const targetId = b.pinnedConvId || '';
      if (!targetId) {
        await reply('当前未后台锁定独立对话（已默认跟随电脑桌面对话）。', { title: '桌面打开对话' });
        return;
      }
      if (typeof rt.openConversationOnDesktop !== 'function') {
        await reply('当前版本暂不支持桌面打开指令。', { title: '桌面打开失败' });
        return;
      }
      const sw = await rt.openConversationOnDesktop(targetId);
      if (!sw?.ok) {
        await reply(`⚠️ 未能在桌面打开：${sw?.error || '桌面端未响应'}`, { title: '桌面打开失败' });
        return;
      }
      await reply(
        `🖥️ 已在电脑桌面窗口中打开：${formatConvBadge({ convId: sw.convId || targetId, title: sw.title, workspace: sw.workspace })}`,
        { title: '已在桌面打开对话' },
      );
      return;
    }

    // /new [initial prompt] — create a fresh background conversation silently (NEVER switches desktop UI!)
    const newMatch = trimmed.match(/^(?:\/new|新建|新对话)(?:\s+([\s\S]+))?$/i);
    if (newMatch) {
      if (typeof rt.newConversation !== 'function') {
        await reply('当前版本暂不支持远程新建对话。', { title: '新建对话失败' });
        return;
      }
      const initPrompt = (newMatch[1] || '').trim();
      if (!initPrompt) {
        pendingNewConv.set(platform, true);
        await reply(
          `✨ **已进入后台静默新建模式**（不会切换电脑桌面画面）\n\n` +
          `请直接发送你的第一条任务或问题，我会在后台创建全新的 Antigravity 对话并自动锁定连接，完成后把回复推回给你。`,
          { title: '准备后台新建对话' },
        );
        return;
      }
      pendingNewConv.delete(platform);
      const nw = await rt.newConversation(initPrompt, { platform });
      if (!nw?.ok) {
        await reply(`⚠️ 后台新建对话失败：${nw?.error || '未能创建后台对话'}`, { title: '新建对话失败' });
        return;
      }
      if (nw.convId) {
        b.pinnedConvId = nw.convId;
        saveBindings();
        onChanged?.();
      }
      const labelMd = formatConvBadge({
        convId: nw.convId || '',
        title: nw.title || '新后台对话',
        workspace: nw.workspace || '',
      });
      await reply(
        `🔇 **已在后台静默新建对话并开始执行**（电脑桌面不受影响）\n\n` +
        `📌 已自动锁定：${labelMd}\n` +
        `> ${initPrompt.slice(0, 300)}${initPrompt.length > 300 ? '…' : ''}\n\n` +
        `本轮完成后会自动把回复推回给你（后续直接发消息即在同一后台对话里继续聊）。`,
        { title: '已后台新建对话并执行' },
      );
      return;
    }

    // /status
    if (lower === '/status' || lower === '状态') {
      const st = await rt.getStatusMarkdown({ targetConvId: b.pinnedConvId || '' });
      await reply(st, { title: 'Antigravity 实时状态' });
      return;
    }

    // /shot
    if (lower === '/shot' || lower === '截图' || lower === '看屏') {
      const shot = await rt.captureScreenshot();
      if (!shot?.ok || !shot.buffer) {
        await reply(`截屏失败：${shot?.error || '未连接到 Antigravity 调试端口'}`, { title: '截屏失败' });
        return;
      }
      const cur = typeof rt.getActiveConversation === 'function' ? await rt.getActiveConversation({ targetConvId: '' }).catch(() => null) : null;
      const convLine = cur?.convId ? `\n🖥️ 桌面当前画面：${formatConvBadge(cur)}` : '';
      const pinNote = b.pinnedConvId && cur?.convId && b.pinnedConvId !== cur.convId
        ? `\n🔇 手机后台锁定：\`${b.pinnedConvId.slice(0, 8)}\`（与桌面独立运行）`
        : '';
      await reply(`📸 已捕获当前桌面 Antigravity 实时画面（${Math.round(shot.buffer.length / 1024)} KB）${convLine}${pinNote}`, {
        title: 'Antigravity 实时画面',
        imageJpeg: shot.buffer,
      });
      return;
    }

    // /approve
    if (lower === '/approve' || lower === '同意' || lower === '批准' || lower === '放行') {
      const res = await rt.triggerAction('approve');
      await reply(res?.ok ? `✅ 已在桌面端点击审批按钮：**${res.label || '允许/继续'}**` : `⚠️ ${res?.error || '当前页面未检测到待审批按钮'}`, {
        title: res?.ok ? '远程审批已放行' : '未发现待审批弹窗',
      });
      return;
    }

    // /cancel
    if (lower === '/cancel' || lower === '停止' || lower === '取消') {
      const res = await rt.triggerAction('cancel');
      await reply(res?.ok ? '🛑 已发送中止指令停止当前任务。' : `⚠️ ${res?.error || '当前没有正在运行的任务'}`, {
        title: '远程任务控制',
      });
      return;
    }

    // /compact
    if (lower === '/compact' || lower === '压缩') {
      const res = await rt.triggerAction('compact');
      await reply(res?.ok ? '⚡ 已触发 `/compact` 上下文压缩。' : `⚠️ ${res?.error || '当前无法触发压缩（可能正在回复或有草稿）'}`, {
        title: '上下文压缩',
      });
      return;
    }

    // /dsh on | off
    const dshMatch = lower.match(/^\/dsh\s+(on|off|开|关)$/);
    if (dshMatch) {
      const wantOn = dshMatch[1] === 'on' || dshMatch[1] === '开';
      const res = await rt.toggleDsh(wantOn, { targetConvId: b.pinnedConvId || '' });
      await reply(res?.ok ? `🤖 外部 DSH 子代理已切换为：**${wantOn ? '开启 (ON)' : '关闭 (OFF)'}**` : `⚠️ 切换失败：${res?.error || '未知错误'}`, {
        title: 'DSH 子代理开关',
      });
      return;
    }

    // If user previously ran bare `/new`, create the background conversation with this first prompt!
    if (pendingNewConv.get(platform) && typeof rt.newConversation === 'function') {
      pendingNewConv.delete(platform);
      const nw = await rt.newConversation(trimmed, { platform });
      if (!nw?.ok) {
        await reply(`⚠️ 后台新建对话失败：${nw?.error || '未能创建后台对话'}`, { title: '新建对话失败' });
        return;
      }
      if (nw.convId) {
        b.pinnedConvId = nw.convId;
        saveBindings();
        onChanged?.();
      }
      const labelMd = formatConvBadge({
        convId: nw.convId || '',
        title: nw.title || '新后台对话',
        workspace: nw.workspace || '',
      });
      await reply(
        `🔇 **已在后台静默新建对话并开始执行**（电脑桌面不受影响）\n\n` +
        `📌 已自动锁定：${labelMd}\n` +
        `> ${trimmed.slice(0, 300)}${trimmed.length > 300 ? '…' : ''}\n\n` +
        `本轮完成后会自动把回复推回给你。`,
        { title: '已后台新建对话并执行' },
      );
      return;
    }

    // Default: deliver silently in background to pinned conversation (or desktop active if unpinned)
    const sendRes = await rt.sendPrompt(trimmed, { targetConvId: b.pinnedConvId || '', platform });
    if (!sendRes?.ok) {
      await reply(`⚠️ 投递失败：${sendRes?.error || '未能投递到目标 Antigravity 对话'}`, { title: '指令投递失败' });
      return;
    }
    const targetBadge = formatConvBadge({
      convId: sendRes.convId || b.pinnedConvId || '',
      title: sendRes.title || '',
      workspace: sendRes.workspace || '',
    });
    const modeNote = sendRes.mode === 'background' ? '🔇 后台静默投递（不打扰桌面）' : '🚀 已投递执行';
    await reply(
      `📌 **目标对话**：${targetBadge}\n` +
      `${modeNote}：\n> ${trimmed.slice(0, 300)}${trimmed.length > 300 ? '…' : ''}\n\n` +
      `本轮完成后会自动把结果推回给你（发 \`/list\` 查看全部对话，\`/use 序号\` 后台静默切换）。`,
      { title: sendRes.mode === 'background' ? '已后台静默投递' : '已开始执行' },
    );
  }

  async function pushNotification({ event = 'turn_done', title, markdown, convId = '' }) {
    const s = getSettings?.() || {};
    if (!s.imBridgeEnabled) return { ok: false, skipped: 'module-off' };
    if (event === 'turn_done' && s.imNotifyOnDone === false) return { ok: false, skipped: 'notify-done-off' };
    if (event === 'approval' && s.imNotifyOnApproval === false) return { ok: false, skipped: 'notify-approval-off' };

    const cid = String(convId || '').trim();
    const matchesPlatformPin = plat => {
      const pinned = bindings[plat]?.pinnedConvId || '';
      if (!pinned || !cid) return true;
      return pinned === cid;
    };

    const results = [];
    if (feishu.state === 'connected' && bindings.feishu.pushChatId && matchesPlatformPin('feishu')) {
      const r = await feishu.sendMarkdown(bindings.feishu.pushChatId, markdown, { title }).catch(e => ({ ok: false, error: e.message }));
      results.push({ target: 'feishu', ...r });
    }
    if (wecom.state === 'connected' && bindings.wecom.pushChatId && matchesPlatformPin('wecom')) {
      const r = await wecom.sendProactive(bindings.wecom.pushChatId, markdown, title).catch(e => ({ ok: false, error: e.message }));
      results.push({ target: 'wecom', ...r });
    }
    if (s.imWebhookEnabled && secrets.webhookUrl) {
      const r = await sendGroupWebhook(secrets.webhookUrl, title, markdown, fetchImpl).catch(e => ({ ok: false, error: e.message }));
      results.push({ target: 'webhook', ...r });
    }
    if (results.length) {
      addLog('push', `${title} -> ${results.map(r => `${r.target}:${r.ok ? '✓' : r.error}`).join(', ')}`);
    }
    return { ok: results.some(r => r.ok), results };
  }

  async function handleTurnFinishedEvent({ convId = '', convTitle = '', convWorkspace = '', replyExcerpt = '', costLine = '', quotaLine = '' } = {}) {
    const cleanExcerpt = String(replyExcerpt || '')
      .replace(/^\s*(?:Agent\s+said|Agent\s+回复)\s*[:：]?\s*/i, '')
      .trim();
    const now = Date.now();
    for (const [k, ts] of recentTurnNotified) {
      if (now - ts > 20_000) recentTurnNotified.delete(k);
    }
    const dedupKey = `${convId}:${cleanExcerpt.slice(0, 80)}`;
    if (recentTurnNotified.has(dedupKey)) return { ok: false, skipped: 'dedup' };
    recentTurnNotified.set(dedupKey, now);
    const excerpt = cleanExcerpt.slice(0, 1400) || '（本轮任务已结束，请查看桌面端完整结果）';
    const convHead = (convTitle || convId)
      ? `📌 **来自对话**：${formatConvBadge({ convId, title: convTitle, workspace: convWorkspace })}\n\n`
      : '';
    const meta = [costLine, quotaLine].filter(Boolean).join(' · ');
    const md = `${convHead}${excerpt}${meta ? `\n\n---\n📊 ${meta}` : ''}`;
    return await pushNotification({ event: 'turn_done', title: '✅ Antigravity 任务已完成', markdown: md, convId });
  }

  async function handleApprovalPendingEvent({ convId = '', convTitle = '', convWorkspace = '', label = '', promptHint = '' } = {}) {
    if (Date.now() - lastApprovalNotifiedAt < 25_000) return { ok: false, skipped: 'cooldown' };
    lastApprovalNotifiedAt = Date.now();
    const convHead = (convTitle || convId)
      ? `📌 **来自对话**：${formatConvBadge({ convId, title: convTitle, workspace: convWorkspace })}\n\n`
      : '';
    const md =
      `${convHead}桌面端 Antigravity 正在等待你确认操作：**${label || '命令/工具授权'}**\n` +
      (promptHint ? `> ${promptHint.slice(0, 260)}\n\n` : '\n') +
      `直接回复 \`/approve\` 即可远程放行，或回复 \`/shot\` 查看当前屏幕。`;
    return await pushNotification({ event: 'approval', title: '⚠️ Antigravity 等待审批确认', markdown: md, convId });
  }

  async function sendTestNotification(target = 'all') {
    const title = '🔔 AGY Beautify 远程桥接连通测试';
    const md = `如果你看到这条消息，说明本机 **Antigravity ↔ AGY Beautify** 远程通道已经打通！\n- 发送 \`/status\` 可随时查询实时状态与配额\n- 发送 \`/shot\` 可查看桌面实时画面`;
    const results = [];
    if ((target === 'all' || target === 'webhook') && secrets.webhookUrl) {
      results.push({ target: 'webhook', ...(await sendGroupWebhook(secrets.webhookUrl, title, md, fetchImpl)) });
    }
    if ((target === 'all' || target === 'feishu') && feishu.state === 'connected') {
      if (bindings.feishu.pushChatId) {
        results.push({ target: 'feishu', ...(await feishu.sendMarkdown(bindings.feishu.pushChatId, md, { title })) });
      } else {
        results.push({ target: 'feishu', ok: false, error: '飞书已连线，但尚未发送 6 位配对码绑定接收会话' });
      }
    }
    if ((target === 'all' || target === 'wecom') && wecom.state === 'connected') {
      if (bindings.wecom.pushChatId) {
        results.push({ target: 'wecom', ...(await wecom.sendProactive(bindings.wecom.pushChatId, md, title)) });
      } else {
        results.push({ target: 'wecom', ok: false, error: '企微已连线，但尚未发送 6 位配对码绑定接收会话' });
      }
    }
    if (!results.length) {
      return { ok: false, error: '当前没有已连接的长连接机器人或已填写的群 Webhook' };
    }
    return { ok: results.some(r => r.ok), results };
  }

  function getSnapshot() {
    const s = getSettings?.() || {};
    const now = Date.now();
    const activePair = pairCode && now < pairExpiresAt ? { code: pairCode, expiresInSec: Math.ceil((pairExpiresAt - now) / 1000) } : null;
    const feishuLink = s.imFeishuAppId ? buildFeishuBotAppLink(s.imFeishuAppId, s.imFeishuDomain || 'feishu') : { chatUrl: '', chatQrSvg: '' };
    const qrSnap = qrSession ? {
      ...qrSession,
      expiresInSec: Math.max(0, Math.ceil((qrSession.expiresAt - now) / 1000)),
    } : null;
    const primaryPinned = bindings.feishu.pinnedConvId || bindings.wecom.pinnedConvId || '';
    return {
      enabled: Boolean(s.imBridgeEnabled),
      feishu: {
        enabled: Boolean(s.imFeishuEnabled),
        appId: String(s.imFeishuAppId || ''),
        domain: s.imFeishuDomain || 'feishu',
        hasSecret: Boolean(secrets.feishuAppSecret),
        secretMask: maskSecret(secrets.feishuAppSecret),
        ...feishu.getStatus(),
        boundUsers: bindings.feishu.allowedUserIds.length,
        hasPushChat: Boolean(bindings.feishu.pushChatId),
        pinnedConvId: bindings.feishu.pinnedConvId || '',
        chatUrl: feishuLink.chatUrl,
        chatQrSvg: feishuLink.chatQrSvg,
      },
      wecom: {
        enabled: Boolean(s.imWecomEnabled),
        botId: String(s.imWecomBotId || ''),
        wsUrl: s.imWecomWsUrl || WECOM_DEFAULT_WS_URL,
        hasSecret: Boolean(secrets.wecomBotSecret),
        secretMask: maskSecret(secrets.wecomBotSecret),
        ...wecom.getStatus(),
        boundUsers: bindings.wecom.allowedUserIds.length,
        hasPushChat: Boolean(bindings.wecom.pushChatId),
        pinnedConvId: bindings.wecom.pinnedConvId || '',
        autoClaimRemainSec: autoClaimUntil.wecom > now && !bindings.wecom.allowedUserIds.length
          ? Math.ceil((autoClaimUntil.wecom - now) / 1000)
          : 0,
      },
      webhook: {
        enabled: Boolean(s.imWebhookEnabled),
        hasUrl: Boolean(secrets.webhookUrl),
        urlMask: maskSecret(secrets.webhookUrl),
        kind: detectWebhookKind(secrets.webhookUrl),
      },
      notifyOnDone: s.imNotifyOnDone !== false,
      notifyOnApproval: s.imNotifyOnApproval !== false,
      activeTarget: typeof getActiveTarget === 'function' ? (getActiveTarget(primaryPinned) || null) : null,
      pairing: activePair,
      qrSession: qrSnap,
      logs: logs.slice(0, 20),
    };
  }

  function stopAll() {
    cancelQrOnboarding({ keepState: false });
    feishu.stop();
    wecom.stop();
  }

  return {
    syncFromSettings,
    updateSecrets,
    startQrOnboarding,
    cancelQrOnboarding,
    generatePairingCode,
    clearBindings,
    setPinnedConversation,
    pushNotification,
    handleTurnFinishedEvent,
    handleApprovalPendingEvent,
    sendTestNotification,
    getSnapshot,
    stopAll,
    // Exposed for unit testing protocol framing & inbound command routing
    _handleInboundForTest: handleInboundMessage,
  };
}
