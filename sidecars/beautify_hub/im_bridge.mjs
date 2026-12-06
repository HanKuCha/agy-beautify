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
// 2b. Interactive Card Builders (Feishu Interactive Card + WeCom Template Card)
// ----------------------------------------------------------------------------

function stripMarkdownPlain(md, maxLen = 150) {
  return String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_`#>]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function buildFeishuInteractiveCard({ title = 'AGY Beautify', markdown = '', buttons = [] } = {}) {
  const cleanTitle = String(title || 'AGY Beautify').slice(0, 80);
  const elements = [{ tag: 'markdown', content: String(markdown || '').slice(0, 11_000) }];
  const validBtns = (Array.isArray(buttons) ? buttons : []).filter(b => b && b.label && b.value);
  if (validBtns.length) {
    elements.push({ tag: 'hr' });
    for (let i = 0; i < validBtns.length; i += 3) {
      const chunk = validBtns.slice(i, i + 3);
      elements.push({
        tag: 'action',
        actions: chunk.map(b => ({
          tag: 'button',
          text: { tag: 'plain_text', content: String(b.label).slice(0, 22) },
          type: b.kind === 'primary' ? 'primary' : b.kind === 'danger' ? 'danger' : 'default',
          value: b.value,
        })),
      });
    }
  }
  const template = /审批|告警|异常|中止|失败/.test(cleanTitle)
    ? 'orange'
    : /已后台|已锁定|完成|放行|已切换|已恢复/.test(cleanTitle)
      ? 'green'
      : 'indigo';
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: 'plain_text', content: cleanTitle },
      template,
    },
    elements,
  };
}

export function encodeWecomActionKey(value = {}) {
  const act = String(value?.act || '').trim();
  if (!act) return 'noop';
  if (act === 'pick_project') return `pp:${String(value.pid || '').slice(0, 48)}`;
  if (act === 'pick_conv') return `pc:${String(value.cid || '').slice(0, 48)}`;
  if (act === 'new_in_project') return `np:${String(value.pid || '').slice(0, 48)}`;
  return `a:${act.slice(0, 48)}`;
}

export function decodeWecomActionKey(rawKey = '') {
  const k = String(rawKey || '').trim();
  if (k.startsWith('pp:')) return { act: 'pick_project', pid: k.slice(3) };
  if (k.startsWith('pc:')) return { act: 'pick_conv', cid: k.slice(3) };
  if (k.startsWith('np:')) return { act: 'new_in_project', pid: k.slice(3) };
  if (k.startsWith('a:')) return { act: k.slice(2) };
  return { act: k };
}

export function buildWecomButtonCard({ title = 'AGY Beautify', desc = '', markdown = '', buttons = [], taskId = '' } = {}) {
  const validBtns = (Array.isArray(buttons) ? buttons : [])
    .filter(b => b && b.label && (b.key || b.value))
    .slice(0, 6);
  const sub = stripMarkdownPlain(markdown, 160);
  return {
    card_type: 'button_interaction',
    main_title: {
      title: String(title || 'AGY Beautify').slice(0, 36),
      desc: String(desc || 'AGY Beautify 后台静默遥控').slice(0, 44),
    },
    ...(sub ? { sub_title_text: sub } : {}),
    task_id: String(taskId || makeReqId('agy_card')).slice(0, 120),
    button_list: validBtns.map(b => ({
      text: String(b.label).slice(0, 18),
      style: b.kind === 'primary' ? 1 : b.kind === 'danger' ? 3 : 2,
      key: String(b.key || encodeWecomActionKey(b.value)).slice(0, 64),
    })),
  };
}

// ----------------------------------------------------------------------------
// 3. Feishu Long-Connection Client (Zero-Dep WebSocket + REST Reply/Image)
// ----------------------------------------------------------------------------

class FeishuWsBridge {
  constructor({ onInbound, onCardAction, onStateChange, log, fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket }) {
    this.onInbound = onInbound;
    this.onCardAction = onCardAction;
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

    if (frame.method !== 1 || (hMap.type !== 'event' && hMap.type !== 'card')) return;

    const merged = this.assembler.merge({
      messageId: hMap.message_id,
      sum: hMap.sum,
      seq: hMap.seq,
      data: frame.payload,
    });
    if (!merged) return;

    const t0 = Date.now();
    const sendFrameAck = ackPayloadObj => {
      try {
        if (this.ws && this.ws.readyState === 1) {
          const ackBin = encodePbbp2Frame({
            ...frame,
            headers: [...(frame.headers || []), { key: 'biz_rt', value: String(Date.now() - t0) }],
            payload: Buffer.from(JSON.stringify(ackPayloadObj || { code: 200 }), 'utf8'),
          });
          this.ws.send(ackBin);
        }
      } catch {}
    };

    let evt;
    try {
      evt = JSON.parse(merged.toString('utf8'));
    } catch {
      sendFrameAck({ code: 200 });
      return;
    }

    const eventType = evt?.header?.event_type || '';
    const isCardCallback = hMap.type === 'card' || eventType === 'card.action.trigger';

    if (isCardCallback) {
      const cbId = evt?.header?.event_id || evt?.token || hMap.message_id || '';
      if (cbId && this.dedup.hasOrAdd(`card:${cbId}`)) {
        sendFrameAck({ code: 200 });
        return;
      }
      const userId = evt?.event?.operator?.open_id || evt?.event?.operator?.user_id || evt?.open_id || '';
      const chatId = evt?.event?.context?.open_chat_id || evt?.open_chat_id || '';
      const actionValue = evt?.event?.action?.value || evt?.action?.value || {};
      let cardRes = null;
      try {
        const handlerPromise = Promise.resolve(this.onCardAction?.({
          platform: 'feishu',
          eventId: cbId,
          userId,
          chatId,
          actionValue,
        }));
        cardRes = await Promise.race([
          handlerPromise,
          new Promise(r => setTimeout(() => r({ toast: { type: 'info', content: '正在处理，请稍候…' } }), 2400)),
        ]);
      } catch (err) {
        this.log?.('feishu', `处理飞书卡片点击异常: ${err?.message || err}`);
        cardRes = { toast: { type: 'error', content: '处理卡片操作失败' } };
      }
      const cbBody = {};
      if (cardRes?.toast) cbBody.toast = cardRes.toast;
      if (cardRes?.feishuCard) cbBody.card = { type: 'raw', data: cardRes.feishuCard };
      const ackObj = Object.keys(cbBody).length
        ? { code: 200, headers: {}, data: Buffer.from(JSON.stringify(cbBody), 'utf8').toString('base64') }
        : { code: 200 };
      sendFrameAck(ackObj);
      const targetChat = chatId || cardRes?.fallbackChatId || '';
      if (cardRes?.imageJpeg && targetChat) {
        void this.sendImage(targetChat, cardRes.imageJpeg, 'chat_id').catch(() => {});
      }
      return;
    }

    // Standard event frame: immediately ACK within 3s window so Feishu never retries delivery!
    sendFrameAck({ code: 200 });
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

    try {
      await this.onInbound?.({
        platform: 'feishu',
        msgId,
        userId,
        chatId,
        chatType,
        text,
        reply: async (replyText, { title = '', imageJpeg = null, buttons = [] } = {}) => {
          if (replyText) await this.sendMarkdown(chatId, replyText, { title, receiveIdType: 'chat_id', buttons });
          if (imageJpeg) await this.sendImage(chatId, imageJpeg, 'chat_id');
        },
      });
    } catch (err) {
      this.log?.('feishu', `处理飞书消息异常: ${err?.message || err}`);
    }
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

  async sendMarkdown(receiveId, markdown, { title = 'AGY Beautify', receiveIdType = '', buttons = [] } = {}) {
    if (!receiveId || !this.appId || !this.appSecret) return { ok: false, error: '未配置飞书会话或凭据' };
    const effectiveIdType = receiveIdType || (String(receiveId).startsWith('ou_') ? 'open_id' : 'chat_id');
    const token = await this.getTenantAccessToken();
    const cardObj = buildFeishuInteractiveCard({ title, markdown, buttons });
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
  constructor({ onInbound, onCardAction, onStateChange, log, WebSocketImpl = globalThis.WebSocket }) {
    this.onInbound = onInbound;
    this.onCardAction = onCardAction;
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
            text: { content: '你好！已连接 AGY Beautify 远程桥接。发送「项目」或「对话」打开交互卡片点选切换，发送 /help 查看全部指令。' },
          },
        });
      } else if (evType === 'template_card_event') {
        const body = frame.body || {};
        const evId = body.eventid || body.msgid || reqId;
        if (evId && this.dedup.hasOrAdd(`wcard:${evId}`)) return;
        const userId = body.from?.userid || '';
        const chatType = body.chattype === 'group' ? 'group' : 'single';
        const chatId = chatType === 'group' ? (body.chatid || userId) : userId;
        const tce = body.event?.template_card_event || {};
        const eventKey = String(tce.event_key || '').trim();
        const taskId = String(tce.task_id || '').trim();
        const actionValue = decodeWecomActionKey(eventKey);
        try {
          const cardRes = await this.onCardAction?.({
            platform: 'wecom',
            eventId: evId,
            userId,
            chatId,
            actionValue,
            eventKey,
            taskId,
          });
          if (cardRes?.wecomCard && reqId) {
            const upd = await this.sendWithAck({
              cmd: 'aibot_respond_update_msg',
              headers: { req_id: reqId },
              body: {
                response_type: 'update_template_card',
                template_card: { ...cardRes.wecomCard, ...(taskId ? { task_id: taskId } : {}) },
              },
            });
            if (upd && Number(upd.errcode) !== 0 && chatId && cardRes.markdown) {
              await this.sendProactive(chatId, cardRes.markdown, cardRes.title || '');
            }
          } else if (chatId && cardRes?.markdown) {
            await this.sendProactive(chatId, cardRes.markdown, cardRes.title || '', { buttons: cardRes.buttons || [] });
          }
        } catch (err) {
          this.log?.('wecom', `处理企微卡片点击异常: ${err?.message || err}`);
        }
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
    try {
      await this.onInbound?.({
        platform: 'wecom',
        msgId,
        userId,
        chatId,
        chatType,
        text,
        reply: async (replyText, { title = '', imageJpeg = null, buttons = [] } = {}) => {
          const md = title ? `### ${title}\n${replyText}` : replyText;
          if (Array.isArray(buttons) && buttons.length > 0 && !imageJpeg?.length) {
            const tc = buildWecomButtonCard({ title: title || 'AGY Beautify', markdown: replyText, buttons });
            const cardAck = await this.sendWithAck({
              cmd: 'aibot_respond_msg',
              headers: { req_id: reqId },
              body: { msgtype: 'template_card', template_card: tc },
            });
            if (cardAck && Number(cardAck.errcode) === 0) return;
          }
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
    } catch (err) {
      this.log?.('wecom', `处理企微消息异常: ${err?.message || err}`);
    }
  }

  async sendProactive(chatid, markdown, title = '', { buttons = [] } = {}) {
    if (!chatid) return { ok: false, error: '未绑定企业微信接收会话（请先发配对码）' };
    if (this.state !== 'connected') return { ok: false, error: '企业微信智能机器人未在线' };
    if (Array.isArray(buttons) && buttons.length > 0) {
      const tc = buildWecomButtonCard({ title: title || 'AGY Beautify', markdown, buttons });
      const cardAck = await this.sendWithAck({
        cmd: 'aibot_send_msg',
        headers: { req_id: makeReqId('aibot_send_msg') },
        body: {
          chatid,
          msgtype: 'template_card',
          template_card: tc,
        },
      });
      if (cardAck && Number(cardAck.errcode) === 0) return { ok: true, error: '' };
    }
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
  const lastListedProjects = new Map();
  const activePickMenu = new Map(); // platform -> { kind: 'projects'|'convs'|'project_convs', projectId?, projectName?, items, expiresAt }
  const pendingNewConv = new Map(); // platform -> { projectId, projectName }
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
    onCardAction: ev => handleCardAction(ev),
    onStateChange: () => onChanged?.(),
    log: addLog,
    fetchImpl,
    WebSocketImpl,
  });

  const wecom = new WeComAiBotBridge({
    onInbound: msg => handleInboundMessage(msg),
    onCardAction: ev => handleCardAction(ev),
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

  const QUICK_NAV_BUTTONS = [
    { label: '📂 切换项目', kind: 'default', value: { act: 'show_projects' } },
    { label: '💬 切换对话', kind: 'default', value: { act: 'show_convs' } },
    { label: '📊 运行状态', kind: 'default', value: { act: 'show_status' } },
  ];

  async function buildProjectsCardSpec(platform, rt) {
    const b = bindings[platform] || bindings.feishu;
    if (typeof rt.listProjects !== 'function') {
      return await buildConvsCardSpec(platform, rt);
    }
    const res = await rt.listProjects({ pinnedConvId: b.pinnedConvId || '' });
    const projects = Array.isArray(res?.projects) ? res.projects : [];
    lastListedProjects.set(platform, projects);
    activePickMenu.set(platform, { kind: 'projects', items: projects, expiresAt: Date.now() + 3 * 60_000 });
    if (!projects.length) {
      return {
        title: '📂 Antigravity 项目列表',
        markdown: '暂未扫描到 Antigravity 项目，可直接发 `/new 你的需求` 在后台静默新建对话。',
        buttons: [{ label: '✨ 新建对话', kind: 'primary', value: { act: 'new_in_project', pid: '', pname: '全局对话' } }],
      };
    }
    const modeTag = b.pinnedConvId ? '🔇 后台静默锁定（不影响桌面）' : '🖥️ 默认跟随桌面（静默投递）';
    const activeLine = res?.active?.convId
      ? `🎯 **当前连接**：${formatConvBadge(res.active)}\n📡 **模式**：${modeTag}\n\n`
      : '';
    const rows = projects.map((p, idx) => {
      const icon = p.isGlobal ? '🌐' : '📂';
      const curMark = p.isCurrent ? '👉 ' : '';
      const runTag = p.runningCount > 0 ? ` · ⚡${p.runningCount}运行中` : '';
      const sample = p.latestConvTitle ? ` · 最近：${p.latestConvTitle.slice(0, 22)}` : '';
      return `${curMark}**${idx + 1}.** ${icon} **${p.name}**（${p.convCount} 个对话${runTag}${sample}）`;
    });
    const projBtns = projects.slice(0, 6).map((p, idx) => ({
      label: `${idx + 1}. ${p.isGlobal ? '🌐' : '📂'} ${p.name}`.slice(0, 20),
      kind: p.isCurrent ? 'primary' : 'default',
      value: { act: 'pick_project', pid: p.projectId },
    }));
    const footerBtns = [
      { label: '💬 全部对话', kind: 'default', value: { act: 'show_convs' } },
      ...(b.pinnedConvId ? [{ label: '🔓 跟随桌面', kind: 'default', value: { act: 'use_auto' } }] : []),
    ];
    return {
      title: `📂 选择 Antigravity 项目 (${projects.length})`,
      markdown:
        `${activeLine}${rows.join('\n')}\n\n` +
        `💡 直接**点击下方项目按钮**展开该项目对话或新建对话；也可直接回复序号 \`1\`–\`${projects.length}\`。`,
      buttons: [...projBtns, ...footerBtns],
    };
  }

  async function buildProjectDetailCardSpec(platform, rt, projectId) {
    const b = bindings[platform] || bindings.feishu;
    const pid = String(projectId || '').trim() || 'outside-of-project';
    let projList = lastListedProjects.get(platform);
    if (!Array.isArray(projList) || !projList.length) {
      const pr = typeof rt.listProjects === 'function' ? await rt.listProjects({ pinnedConvId: b.pinnedConvId || '' }) : null;
      projList = Array.isArray(pr?.projects) ? pr.projects : [];
      lastListedProjects.set(platform, projList);
    }
    const proj = projList.find(p => p.projectId === pid || p.projectId.startsWith(pid)) || {
      projectId: pid,
      isGlobal: pid === 'outside-of-project',
      name: pid === 'outside-of-project' ? '全局对话' : `项目 ${pid.slice(0, 8)}`,
      pathHint: '',
    };
    const resolvedPid = proj.projectId;
    const res = typeof rt.listConversations === 'function'
      ? await rt.listConversations({ pinnedConvId: b.pinnedConvId || '', projectId: resolvedPid })
      : { conversations: proj.conversations || [] };
    const convs = Array.isArray(res?.conversations) ? res.conversations : [];
    lastListedConvs.set(platform, convs);
    activePickMenu.set(platform, {
      kind: 'project_convs',
      projectId: resolvedPid,
      projectName: proj.name,
      items: convs,
      expiresAt: Date.now() + 3 * 60_000,
    });
    const pathLine = proj.pathHint ? `📁 **工作区**：\`${proj.pathHint}\`\n\n` : '';
    const rows = convs.length
      ? convs.map((c, idx) => {
        const mark = c.isPinned ? '🔇👉 ' : c.isActive ? '👉 ' : '';
        const runTag = c.running ? ' · ⚡运行中' : '';
        return `${mark}**${idx + 1}.** ${c.title}（\`${c.shortId || c.id.slice(0, 8)}\`${runTag}）`;
      }).join('\n')
      : '该项目下暂无最近对话，可直接点击下方按钮在此项目新建后台对话。';

    const convBtns = convs.slice(0, 4).map((c, idx) => ({
      label: `${idx + 1}. ${c.title}`.slice(0, 18),
      kind: c.isPinned ? 'primary' : 'default',
      value: { act: 'pick_conv', cid: c.id },
    }));
    const actionBtns = [
      { label: '✨ 在此项目新建对话', kind: 'primary', value: { act: 'new_in_project', pid: resolvedPid, pname: proj.name } },
      { label: '⬅️ 返回项目列表', kind: 'default', value: { act: 'show_projects' } },
      ...(b.pinnedConvId ? [{ label: '🔓 跟随桌面', kind: 'default', value: { act: 'use_auto' } }] : []),
    ];
    return {
      title: `${proj.isGlobal ? '🌐' : '📂'} ${proj.name} (${convs.length} 个对话)`,
      markdown:
        `${pathLine}${rows}\n\n` +
        `💡 点击对话按钮即可**后台静默锁定**（不切电脑桌面），或点「在此项目新建对话」；也可直接回复序号 \`1\`–\`${Math.max(1, convs.length)}\`。`,
      buttons: [...convBtns, ...actionBtns],
    };
  }

  async function buildConvsCardSpec(platform, rt) {
    const b = bindings[platform] || bindings.feishu;
    const res = await rt.listConversations({ pinnedConvId: b.pinnedConvId || '' });
    const convs = Array.isArray(res?.conversations) ? res.conversations : [];
    lastListedConvs.set(platform, convs);
    activePickMenu.set(platform, { kind: 'convs', items: convs, expiresAt: Date.now() + 3 * 60_000 });
    if (!convs.length) {
      return {
        title: '💬 Antigravity 对话列表',
        markdown: '暂未扫描到 Antigravity 对话记录，发 `/new 你的需求` 可直接在后台静默新建对话。',
        buttons: [{ label: '✨ 新建对话', kind: 'primary', value: { act: 'new_in_project', pid: '', pname: '全局对话' } }],
      };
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
    const convBtns = convs.slice(0, 6).map((c, idx) => ({
      label: `${idx + 1}. ${c.title}`.slice(0, 18),
      kind: c.isPinned ? 'primary' : 'default',
      value: { act: 'pick_conv', cid: c.id },
    }));
    const footerBtns = [
      { label: '📂 按项目选', kind: 'default', value: { act: 'show_projects' } },
      { label: '✨ 新建对话', kind: 'default', value: { act: 'new_in_project', pid: '', pname: '全局对话' } },
      ...(b.pinnedConvId ? [{ label: '🔓 跟随桌面', kind: 'default', value: { act: 'use_auto' } }] : []),
    ];
    return {
      title: `💬 Antigravity 对话列表 (${convs.length})`,
      markdown:
        `${activeLine}${rows.join('\n')}\n\n` +
        `💡 直接**点击下方按钮**或回复序号 \`1\`–\`${convs.length}\` 即可**后台静默锁定**（不切电脑界面）；点「按项目选」可按工作区浏览并新建。`,
      buttons: [...convBtns, ...footerBtns],
    };
  }

  async function pinConversationAndBuildSpec(platform, rt, targetId, hint = null) {
    const b = bindings[platform] || bindings.feishu;
    b.pinnedConvId = targetId;
    pendingNewConv.delete(platform);
    activePickMenu.delete(platform);
    saveBindings();
    onChanged?.();
    const resolved = typeof rt.resolveConversation === 'function'
      ? await rt.resolveConversation(targetId).catch(() => null)
      : null;
    const title = resolved?.title || hint?.title || '';
    const workspace = resolved?.workspace || hint?.workspace || '';
    const labelMd = formatConvBadge({ convId: targetId, title, workspace });
    addLog(platform, `已后台静默锁定对话 ${title || targetId.slice(0, 8)}`);
    return {
      toastText: `🔇 已后台锁定：${(title || targetId.slice(0, 8)).slice(0, 20)}`,
      title: '✅ 已后台静默切换对话',
      markdown:
        `🔇 **已在后台静默锁定目标对话**（电脑桌面保持当前画面不变）\n\n` +
        `📌 当前连线：${labelMd}\n\n` +
        `接下来直接发文字会静默投递给该对话在后台执行，完成后自动推送回复给你。`,
      buttons: [
        { label: '📂 换项目', kind: 'default', value: { act: 'show_projects' } },
        { label: '🖥️ 桌面打开', kind: 'default', value: { act: 'open_desktop' } },
        { label: '🔓 跟随桌面', kind: 'default', value: { act: 'use_auto' } },
      ],
    };
  }

  async function handleCardAction({ platform = 'feishu', userId = '', chatId = '', actionValue = {} } = {}) {
    const b = bindings[platform];
    if (!b) return { toast: { type: 'error', content: '未知平台' } };
    if (b.allowedUserIds.length > 0 && userId && !b.allowedUserIds.includes(userId)) {
      return { toast: { type: 'warning', content: '无权操作：仅限已配对的机主点击' } };
    }
    if (chatId && b.pushChatId !== chatId) {
      b.pushChatId = chatId;
      saveBindings();
    }
    const rt = getRemoteRuntime?.();
    if (!rt) {
      return { toast: { type: 'error', content: 'Sidecar 遥控桥接尚未就绪' } };
    }
    const val = (actionValue && typeof actionValue === 'object') ? actionValue : {};
    const act = String(val.act || '').trim();
    const packCard = (spec, toastType = 'success', toastMsg = '') => ({
      toast: toastMsg ? { type: toastType, content: toastMsg } : undefined,
      title: spec.title,
      markdown: spec.markdown,
      buttons: spec.buttons || [],
      feishuCard: buildFeishuInteractiveCard(spec),
      wecomCard: buildWecomButtonCard(spec),
      fallbackChatId: b.pushChatId || '',
    });

    if (act === 'show_projects') {
      const spec = await buildProjectsCardSpec(platform, rt);
      return packCard(spec, 'info', '已加载项目列表');
    }
    if (act === 'pick_project') {
      const pid = String(val.pid || '').trim() || 'outside-of-project';
      const spec = await buildProjectDetailCardSpec(platform, rt, pid);
      return packCard(spec, 'info', '已打开项目对话');
    }
    if (act === 'show_convs') {
      const spec = await buildConvsCardSpec(platform, rt);
      return packCard(spec, 'info', '已加载对话列表');
    }
    if (act === 'pick_conv') {
      const rawCid = String(val.cid || '').trim();
      let cid = rawCid;
      const list = lastListedConvs.get(platform) || [];
      const found = list.find(c => c.id === rawCid || c.id.startsWith(rawCid));
      if (found?.id) cid = found.id;
      if (!cid) return { toast: { type: 'warning', content: '未找到目标对话' } };
      const spec = await pinConversationAndBuildSpec(platform, rt, cid, found || null);
      return packCard(spec, 'success', spec.toastText);
    }
    if (act === 'new_in_project') {
      const rawPid = String(val.pid || '').trim();
      let pid = rawPid === 'outside-of-project' ? '' : rawPid;
      let pname = String(val.pname || '').trim();
      if (pid) {
        const plist = lastListedProjects.get(platform) || [];
        const pfound = plist.find(p => p.projectId === pid || p.projectId.startsWith(pid));
        if (pfound) {
          pid = pfound.isGlobal ? '' : pfound.projectId;
          if (!pname) pname = pfound.name;
        }
      }
      if (!pname) pname = pid ? `项目 ${pid.slice(0, 8)}` : '全局对话';
      pendingNewConv.set(platform, { projectId: pid, projectName: pname });
      activePickMenu.delete(platform);
      const spec = {
        title: `✨ 准备在「${pname}」新建后台对话`,
        markdown:
          `🔇 **已进入「${pname}」后台静默新建模式**（不会切换电脑桌面画面）\n\n` +
          `请直接发送你的第一条任务或问题，我会在 **${pname}** 下自动创建全新对话并锁定连接，完成后推回结果。`,
        buttons: [
          { label: '⬅️ 返回项目列表', kind: 'default', value: { act: 'show_projects' } },
          { label: '💬 返回对话列表', kind: 'default', value: { act: 'show_convs' } },
        ],
      };
      return packCard(spec, 'success', `请直接发送首条消息（${pname}）`);
    }
    if (act === 'use_auto') {
      b.pinnedConvId = '';
      pendingNewConv.delete(platform);
      activePickMenu.delete(platform);
      saveBindings();
      onChanged?.();
      const cur = typeof rt.getActiveConversation === 'function' ? await rt.getActiveConversation({ targetConvId: '' }).catch(() => null) : null;
      const curLine = cur?.convId ? `\n📌 当前桌面对话：${formatConvBadge(cur)}` : '';
      const spec = {
        title: '🔓 已恢复跟随桌面对话',
        markdown: `🔓 **已取消后台锁定**，后续消息将默认静默投递到电脑当前激活的对话。${curLine}`,
        buttons: QUICK_NAV_BUTTONS,
      };
      return packCard(spec, 'success', '已恢复跟随桌面对话');
    }
    if (act === 'open_desktop') {
      const targetId = b.pinnedConvId || '';
      if (!targetId) return { toast: { type: 'info', content: '当前已在跟随桌面对话' } };
      if (typeof rt.openConversationOnDesktop !== 'function') return { toast: { type: 'warning', content: '暂不支持桌面打开' } };
      const sw = await rt.openConversationOnDesktop(targetId);
      if (!sw?.ok) return { toast: { type: 'error', content: sw?.error || '桌面打开失败' } };
      return { toast: { type: 'success', content: `已在桌面打开：${(sw.title || targetId.slice(0, 8)).slice(0, 20)}` } };
    }
    if (act === 'show_status') {
      const st = await rt.getStatusMarkdown({ targetConvId: b.pinnedConvId || '' });
      const spec = {
        title: '📊 Antigravity 实时状态',
        markdown: st,
        buttons: [
          { label: '📂 切换项目', kind: 'default', value: { act: 'show_projects' } },
          { label: '💬 切换对话', kind: 'default', value: { act: 'show_convs' } },
          { label: '📸 桌面截屏', kind: 'default', value: { act: 'shot' } },
          { label: '📜 完整对话长图', kind: 'default', value: { act: 'shot_full' } },
        ],
      };
      return packCard(spec, 'info', '已刷新实时状态');
    }
    if (act === 'approve') {
      const res = await rt.triggerAction('approve', { targetConvId: b.pinnedConvId || '' });
      if (!res?.ok) return { toast: { type: 'warning', content: (res?.error || '未检测到待审批按钮').slice(0, 40) } };
      const spec = {
        title: '✅ 远程审批已放行',
        markdown: `✅ 已在桌面端点击审批按钮：**${res.label || '允许/继续'}**，任务继续执行中。`,
        buttons: QUICK_NAV_BUTTONS,
      };
      return packCard(spec, 'success', `已放行：${res.label || '允许'}`);
    }
    if (act === 'shot' || act === 'shot_full') {
      const isFull = act === 'shot_full';
      const targetChat = chatId || b.pushChatId || '';
      // For full-conversation stitched screenshots, ACK the Feishu card callback immediately
      // (<3s Feishu limit) and push the stitched image asynchronously so it is never dropped.
      if (isFull && platform === 'feishu' && targetChat) {
        void (async () => {
          try {
            const shot = await rt.captureScreenshot({ mode: 'full' });
            if (!shot?.ok || !shot.buffer) {
              await feishu.sendMarkdown(targetChat, `截屏失败：${shot?.error || '未能捕获完整对话长图'}`, { title: '完整对话截屏失败', receiveIdType: 'chat_id' });
              return;
            }
            const kb = Math.round(shot.buffer.length / 1024);
            const note = `📜 已捕获当前对话完整长图（${kb} KB${shot.tiles > 1 ? ` · 共拼接 ${shot.tiles} 屏` : ''}${shot.truncatedTop ? ' · 对话过长已取最近部分' : ''}）`;
            await feishu.sendMarkdown(targetChat, note, { title: 'Antigravity 完整对话长图', receiveIdType: 'chat_id' });
            await feishu.sendImage(targetChat, shot.buffer, 'chat_id');
          } catch (err) {
            addLog('feishu', `完整对话长图发送失败: ${err?.message || err}`);
          }
        })();
        return { toast: { type: 'info', content: '📜 正在拼接完整对话长图，稍后自动发出…' } };
      }
      const shot = await rt.captureScreenshot({ mode: isFull ? 'full' : 'viewport' });
      if (!shot?.ok || !shot.buffer) return { toast: { type: 'error', content: shot?.error || '截屏失败' } };
      return {
        toast: { type: 'success', content: isFull ? '📜 已捕获完整对话长图，正在发送…' : '📸 已捕获桌面画面，正在发送图片…' },
        imageJpeg: shot.buffer,
        fallbackChatId: targetChat,
      };
    }
    return { toast: { type: 'info', content: '已收到操作' } };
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
        { title: 'AGY Beautify 远程绑定成功', buttons: platform === 'feishu' ? QUICK_NAV_BUTTONS : [] },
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
        `- \`项目\` / \`对话\`：打开交互卡片，点按钮或回数字切换项目/对话\n` +
        `- \`/new [需求]\`：后台静默新建对话\n` +
        `- \`/status\`：查看当前对话、运行状态、花费与配额\n` +
        `- \`/approve\` / \`/cancel\`：远程审批放行 / 中止任务\n` +
        `- \`/shot\`：截一张桌面实时画面发回\n` +
        `- \`/dsh on|off\`：开关外部 DSH 子代理`,
        { title: 'AGY Beautify 远程绑定成功', buttons: platform === 'feishu' ? QUICK_NAV_BUTTONS : [] },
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
        `- \`项目\`（或 \`/projects\` / \`/p\`）：弹出**项目交互卡片**，点按钮切换项目或在指定项目下新建对话\n` +
        `- \`对话\`（或 \`/list\` / \`列表\`）：弹出**对话交互卡片**，点按钮或直接回复数字 \`1/2/3\` 后台静默切换\n` +
        `- \`/use 序号或关键词\`（或 \`切换 2\`）：**仅在后台静默切换**手机连线目标，电脑界面保持不动\n` +
        `- \`/use auto\`（或 \`跟随桌面\`）：取消后台锁定，默认跟随电脑当前对话\n` +
        `- \`/new [首条指令]\`（或 \`新建 ...\`）：**后台静默新建对话**并自动锁定（不切电脑桌面）\n` +
        `- \`/open\`（或 \`桌面打开\`）：需要时手动把当前锁定对话展示到电脑屏幕\n` +
        `- \`/status\`（或 \`状态\`）：当前连接对话、运行状态、今日花费、5h/周配额、DSH 状态\n` +
        `- \`/shot\`（或 \`截图\`）：截取当前桌面 Antigravity 实时画面；\`/shot full\`（或 \`长截图\`）截取整个对话长图\n` +
        `- \`/approve\`（或 \`同意\`）：点击桌面审批放行按钮\n` +
        `- \`/cancel\`（或 \`停止\`）：中止桌面正在执行的任务\n` +
        `- \`/compact\`：触发 \`/compact\` 上下文压缩\n` +
        `- \`/dsh on\` / \`/dsh off\`：开启或关闭当前会话外部子代理`,
        {
          title: 'AGY Beautify 远程指令手册（交互卡片 + 后台静默）',
          buttons: platform === 'feishu' ? QUICK_NAV_BUTTONS : [],
        },
      );
      return;
    }

    // /projects | 项目 | 切项目 | 选择项目 — interactive project picker card!
    if (lower === '/projects' || lower === '/project' || lower === '/p' || lower === '项目' || lower === '切项目' || lower === '切换项目' || lower === '选择项目' || lower === '项目列表') {
      const spec = await buildProjectsCardSpec(platform, rt);
      await reply(spec.markdown, { title: spec.title, buttons: spec.buttons });
      return;
    }

    // /list — interactive conversation picker card!
    if (lower === '/list' || lower === '/convs' || lower === '对话' || lower === '列表' || lower === '会话' || lower === '查看对话') {
      if (typeof rt.listConversations !== 'function') {
        await reply('当前版本暂不支持对话列表查询，请升级重启侧边栏。', { title: '对话列表' });
        return;
      }
      const spec = await buildConvsCardSpec(platform, rt);
      await reply(spec.markdown, { title: spec.title, buttons: spec.buttons });
      return;
    }

    // Direct numeric reply (1..9) right after viewing a Project or Conversation card (zero-friction fallback!)
    if (/^[1-9]\d?$/.test(trimmed)) {
      const menu = activePickMenu.get(platform);
      if (menu && Date.now() < menu.expiresAt && Array.isArray(menu.items)) {
        const idx = Number(trimmed) - 1;
        if (idx >= 0 && idx < menu.items.length) {
          const picked = menu.items[idx];
          if (menu.kind === 'projects' && picked?.projectId) {
            const spec = await buildProjectDetailCardSpec(platform, rt, picked.projectId);
            await reply(spec.markdown, { title: spec.title, buttons: spec.buttons });
            return;
          }
          if ((menu.kind === 'convs' || menu.kind === 'project_convs') && picked?.id) {
            const spec = await pinConversationAndBuildSpec(platform, rt, picked.id, picked);
            await reply(spec.markdown, { title: spec.title, buttons: spec.buttons });
            return;
          }
        }
      }
    }

    // /use auto | 跟随桌面 | 取消锁定 — return to follow-desktop mode
    if (/^(?:\/use\s+(?:auto|desktop|none|reset|off)|跟随桌面|取消锁定|解除锁定)$/i.test(trimmed)) {
      b.pinnedConvId = '';
      pendingNewConv.delete(platform);
      activePickMenu.delete(platform);
      saveBindings();
      onChanged?.();
      const cur = typeof rt.getActiveConversation === 'function' ? await rt.getActiveConversation({ targetConvId: '' }).catch(() => null) : null;
      const curLine = cur?.convId ? `\n📌 当前桌面对话：${formatConvBadge(cur)}` : '';
      await reply(
        `🔓 **已取消后台锁定**，后续消息将默认静默投递到电脑当前激活的对话。${curLine}`,
        { title: '已恢复跟随桌面对话', buttons: QUICK_NAV_BUTTONS },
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
        await reply(`未找到匹配「${query}」的对话。可点下方按钮或发送 \`项目\` / \`对话\` 选择。`, {
          title: '未找到目标对话',
          buttons: QUICK_NAV_BUTTONS,
        });
        return;
      }
      const spec = await pinConversationAndBuildSpec(platform, rt, targetId, target);
      await reply(spec.markdown, { title: spec.title, buttons: spec.buttons });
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
        pendingNewConv.set(platform, { projectId: '', projectName: '全局对话' });
        await reply(
          `✨ **已进入后台静默新建模式**（不会切换电脑桌面画面）\n\n` +
          `请直接发送你的第一条任务或问题，我会在后台创建全新的 Antigravity 对话并自动锁定连接；如果想在指定项目下新建，可先点下方「按项目选」。`,
          {
            title: '准备后台新建对话',
            buttons: [
              { label: '📂 按项目选再新建', kind: 'primary', value: { act: 'show_projects' } },
              { label: '💬 返回对话列表', kind: 'default', value: { act: 'show_convs' } },
            ],
          },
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
      await reply(st, {
        title: '📊 Antigravity 实时状态',
        buttons: platform === 'feishu'
          ? [
            { label: '📂 切换项目', kind: 'default', value: { act: 'show_projects' } },
            { label: '💬 切换对话', kind: 'default', value: { act: 'show_convs' } },
            { label: '📸 桌面截屏', kind: 'default', value: { act: 'shot' } },
            { label: '📜 完整对话长图', kind: 'default', value: { act: 'shot_full' } },
          ]
          : [],
      });
      return;
    }

    // /shot [full]
    const isFullShotCmd = lower === '/shot full' || lower === '/shot all' || lower === '/shot long' || lower === '/shot 长图'
      || lower === '完整截图' || lower === '长截图' || lower === '全对话截图' || lower === '对话长图' || lower === '长图';
    if (lower === '/shot' || lower === '截图' || lower === '看屏' || isFullShotCmd) {
      const shot = await rt.captureScreenshot({ mode: isFullShotCmd ? 'full' : 'viewport' });
      if (!shot?.ok || !shot.buffer) {
        await reply(`截屏失败：${shot?.error || '未连接到 Antigravity 调试端口'}`, { title: '截屏失败' });
        return;
      }
      const cur = typeof rt.getActiveConversation === 'function' ? await rt.getActiveConversation({ targetConvId: '' }).catch(() => null) : null;
      const convLine = cur?.convId ? `\n🖥️ 桌面当前画面：${formatConvBadge(cur)}` : '';
      const pinNote = b.pinnedConvId && cur?.convId && b.pinnedConvId !== cur.convId
        ? `\n🔇 手机后台锁定：\`${b.pinnedConvId.slice(0, 8)}\`（与桌面独立运行；如需截锁定对话，可先点「桌面打开」或发 \`/open\`）`
        : '';
      const sizeKb = Math.round(shot.buffer.length / 1024);
      const summaryLine = isFullShotCmd
        ? `📜 已捕获当前对话完整长图（${sizeKb} KB${shot.tiles > 1 ? ` · 共拼接 ${shot.tiles} 屏` : ''}${shot.truncatedTop ? ' · 对话过长已取最近部分' : ''}）`
        : `📸 已捕获当前桌面 Antigravity 实时画面（${sizeKb} KB）`;
      await reply(`${summaryLine}${convLine}${pinNote}`, {
        title: isFullShotCmd ? 'Antigravity 完整对话长图' : 'Antigravity 实时画面',
        imageJpeg: shot.buffer,
        buttons: platform === 'feishu' && !isFullShotCmd
          ? [
            { label: '📜 截取完整对话长图', kind: 'primary', value: { act: 'shot_full' } },
            { label: '📸 重新截屏', kind: 'default', value: { act: 'shot' } },
          ]
          : [],
      });
      return;
    }

    // /approve
    if (lower === '/approve' || lower === '同意' || lower === '批准' || lower === '放行') {
      const res = await rt.triggerAction('approve', { targetConvId: b.pinnedConvId || '' });
      await reply(res?.ok ? `✅ 已在桌面端点击审批按钮：**${res.label || '允许/继续'}**` : `⚠️ ${res?.error || '当前页面未检测到待审批按钮'}`, {
        title: res?.ok ? '远程审批已放行' : '未发现待审批弹窗',
      });
      return;
    }

    // /cancel
    if (lower === '/cancel' || lower === '停止' || lower === '取消') {
      const res = await rt.triggerAction('cancel', { targetConvId: b.pinnedConvId || '' });
      await reply(res?.ok ? '🛑 已发送中止指令停止当前任务。' : `⚠️ ${res?.error || '当前没有正在运行的任务'}`, {
        title: '远程任务控制',
      });
      return;
    }

    // /compact
    if (lower === '/compact' || lower === '压缩') {
      const res = await rt.triggerAction('compact', { targetConvId: b.pinnedConvId || '' });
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

    // If user previously ran bare `/new` or clicked "在此项目新建对话", create the background conversation with this first prompt!
    const pendingNew = pendingNewConv.get(platform);
    if (pendingNew && typeof rt.newConversation === 'function') {
      pendingNewConv.delete(platform);
      const targetPid = typeof pendingNew === 'object' ? String(pendingNew.projectId || '').trim() : '';
      const targetPname = typeof pendingNew === 'object' ? String(pendingNew.projectName || '').trim() : '';
      const nw = await rt.newConversation(trimmed, { projectId: targetPid, platform });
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
        workspace: nw.workspace || targetPname || '',
      });
      await reply(
        `🔇 **已在后台静默新建对话并开始执行**（电脑桌面不受影响）\n\n` +
        `📌 已自动锁定：${labelMd}\n` +
        `> ${trimmed.slice(0, 300)}${trimmed.length > 300 ? '…' : ''}\n\n` +
        `本轮完成后会自动把回复推回给你。`,
        {
          title: '已后台新建对话并执行',
          buttons: platform === 'feishu' ? QUICK_NAV_BUTTONS : [],
        },
      );
      return;
    }

    // Default: deliver silently in background to pinned conversation (or desktop active if unpinned)
    const sendRes = await rt.sendPrompt(trimmed, { targetConvId: b.pinnedConvId || '', platform });
    if (!sendRes?.ok) {
      await reply(`⚠️ 投递失败：${sendRes?.error || '未能投递到目标 Antigravity 对话'}`, { title: '指令投递失败', buttons: QUICK_NAV_BUTTONS });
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
      `本轮完成后会自动把结果推回给你（点下方按钮或发 \`项目\` / \`对话\` 可随时切换目标）。`,
      {
        title: sendRes.mode === 'background' ? '已后台静默投递' : '已开始执行',
        buttons: platform === 'feishu' ? QUICK_NAV_BUTTONS : [],
      },
    );
  }

  async function pushNotification({ event = 'turn_done', title, markdown, convId = '', buttons = [], feishuOnlyButtons = false }) {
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
      const r = await feishu.sendMarkdown(bindings.feishu.pushChatId, markdown, { title, buttons }).catch(e => ({ ok: false, error: e.message }));
      results.push({ target: 'feishu', ...r });
    }
    if (wecom.state === 'connected' && bindings.wecom.pushChatId && matchesPlatformPin('wecom')) {
      const wecomBtns = feishuOnlyButtons ? [] : buttons;
      const r = await wecom.sendProactive(bindings.wecom.pushChatId, markdown, title, { buttons: wecomBtns }).catch(e => ({ ok: false, error: e.message }));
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
    return await pushNotification({
      event: 'turn_done',
      title: '✅ Antigravity 任务已完成',
      markdown: md,
      convId,
      buttons: QUICK_NAV_BUTTONS,
      feishuOnlyButtons: true,
    });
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
      `点击下方「远程放行」或回复 \`/approve\` 即可放行，点「查看桌面」或回复 \`/shot\` 可截屏确认。`;
    return await pushNotification({
      event: 'approval',
      title: '⚠️ Antigravity 等待审批确认',
      markdown: md,
      convId,
      buttons: [
        { label: '✅ 远程放行', kind: 'primary', value: { act: 'approve' } },
        { label: '📸 查看桌面', kind: 'default', value: { act: 'shot' } },
      ],
    });
  }

  async function sendTestNotification(target = 'all') {
    const title = '🔔 AGY Beautify 远程桥接连通测试';
    const md = `如果你看到这条消息，说明本机 **Antigravity ↔ AGY Beautify** 远程通道已经打通！\n- 点击下方按钮（或发送 \`项目\` / \`对话\`）可随时在后台静默切换项目与对话\n- 发送 \`/status\` 可查询实时状态与配额，发送 \`/shot\` 可查看桌面画面`;
    const results = [];
    if ((target === 'all' || target === 'webhook') && secrets.webhookUrl) {
      results.push({ target: 'webhook', ...(await sendGroupWebhook(secrets.webhookUrl, title, md, fetchImpl)) });
    }
    if ((target === 'all' || target === 'feishu') && feishu.state === 'connected') {
      if (bindings.feishu.pushChatId) {
        results.push({ target: 'feishu', ...(await feishu.sendMarkdown(bindings.feishu.pushChatId, md, { title, buttons: QUICK_NAV_BUTTONS })) });
      } else {
        results.push({ target: 'feishu', ok: false, error: '飞书已连线，但尚未发送 6 位配对码绑定接收会话' });
      }
    }
    if ((target === 'all' || target === 'wecom') && wecom.state === 'connected') {
      if (bindings.wecom.pushChatId) {
        results.push({ target: 'wecom', ...(await wecom.sendProactive(bindings.wecom.pushChatId, md, title, { buttons: QUICK_NAV_BUTTONS })) });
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
    _handleCardActionForTest: handleCardAction,
  };
}
