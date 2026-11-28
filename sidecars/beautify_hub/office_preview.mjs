/**
 * Zero-dependency Office document preview engine for AGY Beautify.
 * Parses OOXML (.docx / .xlsx / .pptx) and tabular (.csv / .tsv) files locally
 * using only Node.js built-in modules (node:zlib, node:fs, node:path).
 */
import { readFileSync, statSync } from 'node:fs';
import { basename, extname, posix as posixPath } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { uriOrPathToLocal } from './path_utils.mjs';

export const OFFICE_PREVIEW_EXTS = new Set([
  '.docx', '.xlsx', '.pptx',
  '.csv', '.tsv',
  '.doc', '.xls', '.ppt',
  '.wps', '.et', '.dps',
  '.odt', '.ods', '.odp', '.rtf',
]);

const MAX_FILE_BYTES = 45 * 1024 * 1024;
const MAX_MEDIA_TOTAL_BYTES = 12 * 1024 * 1024;
const MAX_SINGLE_MEDIA_BYTES = 4 * 1024 * 1024;
const MAX_XLSX_ROWS = 450;
const MAX_XLSX_COLS = 60;
const MAX_PPTX_SLIDES = 80;

const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
};

const FORMAT_META = {
  '.docx': { kind: 'docx', label: 'Word 文档', badge: 'DOCX', accent: '#2563eb' },
  '.xlsx': { kind: 'xlsx', label: 'Excel 表格', badge: 'XLSX', accent: '#16a34a' },
  '.pptx': { kind: 'pptx', label: 'PowerPoint 演示文稿', badge: 'PPTX', accent: '#ea580c' },
  '.csv': { kind: 'csv', label: 'CSV 表格', badge: 'CSV', accent: '#0d9488' },
  '.tsv': { kind: 'csv', label: 'TSV 表格', badge: 'TSV', accent: '#0d9488' },
  '.doc': { kind: 'legacy', label: 'Word 旧版二进制文档 (.doc)', badge: 'DOC', accent: '#2563eb' },
  '.xls': { kind: 'legacy', label: 'Excel 旧版二进制表格 (.xls)', badge: 'XLS', accent: '#16a34a' },
  '.ppt': { kind: 'legacy', label: 'PowerPoint 旧版演示文稿 (.ppt)', badge: 'PPT', accent: '#ea580c' },
  '.wps': { kind: 'legacy', label: 'WPS 文字文档 (.wps)', badge: 'WPS', accent: '#2563eb' },
  '.et': { kind: 'legacy', label: 'WPS 表格 (.et)', badge: 'ET', accent: '#16a34a' },
  '.dps': { kind: 'legacy', label: 'WPS 演示 (.dps)', badge: 'DPS', accent: '#ea580c' },
  '.odt': { kind: 'legacy', label: 'OpenDocument 文字 (.odt)', badge: 'ODT', accent: '#2563eb' },
  '.ods': { kind: 'legacy', label: 'OpenDocument 表格 (.ods)', badge: 'ODS', accent: '#16a34a' },
  '.odp': { kind: 'legacy', label: 'OpenDocument 演示 (.odp)', badge: 'ODP', accent: '#ea580c' },
  '.rtf': { kind: 'legacy', label: '富文本文档 (.rtf)', badge: 'RTF', accent: '#6366f1' },
};

export function isOfficePreviewable(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return false;
  const cleaned = rawPath.split(/[?#]/)[0].trim();
  const ext = extname(cleaned).toLowerCase();
  return OFFICE_PREVIEW_EXTS.has(ext);
}

export function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function decodeXmlEntities(str) {
  if (!str || !str.includes('&')) return str || '';
  return str.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, ent) => {
    if (ent === 'amp') return '&';
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const code = parseInt(ent.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    }
    if (ent.startsWith('#')) {
      const code = parseInt(ent.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    }
    return `&${ent};`;
  });
}

// ---------------- Pure JS ZIP Reader (Stored + Deflate) ----------------

export function readZipArchive(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('无效的 Office ZIP 压缩容器');
  }
  // Locate End of Central Directory (0x06054b50)
  const minPos = Math.max(0, buf.length - 65557);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    throw new Error('文件损坏或不是标准 OOXML (.docx/.xlsx/.pptx) 格式');
  }

  let cdSize = buf.readUInt32LE(eocdPos + 12);
  let cdOffset = buf.readUInt32LE(eocdPos + 16);
  let totalEntries = buf.readUInt16LE(eocdPos + 10);

  // Basic ZIP64 EOCD Locator support if fields are 0xFFFFFFFF / 0xFFFF
  if (cdOffset === 0xffffffff && eocdPos >= 20 && buf.readUInt32LE(eocdPos - 20) === 0x07064b50) {
    const zip64EocdOff = Number(buf.readBigUInt64LE(eocdPos - 12));
    if (zip64EocdOff >= 0 && zip64EocdOff + 56 <= buf.length && buf.readUInt32LE(zip64EocdOff) === 0x06064b50) {
      totalEntries = Number(buf.readBigUInt64LE(zip64EocdOff + 32));
      cdSize = Number(buf.readBigUInt64LE(zip64EocdOff + 40));
      cdOffset = Number(buf.readBigUInt64LE(zip64EocdOff + 48));
    }
  }

  const entries = new Map();
  const entriesLower = new Map();
  let pos = cdOffset;
  const cdEnd = Math.min(buf.length, cdOffset + cdSize);
  let count = 0;

  while (pos + 46 <= cdEnd && count < Math.max(totalEntries, 10000)) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    let compSize = buf.readUInt32LE(pos + 20);
    let uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    let localOff = buf.readUInt32LE(pos + 42);

    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8').replace(/\\/g, '/').replace(/^\/+/, '');

    // Handle ZIP64 extra field if needed
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOff === 0xffffffff) {
      let exPos = pos + 46 + nameLen;
      const exEnd = exPos + extraLen;
      while (exPos + 4 <= exEnd) {
        const hid = buf.readUInt16LE(exPos);
        const hsz = buf.readUInt16LE(exPos + 2);
        if (hid === 0x0001) {
          let p = exPos + 4;
          if (uncompSize === 0xffffffff && p + 8 <= exPos + 4 + hsz) { uncompSize = Number(buf.readBigUInt64LE(p)); p += 8; }
          if (compSize === 0xffffffff && p + 8 <= exPos + 4 + hsz) { compSize = Number(buf.readBigUInt64LE(p)); p += 8; }
          if (localOff === 0xffffffff && p + 8 <= exPos + 4 + hsz) { localOff = Number(buf.readBigUInt64LE(p)); }
          break;
        }
        exPos += 4 + hsz;
      }
    }

    const meta = { name: rawName, method, compSize, uncompSize, localOff };
    entries.set(rawName, meta);
    entriesLower.set(rawName.toLowerCase(), meta);
    pos += 46 + nameLen + extraLen + commentLen;
    count++;
  }

  const getEntryBuffer = name => {
    const clean = String(name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const meta = entries.get(clean) || entriesLower.get(clean.toLowerCase());
    if (!meta) return null;
    const lh = meta.localOff;
    if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) return null;
    const lhNameLen = buf.readUInt16LE(lh + 26);
    const lhExtraLen = buf.readUInt16LE(lh + 28);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    const dataEnd = Math.min(buf.length, dataStart + meta.compSize);
    const slice = buf.subarray(dataStart, dataEnd);
    if (meta.method === 0) return Buffer.from(slice);
    if (meta.method === 8) return inflateRawSync(slice);
    throw new Error(`不支持的 ZIP 压缩算法: ${meta.method}`);
  };

  const getEntryText = name => {
    const b = getEntryBuffer(name);
    return b ? b.toString('utf8') : null;
  };

  const listNames = () => [...entries.keys()];

  return { entries, getEntryBuffer, getEntryText, listNames };
}

// ---------------- Lightweight Safe XML Tree Parser ----------------

export function parseXml(xml) {
  if (!xml || typeof xml !== 'string') return { tag: '#root', local: '#root', attrs: {}, children: [] };
  const s = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  const root = { tag: '#root', local: '#root', attrs: {}, children: [] };
  const stack = [root];
  const len = s.length;
  let i = 0;

  while (i < len) {
    const lt = s.indexOf('<', i);
    if (lt === -1) {
      if (i < len) {
        const txt = decodeXmlEntities(s.slice(i));
        if (txt) stack[stack.length - 1].children.push({ text: txt });
      }
      break;
    }
    if (lt > i) {
      const txt = decodeXmlEntities(s.slice(i, lt));
      if (txt) stack[stack.length - 1].children.push({ text: txt });
    }
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (s.startsWith('<![CDATA[', lt)) {
      const end = s.indexOf(']]>', lt + 9);
      const data = end === -1 ? s.slice(lt + 9) : s.slice(lt + 9, end);
      if (data) stack[stack.length - 1].children.push({ text: data });
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (s.startsWith('<?', lt)) {
      const end = s.indexOf('?>', lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (s.startsWith('<!', lt)) {
      const end = s.indexOf('>', lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }
    if (s[lt + 1] === '/') {
      const gt = s.indexOf('>', lt + 2);
      if (gt === -1) break;
      const closeTag = s.slice(lt + 2, gt).trim();
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k].tag === closeTag || stack[k].local === closeTag) {
          stack.length = k;
          break;
        }
      }
      i = gt + 1;
      continue;
    }

    // Parse start tag & attributes cleanly (respecting quotes)
    let p = lt + 1;
    while (p < len && !/[\s/>]/.test(s[p])) p++;
    const tag = s.slice(lt + 1, p);
    const colon = tag.indexOf(':');
    const local = colon >= 0 ? tag.slice(colon + 1) : tag;
    const attrs = {};
    let selfClosing = false;

    while (p < len) {
      while (p < len && /\s/.test(s[p])) p++;
      if (p >= len) break;
      if (s[p] === '/' && s[p + 1] === '>') {
        selfClosing = true;
        p += 2;
        break;
      }
      if (s[p] === '>') {
        p++;
        break;
      }
      const aStart = p;
      while (p < len && !/[\s=/>]/.test(s[p])) p++;
      const aName = s.slice(aStart, p);
      while (p < len && /\s/.test(s[p])) p++;
      let aVal = '';
      if (s[p] === '=') {
        p++;
        while (p < len && /\s/.test(s[p])) p++;
        const q = s[p];
        if (q === '"' || q === "'") {
          p++;
          const vStart = p;
          const qEnd = s.indexOf(q, p);
          if (qEnd === -1) { aVal = decodeXmlEntities(s.slice(vStart)); p = len; }
          else { aVal = decodeXmlEntities(s.slice(vStart, qEnd)); p = qEnd + 1; }
        } else {
          const vStart = p;
          while (p < len && !/[\s/>]/.test(s[p])) p++;
          aVal = decodeXmlEntities(s.slice(vStart, p));
        }
      }
      if (aName) {
        attrs[aName] = aVal;
        const ac = aName.indexOf(':');
        if (ac >= 0) attrs[aName.slice(ac + 1)] = aVal;
      }
    }

    const node = { tag, local, attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
    i = p;
  }

  return root;
}

function kidsOf(node, local) {
  if (!node?.children) return [];
  return node.children.filter(c => c.local === local);
}

function firstKid(node, local) {
  if (!node?.children) return null;
  return node.children.find(c => c.local === local) || null;
}

function findAll(node, local, out = []) {
  if (!node?.children) return out;
  for (const c of node.children) {
    if (c.local === local) out.push(c);
    if (c.children?.length) findAll(c, local, out);
  }
  return out;
}

function nodeText(node) {
  if (!node) return '';
  if (typeof node.text === 'string') return node.text;
  let out = '';
  for (const c of node.children || []) {
    if (typeof c.text === 'string') out += c.text;
    else if (c.children?.length) out += nodeText(c);
  }
  return out;
}

function parseRelationships(zip, relsPath, baseDir) {
  const xml = zip.getEntryText(relsPath);
  const map = new Map();
  if (!xml) return map;
  const doc = parseXml(xml);
  for (const rel of findAll(doc, 'Relationship')) {
    const id = rel.attrs.Id;
    const target = rel.attrs.Target || '';
    const mode = rel.attrs.TargetMode || '';
    const type = rel.attrs.Type || '';
    if (!id) continue;
    let resolved = target;
    if (mode !== 'External' && target && !target.startsWith('http://') && !target.startsWith('https://')) {
      resolved = target.startsWith('/')
        ? target.slice(1)
        : posixPath.normalize(posixPath.join(baseDir, target));
    }
    map.set(id, { id, target: resolved, rawTarget: target, mode, type });
  }
  return map;
}

function normalizeHexColor(val) {
  if (!val || typeof val !== 'string') return '';
  const clean = val.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(clean)) return '#' + clean.toLowerCase();
  if (/^[0-9a-fA-F]{8}$/.test(clean)) return '#' + clean.slice(2).toLowerCase();
  return '';
}

function loadMediaDataUri(zip, mediaPath, budget) {
  if (!mediaPath || budget.used >= MAX_MEDIA_TOTAL_BYTES) return null;
  if (budget.cache.has(mediaPath)) return budget.cache.get(mediaPath);
  const ext = extname(mediaPath).toLowerCase();
  const mime = IMAGE_MIME[ext];
  if (!mime) return null;
  const buf = zip.getEntryBuffer(mediaPath);
  if (!buf || !buf.length || buf.length > MAX_SINGLE_MEDIA_BYTES || budget.used + buf.length > MAX_MEDIA_TOTAL_BYTES) {
    return null;
  }
  budget.used += buf.length;
  const uri = `data:${mime};base64,${buf.toString('base64')}`;
  budget.cache.set(mediaPath, uri);
  return uri;
}

// ---------------- Word (.docx) Parser & HTML Renderer ----------------

const WORD_HIGHLIGHT_MAP = {
  yellow: '#fef08a',
  green: '#bbf7d0',
  cyan: '#a5f3fc',
  magenta: '#f5d0fe',
  blue: '#bfdbfe',
  red: '#fecaca',
  darkBlue: '#93c5fd',
  darkCyan: '#67e8f9',
  darkGreen: '#86efac',
  darkMagenta: '#e9d5ff',
  darkRed: '#fca5a5',
  darkYellow: '#fde047',
  darkGray: '#cbd5e1',
  lightGray: '#e2e8f0',
  black: '#1e293b',
};

function parseWordBorderObj(bNode) {
  if (!bNode) return null;
  const val = (bNode.attrs.val || '').toLowerCase();
  if (!val || val === 'none' || val === 'nil') return { style: 'none', widthPt: 0, color: 'transparent' };
  const sz = Number(bNode.attrs.sz);
  const widthPt = Number.isFinite(sz) && sz > 0 ? Math.max(0.5, Math.min(6, sz / 8)) : 0.75;
  const color = normalizeHexColor(bNode.attrs.color) || '#1f2937';
  const style = val === 'double' ? 'double' : val.includes('dash') ? 'dashed' : val.includes('dot') ? 'dotted' : 'solid';
  return { style, widthPt, color };
}

function parseBordersContainer(el) {
  if (!el) return {};
  const out = {};
  for (const side of ['top', 'bottom', 'left', 'right', 'insideH', 'insideV']) {
    const n = firstKid(el, side);
    if (n) out[side] = parseWordBorderObj(n);
  }
  return out;
}

function borderToCss(b) {
  if (!b) return '';
  if (b.style === 'none') return 'none';
  return `${b.widthPt.toFixed(2)}pt ${b.style} ${b.color}`;
}

function parseDocxStyles(zip) {
  const xml = zip.getEntryText('word/styles.xml');
  const raw = new Map();
  if (!xml) return { getStyle: () => null, defaultRPr: {}, defaultPPr: {} };
  const doc = parseXml(xml);

  const extractRPr = rPr => {
    if (!rPr) return {};
    const out = {};
    const b = firstKid(rPr, 'b');
    if (b) out.bold = b.attrs.val !== '0' && b.attrs.val !== 'false';
    const it = firstKid(rPr, 'i');
    if (it) out.italic = it.attrs.val !== '0' && it.attrs.val !== 'false';
    const u = firstKid(rPr, 'u');
    if (u) out.underline = Boolean(u.attrs.val && u.attrs.val !== 'none');
    const st = firstKid(rPr, 'strike') || firstKid(rPr, 'dstrike');
    if (st) out.strike = st.attrs.val !== '0' && st.attrs.val !== 'false';
    const sz = firstKid(rPr, 'sz');
    if (sz?.attrs?.val) {
      const halfPt = Number(sz.attrs.val);
      if (Number.isFinite(halfPt) && halfPt > 0) out.sizePt = halfPt / 2;
    }
    const color = firstKid(rPr, 'color');
    if (color?.attrs?.val) {
      const hex = normalizeHexColor(color.attrs.val);
      if (hex) out.color = hex;
    }
    const hl = firstKid(rPr, 'highlight');
    if (hl?.attrs?.val && WORD_HIGHLIGHT_MAP[hl.attrs.val]) {
      out.highlight = WORD_HIGHLIGHT_MAP[hl.attrs.val];
    }
    const shd = firstKid(rPr, 'shd');
    if (shd?.attrs?.fill) {
      const fill = normalizeHexColor(shd.attrs.fill);
      if (fill) out.bg = fill;
    }
    const va = firstKid(rPr, 'vertAlign');
    if (va?.attrs?.val) out.vertAlign = va.attrs.val;
    const rf = firstKid(rPr, 'rFonts');
    if (rf) {
      const f = rf.attrs.eastAsia || rf.attrs.ascii || rf.attrs.hAnsi || '';
      if (f) out.font = f;
    }
    return out;
  };

  const extractPPr = pPr => {
    if (!pPr) return {};
    const out = {};
    const jc = firstKid(pPr, 'jc');
    if (jc?.attrs?.val) {
      const v = jc.attrs.val.toLowerCase();
      if (v === 'center') out.align = 'center';
      else if (v === 'right' || v === 'end') out.align = 'right';
      else if (v === 'both' || v === 'distribute') out.align = 'justify';
      else out.align = 'left';
    }
    const sp = firstKid(pPr, 'spacing');
    if (sp) {
      if (sp.attrs.before && Number.isFinite(Number(sp.attrs.before))) out.spaceBeforePt = Number(sp.attrs.before) / 20;
      if (sp.attrs.after && Number.isFinite(Number(sp.attrs.after))) out.spaceAfterPt = Number(sp.attrs.after) / 20;
    }
    const ind = firstKid(pPr, 'ind');
    if (ind) {
      const left = Number(ind.attrs.left || ind.attrs.start);
      if (Number.isFinite(left) && left > 0) out.indentLeftPt = left / 20;
      const fl = Number(ind.attrs.firstLine);
      if (Number.isFinite(fl) && fl > 0) out.firstLinePt = fl / 20;
    }
    const shd = firstKid(pPr, 'shd');
    if (shd?.attrs?.fill) {
      const fill = normalizeHexColor(shd.attrs.fill);
      if (fill) out.bg = fill;
    }
    const pBdr = firstKid(pPr, 'pBdr');
    if (pBdr) out.borders = parseBordersContainer(pBdr);
    const ol = firstKid(pPr, 'outlineLvl');
    if (ol?.attrs?.val !== undefined && Number.isFinite(Number(ol.attrs.val))) {
      out.outlineLvl = Number(ol.attrs.val);
    }
    const np = firstKid(pPr, 'numPr');
    if (np) {
      const nid = firstKid(np, 'numId')?.attrs?.val;
      const ilvl = firstKid(np, 'ilvl')?.attrs?.val;
      if (nid !== undefined) out.numId = String(nid);
      out.numIlvl = ilvl !== undefined && Number.isFinite(Number(ilvl)) ? Number(ilvl) : 0;
    }
    return out;
  };

  let defaultRPr = {};
  let defaultPPr = {};
  const docDef = findAll(doc, 'docDefaults')[0];
  if (docDef) {
    defaultRPr = extractRPr(findAll(docDef, 'rPr')[0]);
    defaultPPr = extractPPr(findAll(docDef, 'pPr')[0]);
  }

  for (const st of findAll(doc, 'style')) {
    const id = st.attrs.styleId;
    if (!id) continue;
    const name = firstKid(st, 'name')?.attrs?.val || id;
    const basedOn = firstKid(st, 'basedOn')?.attrs?.val || '';
    const tblPr = firstKid(st, 'tblPr');
    const tblBorders = tblPr ? parseBordersContainer(firstKid(tblPr, 'tblBorders')) : null;
    raw.set(id, {
      id,
      type: st.attrs.type || '',
      name,
      basedOn,
      pPr: extractPPr(firstKid(st, 'pPr')),
      rPr: extractRPr(firstKid(st, 'rPr')),
      tblBorders,
    });
  }

  const resolved = new Map();
  const getStyle = id => {
    if (!id || !raw.has(id)) return null;
    if (resolved.has(id)) return resolved.get(id);
    const chain = [];
    const seen = new Set();
    let cur = id;
    while (cur && raw.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      chain.unshift(raw.get(cur));
      cur = raw.get(cur).basedOn;
    }
    const merged = { id, name: raw.get(id).name, type: raw.get(id).type, pPr: {}, rPr: {}, tblBorders: {} };
    for (const c of chain) {
      Object.assign(merged.pPr, c.pPr);
      Object.assign(merged.rPr, c.rPr);
      if (c.tblBorders) Object.assign(merged.tblBorders, c.tblBorders);
    }
    resolved.set(id, merged);
    return merged;
  };

  return { getStyle, defaultRPr, defaultPPr, extractRPr, extractPPr };
}

function parseDocxNumbering(zip) {
  const xml = zip.getEntryText('word/numbering.xml');
  const numToAbs = new Map();
  const absLevels = new Map();
  if (!xml) return { getLevel: () => null };
  const doc = parseXml(xml);
  for (const abs of findAll(doc, 'abstractNum')) {
    const aid = abs.attrs.abstractNumId;
    if (aid === undefined) continue;
    const lvls = new Map();
    for (const lvl of kidsOf(abs, 'lvl')) {
      const ilvl = Number(lvl.attrs.ilvl || 0);
      const numFmt = firstKid(lvl, 'numFmt')?.attrs?.val || 'bullet';
      const lvlText = firstKid(lvl, 'lvlText')?.attrs?.val || '';
      const start = Number(firstKid(lvl, 'start')?.attrs?.val || 1);
      lvls.set(ilvl, { numFmt, lvlText, start: Number.isFinite(start) ? start : 1 });
    }
    absLevels.set(String(aid), lvls);
  }
  for (const num of findAll(doc, 'num')) {
    const nid = num.attrs.numId;
    const aid = firstKid(num, 'abstractNumId')?.attrs?.val;
    if (nid !== undefined && aid !== undefined) numToAbs.set(String(nid), String(aid));
  }
  return {
    getLevel(numId, ilvl = 0) {
      const aid = numToAbs.get(String(numId));
      return aid ? (absLevels.get(aid)?.get(Number(ilvl) || 0) || null) : null;
    },
  };
}

function detectHeadingLevel(style) {
  if (!style) return 0;
  const hay = `${style.id} ${style.name}`.toLowerCase();
  if (/^title$|^标题$/i.test(style.id) || /^title$/i.test(style.name)) return 1;
  const m = hay.match(/(?:heading|标题)\s*([1-6])/i);
  if (m) return Number(m[1]);
  if (typeof style.pPr?.outlineLvl === 'number' && style.pPr.outlineLvl >= 0 && style.pPr.outlineLvl <= 5) {
    return style.pPr.outlineLvl + 1;
  }
  return 0;
}

function toRoman(n) {
  const vals = [[1000,'m'],[900,'cm'],[500,'d'],[400,'cd'],[100,'c'],[90,'xc'],[50,'l'],[40,'xl'],[10,'x'],[9,'ix'],[5,'v'],[4,'iv'],[1,'i']];
  let rem = Math.max(1, Math.min(3999, n));
  let s = '';
  for (const [v, sym] of vals) { while (rem >= v) { s += sym; rem -= v; } }
  return s;
}

function parseDocx(zip, fileName) {
  const docXml = zip.getEntryText('word/document.xml');
  if (!docXml) throw new Error('文档缺少 word/document.xml');
  const root = parseXml(docXml);
  const body = findAll(root, 'body')[0];
  if (!body) throw new Error('文档缺少正文内容');

  const rels = parseRelationships(zip, 'word/_rels/document.xml.rels', 'word');
  const styles = parseDocxStyles(zip);
  const numbering = parseDocxNumbering(zip);
  const mediaBudget = { used: 0, cache: new Map() };

  // Page size (default A4 595pt)
  let pageWidthPt = 595;
  const sectPr = firstKid(body, 'sectPr');
  const pgSz = sectPr ? firstKid(sectPr, 'pgSz') : null;
  if (pgSz?.attrs?.w && Number.isFinite(Number(pgSz.attrs.w))) {
    pageWidthPt = Math.max(420, Math.min(920, Math.round(Number(pgSz.attrs.w) / 20)));
  }

  const stats = { paragraphs: 0, tables: 0, images: 0, words: 0 };
  const outline = [];
  const listCounters = new Map();

  const renderRun = (rNode, baseRPr) => {
    const rStyleId = firstKid(firstKid(rNode, 'rPr'), 'rStyle')?.attrs?.val;
    const rStyle = rStyleId ? styles.getStyle(rStyleId) : null;
    const ownRPr = styles.extractRPr(firstKid(rNode, 'rPr'));
    const rp = { ...styles.defaultRPr, ...baseRPr, ...(rStyle?.rPr || {}), ...ownRPr };

    let inner = '';
    for (const c of rNode.children || []) {
      if (c.local === 't') {
        const txt = nodeText(c);
        stats.words += txt.replace(/\s+/g, '').length;
        inner += escHtml(txt);
      } else if (c.local === 'tab') {
        inner += '<span class="doc-tab">&emsp;&emsp;</span>';
      } else if (c.local === 'br') {
        inner += c.attrs.type === 'page' ? '<div class="doc-page-break"><span>分页符</span></div>' : '<br/>';
      } else if (c.local === 'cr') {
        inner += '<br/>';
      } else if (c.local === 'drawing' || c.local === 'pict') {
        const blips = findAll(c, 'blip');
        const imgDatas = findAll(c, 'imagedata');
        const rIds = [
          ...blips.map(b => b.attrs['r:embed'] || b.attrs.embed || b.attrs['r:link'] || b.attrs.link).filter(Boolean),
          ...imgDatas.map(im => im.attrs['r:id'] || im.attrs.id).filter(Boolean),
        ];
        const extent = findAll(c, 'extent')[0];
        let widthStyle = '';
        if (extent?.attrs?.cx && Number.isFinite(Number(extent.attrs.cx))) {
          const px = Math.round(Number(extent.attrs.cx) / 9525);
          if (px > 16 && px < 1400) widthStyle = ` style="width:min(100%, ${px}px)"`;
        }
        for (const rid of rIds) {
          const rel = rels.get(rid);
          if (!rel) continue;
          const uri = loadMediaDataUri(zip, rel.target, mediaBudget);
          if (uri) {
            stats.images++;
            inner += `<img class="doc-img" src="${uri}" alt=""${widthStyle} />`;
          }
        }
      }
    }
    if (!inner) return '';
    // Keep pure images unwrapped from span styling
    if (/^<img /.test(inner) && !inner.includes('<br/>')) return inner;

    const css = [];
    let isDarkInk = false;
    let isDarkBlueInk = false;
    if (rp.bold) css.push('font-weight:700');
    if (rp.italic) css.push('font-style:italic');
    const deco = [];
    if (rp.underline) deco.push('underline');
    if (rp.strike) deco.push('line-through');
    if (deco.length) css.push(`text-decoration:${deco.join(' ')}`);
    if (rp.sizePt) css.push(`font-size:${Math.max(8, Math.min(44, rp.sizePt)).toFixed(1)}pt`);
    if (rp.color) {
      css.push(`color:${rp.color}`);
      const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(rp.color);
      if (m) {
        const r = parseInt(m[1], 16), g = parseInt(m[2], 16), b = parseInt(m[3], 16);
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        if (lum < 125) {
          isDarkInk = true;
          if (b > r + 28 && b >= g) isDarkBlueInk = true;
        }
      }
    }
    if (rp.highlight) css.push(`background:${rp.highlight};padding:0 2px;border-radius:3px`);
    else if (rp.bg) css.push(`background:${rp.bg};padding:0 2px;border-radius:3px`);
    if (rp.font && /consolas|courier|mono|menlo|fira/i.test(rp.font)) {
      css.push('font-family:ui-monospace,SFMono-Regular,Consolas,monospace;background:rgba(148,163,184,0.16);padding:1px 4px;border-radius:4px;font-size:0.92em');
    }
    const inkAttr = isDarkBlueInk ? ' data-ink="darkblue"' : isDarkInk ? ' data-ink="dark"' : '';
    let wrapped = (css.length || inkAttr) ? `<span${inkAttr}${css.length ? ` style="${css.join(';')}"` : ''}>${inner}</span>` : inner;
    if (rp.vertAlign === 'superscript') wrapped = `<sup>${wrapped}</sup>`;
    else if (rp.vertAlign === 'subscript') wrapped = `<sub>${wrapped}</sub>`;
    return wrapped;
  };

  const renderParagraph = (pNode, { inTable = false } = {}) => {
    const pPrNode = firstKid(pNode, 'pPr');
    const pStyleId = firstKid(pPrNode, 'pStyle')?.attrs?.val;
    const pStyle = pStyleId ? styles.getStyle(pStyleId) : null;
    const ownPPr = styles.extractPPr(pPrNode);
    const pp = { ...styles.defaultPPr, ...(pStyle?.pPr || {}), ...ownPPr };
    const baseRPr = { ...(pStyle?.rPr || {}), ...styles.extractRPr(firstKid(pPrNode, 'rPr')) };

    let content = '';
    for (const c of pNode.children || []) {
      if (c.local === 'r') {
        content += renderRun(c, baseRPr);
      } else if (c.local === 'hyperlink') {
        const rid = c.attrs['r:id'] || c.attrs.id;
        const rel = rid ? rels.get(rid) : null;
        const href = rel && /^https?:\/\//i.test(rel.target) ? rel.target : '';
        let hInner = '';
        for (const hr of kidsOf(c, 'r')) hInner += renderRun(hr, baseRPr);
        if (hInner) {
          content += href
            ? `<a class="doc-link" href="${escHtml(href)}" target="_blank" rel="noreferrer">${hInner}</a>`
            : `<span class="doc-link-text">${hInner}</span>`;
        }
      } else if (c.local === 'ins') {
        for (const ir of kidsOf(c, 'r')) content += renderRun(ir, baseRPr);
      }
    }

    const headingLevel = inTable ? 0 : detectHeadingLevel(pStyle);
    const plainText = nodeText(pNode).trim();
    if (plainText) stats.paragraphs++;

    // List numbering (supports both direct pPr/numPr and style-inherited numPr such as ListBullet)
    const numId = pp.numId;
    const ilvl = Number(pp.numIlvl || 0);
    let listPrefix = '';
    let listIndent = 0;
    if (numId && numId !== '0') {
      const lvlDef = numbering.getLevel(numId, ilvl);
      listIndent = 18 + ilvl * 18;
      if (!lvlDef || lvlDef.numFmt === 'bullet') {
        const bullets = ['•', '◦', '▪', '‣'];
        listPrefix = `<span class="doc-list-marker">${bullets[ilvl % bullets.length]}</span>`;
      } else {
        const ck = `${numId}:${ilvl}`;
        const nextVal = (listCounters.get(ck) ?? (lvlDef.start - 1)) + 1;
        listCounters.set(ck, nextVal);
        // Reset deeper levels
        for (let d = ilvl + 1; d <= 6; d++) listCounters.delete(`${numId}:${d}`);
        let numStr = String(nextVal);
        if (lvlDef.numFmt === 'lowerLetter') numStr = String.fromCharCode(96 + ((nextVal - 1) % 26) + 1);
        else if (lvlDef.numFmt === 'upperLetter') numStr = String.fromCharCode(64 + ((nextVal - 1) % 26) + 1);
        else if (lvlDef.numFmt === 'lowerRoman') numStr = toRoman(nextVal);
        else if (lvlDef.numFmt === 'upperRoman') numStr = toRoman(nextVal).toUpperCase();
        listPrefix = `<span class="doc-list-marker">${escHtml(numStr)}.</span>`;
      }
    }

    const css = [];
    if (pp.align) css.push(`text-align:${pp.align}`);
    if (!inTable) {
      if (pp.spaceBeforePt !== undefined) css.push(`margin-top:${Math.min(32, pp.spaceBeforePt).toFixed(1)}pt`);
      if (pp.spaceAfterPt !== undefined) css.push(`margin-bottom:${Math.min(28, pp.spaceAfterPt).toFixed(1)}pt`);
    }
    if (listIndent > 0) css.push(`padding-left:${listIndent}px;position:relative`);
    else if (pp.indentLeftPt) css.push(`padding-left:${Math.min(120, pp.indentLeftPt).toFixed(1)}pt`);
    if (!listPrefix && pp.firstLinePt && !inTable) css.push(`text-indent:${Math.min(48, pp.firstLinePt).toFixed(1)}pt`);
    if (pp.bg) css.push(`background:${pp.bg};padding:6px 10px;border-radius:6px`);
    if (pp.borders) {
      if (pp.borders.left && pp.borders.left.style !== 'none') css.push(`border-left:${borderToCss(pp.borders.left)};padding-left:10px`);
      if (pp.borders.bottom && pp.borders.bottom.style !== 'none') css.push(`border-bottom:${borderToCss(pp.borders.bottom)};padding-bottom:4px`);
      if (pp.borders.top && pp.borders.top.style !== 'none') css.push(`border-top:${borderToCss(pp.borders.top)};padding-top:4px`);
    }

    const styleAttr = css.length ? ` style="${css.join(';')}"` : '';

    // Pure empty paragraph with bottom border -> horizontal rule
    if (!content && pp.borders?.bottom && pp.borders.bottom.style !== 'none') {
      return `<hr class="doc-hr" style="border-top:${borderToCss(pp.borders.bottom)}" />`;
    }
    if (!content) {
      return inTable ? '' : '<p class="doc-p doc-empty">&nbsp;</p>';
    }

    if (headingLevel >= 1 && headingLevel <= 6) {
      const hid = `doc-h-${outline.length}`;
      outline.push({ id: hid, level: headingLevel, text: plainText.slice(0, 80) });
      return `<h${headingLevel} id="${hid}" class="doc-h doc-h${headingLevel}"${styleAttr}>${content}</h${headingLevel}>`;
    }
    const cls = listPrefix ? 'doc-p doc-li' : 'doc-p';
    return `<p class="${cls}"${styleAttr}>${listPrefix}${content}</p>`;
  };

  const renderTable = tblNode => {
    stats.tables++;
    const tblPr = firstKid(tblNode, 'tblPr');
    const tblStyleId = firstKid(tblPr, 'tblStyle')?.attrs?.val;
    const tblStyle = tblStyleId ? styles.getStyle(tblStyleId) : null;
    const tblBorders = {
      ...(tblStyle?.tblBorders || {}),
      ...parseBordersContainer(firstKid(tblPr, 'tblBorders')),
    };

    // Column widths from tblGrid
    const gridCols = kidsOf(firstKid(tblNode, 'tblGrid'), 'gridCol')
      .map(c => Number(c.attrs.w || 0))
      .filter(n => Number.isFinite(n) && n > 0);
    const totalGridW = gridCols.reduce((a, b) => a + b, 0);

    const trNodes = kidsOf(tblNode, 'tr');
    const rowCount = trNodes.length;
    if (!rowCount) return '';

    // Pass 1: Build logical grid with gridSpan & vMerge
    const matrix = [];
    const activeVMerge = []; // colIdx -> cellRecord
    let maxCols = 0;

    for (let r = 0; r < rowCount; r++) {
      const tr = trNodes[r];
      const trPr = firstKid(tr, 'trPr');
      const isHeader = Boolean(firstKid(trPr, 'tblHeader'));
      const rowCells = [];
      let colIdx = 0;

      for (const tc of kidsOf(tr, 'tc')) {
        const tcPr = firstKid(tc, 'tcPr');
        const span = Math.max(1, Number(firstKid(tcPr, 'gridSpan')?.attrs?.val || 1));
        const vmNode = firstKid(tcPr, 'vMerge');
        const vmVal = vmNode ? (vmNode.attrs.val || 'continue') : null;

        if (vmNode && vmVal !== 'restart') {
          const anchor = activeVMerge[colIdx];
          if (anchor) anchor.rowspan++;
          colIdx += span;
          continue;
        }

        const tcBorders = parseBordersContainer(firstKid(tcPr, 'tcBorders'));
        const shdFill = normalizeHexColor(firstKid(tcPr, 'shd')?.attrs?.fill);
        const vAlignRaw = firstKid(tcPr, 'vAlign')?.attrs?.val || '';
        const vAlign = vAlignRaw === 'center' ? 'middle' : vAlignRaw === 'bottom' ? 'bottom' : 'top';
        const tcW = firstKid(tcPr, 'tcW');
        let widthPct = 0;
        if (tcW?.attrs?.type === 'pct' && Number(tcW.attrs.w) > 0) {
          widthPct = Number(tcW.attrs.w) / 50;
        } else if (totalGridW > 0 && gridCols[colIdx]) {
          let sum = 0;
          for (let k = 0; k < span; k++) sum += gridCols[colIdx + k] || 0;
          widthPct = (sum / totalGridW) * 100;
        }

        const innerParts = [];
        for (const child of tc.children || []) {
          if (child.local === 'p') innerParts.push(renderParagraph(child, { inTable: true }));
          else if (child.local === 'tbl') innerParts.push(renderTable(child));
        }

        const rec = {
          rowIdx: r,
          colIdx,
          colspan: span,
          rowspan: 1,
          isHeader,
          tcBorders,
          bg: shdFill,
          vAlign,
          widthPct,
          html: innerParts.filter(Boolean).join('') || '&nbsp;',
        };
        rowCells.push(rec);
        for (let k = 0; k < span; k++) {
          activeVMerge[colIdx + k] = vmNode && vmVal === 'restart' ? rec : null;
        }
        colIdx += span;
      }
      if (colIdx > maxCols) maxCols = colIdx;
      matrix.push(rowCells);
    }

    const hasExplicitBorders = Object.keys(tblBorders).length > 0;
    const defaultGridBorder = hasExplicitBorders ? null : { style: 'solid', widthPt: 0.6, color: '#cbd5e1' };

    const resolveSide = (cell, side) => {
      if (cell.tcBorders[side]) return cell.tcBorders[side];
      const isTopEdge = cell.rowIdx === 0;
      const isBotEdge = cell.rowIdx + cell.rowspan >= rowCount;
      const isLeftEdge = cell.colIdx === 0;
      const isRightEdge = cell.colIdx + cell.colspan >= maxCols;
      if (side === 'top') return isTopEdge ? (tblBorders.top || defaultGridBorder) : (tblBorders.insideH || defaultGridBorder);
      if (side === 'bottom') return isBotEdge ? (tblBorders.bottom || defaultGridBorder) : (tblBorders.insideH || defaultGridBorder);
      if (side === 'left') return isLeftEdge ? (tblBorders.left || defaultGridBorder) : (tblBorders.insideV || defaultGridBorder);
      if (side === 'right') return isRightEdge ? (tblBorders.right || defaultGridBorder) : (tblBorders.insideV || defaultGridBorder);
      return defaultGridBorder;
    };

    let rowsHtml = '';
    for (let r = 0; r < matrix.length; r++) {
      let tds = '';
      for (const cell of matrix[r]) {
        const tag = cell.isHeader ? 'th' : 'td';
        const css = [`vertical-align:${cell.vAlign}`];
        for (const side of ['top', 'bottom', 'left', 'right']) {
          const b = resolveSide(cell, side);
          if (b) css.push(`border-${side}:${borderToCss(b)}`);
        }
        if (cell.bg) css.push(`background:${cell.bg}`);
        if (cell.widthPct > 1 && cell.widthPct <= 100 && r === 0) {
          css.push(`width:${cell.widthPct.toFixed(1)}%`);
        }
        const attrs = [];
        if (cell.colspan > 1) attrs.push(`colspan="${cell.colspan}"`);
        if (cell.rowspan > 1) attrs.push(`rowspan="${cell.rowspan}"`);
        attrs.push(`style="${css.join(';')}"`);
        tds += `<${tag} ${attrs.join(' ')}>${cell.html}</${tag}>`;
      }
      rowsHtml += `<tr>${tds}</tr>`;
    }
    return `<div class="doc-tbl-wrap"><table class="doc-tbl">${rowsHtml}</table></div>`;
  };

  const blocks = [];
  for (const child of body.children || []) {
    if (child.local === 'p') blocks.push(renderParagraph(child));
    else if (child.local === 'tbl') blocks.push(renderTable(child));
    else if (child.local === 'sdt') {
      const contentNode = firstKid(child, 'sdtContent');
      for (const sc of contentNode?.children || []) {
        if (sc.local === 'p') blocks.push(renderParagraph(sc));
        else if (sc.local === 'tbl') blocks.push(renderTable(sc));
      }
    }
  }

  return {
    kind: 'docx',
    title: outline[0]?.text || fileName,
    pageWidthPt,
    stats,
    outline: outline.slice(0, 60),
    html: blocks.join('\n') || '<p class="doc-empty-note">（文档正文为空）</p>',
  };
}

// ---------------- Excel (.xlsx) Parser ----------------

function colLettersToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function parseCellRef(ref) {
  const m = /^([A-Z]+)(\d+)$/i.exec(String(ref || '').trim());
  if (!m) return null;
  return { col: colLettersToIndex(m[1].toUpperCase()), row: Number(m[2]) - 1 };
}

function formatExcelDate(serial, fmtCode) {
  if (!Number.isFinite(serial)) return String(serial);
  // Excel 1900 date system (day 60 = nonexistent 1900-02-29)
  const days = serial > 59 ? serial - 25569 : serial - 25568;
  const ms = Math.round(days * 86400 * 1000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(serial);
  const pad = n => String(n).padStart(2, '0');
  const ymd = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const hm = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  const hasTime = (serial % 1) > 0.0001 || /[Hhms]/.test(fmtCode || '');
  const hasDate = serial >= 1 || /[yYdD]/.test(fmtCode || '');
  if (hasDate && hasTime) return `${ymd} ${hm}`;
  if (hasTime && !hasDate) return `${hm}:${pad(d.getUTCSeconds())}`;
  return ymd;
}

function isDateNumFmt(numFmtId, fmtCode) {
  if ((numFmtId >= 14 && numFmtId <= 22) || (numFmtId >= 45 && numFmtId <= 47)) return true;
  if (!fmtCode) return false;
  const stripped = fmtCode.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '');
  return /[yYdDhHsS]/.test(stripped) && !/[#0?]/.test(stripped.replace(/0+/g, ''));
}

function parseXlsxStyles(zip) {
  const xml = zip.getEntryText('xl/styles.xml');
  if (!xml) return { xfs: [] };
  const doc = parseXml(xml);
  const numFmts = new Map();
  for (const nf of findAll(doc, 'numFmt')) {
    numFmts.set(Number(nf.attrs.numFmtId), nf.attrs.formatCode || '');
  }
  const fonts = kidsOf(findAll(doc, 'fonts')[0], 'font').map(f => ({
    bold: Boolean(firstKid(f, 'b')),
    italic: Boolean(firstKid(f, 'i')),
    color: normalizeHexColor(firstKid(f, 'color')?.attrs?.rgb || ''),
  }));
  const fills = kidsOf(findAll(doc, 'fills')[0], 'fill').map(fl => {
    const pf = firstKid(fl, 'patternFill');
    if (!pf || pf.attrs.patternType === 'none' || pf.attrs.patternType === 'gray125') return '';
    return normalizeHexColor(firstKid(pf, 'fgColor')?.attrs?.rgb || '');
  });
  const xfsNode = findAll(doc, 'cellXfs')[0];
  const xfs = kidsOf(xfsNode, 'xf').map(xf => {
    const numFmtId = Number(xf.attrs.numFmtId || 0);
    const fontId = Number(xf.attrs.fontId || 0);
    const fillId = Number(xf.attrs.fillId || 0);
    const align = firstKid(xf, 'alignment')?.attrs?.horizontal || '';
    const fmtCode = numFmts.get(numFmtId) || '';
    return {
      numFmtId,
      fmtCode,
      isDate: isDateNumFmt(numFmtId, fmtCode),
      isPct: numFmtId === 9 || numFmtId === 10 || fmtCode.includes('%'),
      bold: Boolean(fonts[fontId]?.bold),
      italic: Boolean(fonts[fontId]?.italic),
      color: fonts[fontId]?.color || '',
      bg: fills[fillId] || '',
      align: ['left', 'center', 'right'].includes(align) ? align : '',
    };
  });
  return { xfs };
}

function parseXlsx(zip) {
  const wbXml = zip.getEntryText('xl/workbook.xml');
  if (!wbXml) throw new Error('工作簿缺少 xl/workbook.xml');
  const wbDoc = parseXml(wbXml);
  const rels = parseRelationships(zip, 'xl/_rels/workbook.xml.rels', 'xl');
  const styles = parseXlsxStyles(zip);

  // Shared strings
  const sharedStrings = [];
  const ssXml = zip.getEntryText('xl/sharedStrings.xml');
  if (ssXml) {
    const ssDoc = parseXml(ssXml);
    for (const si of findAll(ssDoc, 'si')) {
      const tDirect = kidsOf(si, 't');
      if (tDirect.length) {
        sharedStrings.push(tDirect.map(nodeText).join(''));
      } else {
        const runs = kidsOf(si, 'r').map(r => nodeText(firstKid(r, 't'))).join('');
        sharedStrings.push(runs);
      }
    }
  }

  const sheetNodes = findAll(wbDoc, 'sheet');
  const sheets = [];
  let grandTotalRows = 0;

  for (let sIdx = 0; sIdx < sheetNodes.length; sIdx++) {
    const sn = sheetNodes[sIdx];
    const name = sn.attrs.name || `Sheet${sIdx + 1}`;
    const rid = sn.attrs['r:id'] || sn.attrs.id;
    const rel = rid ? rels.get(rid) : null;
    const targetPath = rel?.target || `xl/worksheets/sheet${sIdx + 1}.xml`;
    const sXml = zip.getEntryText(targetPath);
    if (!sXml) continue;

    const sDoc = parseXml(sXml);

    // Merged cells map
    const mergeAnchor = new Map();
    const mergeCovered = new Set();
    for (const mc of findAll(sDoc, 'mergeCell')) {
      const ref = mc.attrs.ref || '';
      const parts = ref.split(':');
      if (parts.length !== 2) continue;
      const a = parseCellRef(parts[0]);
      const b = parseCellRef(parts[1]);
      if (!a || !b) continue;
      const r1 = Math.min(a.row, b.row), r2 = Math.max(a.row, b.row);
      const c1 = Math.min(a.col, b.col), c2 = Math.max(a.col, b.col);
      mergeAnchor.set(`${r1}:${c1}`, { rowspan: r2 - r1 + 1, colspan: c2 - c1 + 1 });
      for (let r = r1; r <= r2; r++) {
        for (let c = c1; c <= c2; c++) {
          if (r !== r1 || c !== c1) mergeCovered.add(`${r}:${c}`);
        }
      }
    }

    // Column widths
    const colWidths = {};
    for (const col of findAll(sDoc, 'col')) {
      const min = Math.max(1, Number(col.attrs.min || 1));
      const max = Math.min(MAX_XLSX_COLS, Number(col.attrs.max || min));
      const w = Number(col.attrs.width);
      if (Number.isFinite(w) && w > 0) {
        const px = Math.max(54, Math.min(340, Math.round(w * 7.5 + 14)));
        for (let c = min - 1; c < max; c++) colWidths[c] = px;
      }
    }

    const sheetData = findAll(sDoc, 'sheetData')[0];
    const rowNodes = kidsOf(sheetData, 'row');
    let maxRowIdx = -1;
    let maxColIdx = -1;
    const cellMap = new Map();

    for (const rNode of rowNodes) {
      const rNum = Number(rNode.attrs.r);
      const rowIdx = Number.isFinite(rNum) && rNum > 0 ? rNum - 1 : maxRowIdx + 1;
      if (rowIdx > maxRowIdx) maxRowIdx = rowIdx;
      let autoCol = 0;

      for (const cNode of kidsOf(rNode, 'c')) {
        const ref = parseCellRef(cNode.attrs.r);
        const r = ref ? ref.row : rowIdx;
        const c = ref ? ref.col : autoCol;
        autoCol = c + 1;
        if (r > maxRowIdx) maxRowIdx = r;
        if (c > maxColIdx) maxColIdx = c;
        if (r >= MAX_XLSX_ROWS || c >= MAX_XLSX_COLS) continue;

        const type = cNode.attrs.t || 'n';
        const styleIdx = Number(cNode.attrs.s);
        const xf = Number.isFinite(styleIdx) ? styles.xfs[styleIdx] : null;
        const vNode = firstKid(cNode, 'v');
        const vRaw = vNode ? nodeText(vNode) : '';
        let val = '';

        if (type === 's') {
          const si = Number(vRaw);
          val = Number.isFinite(si) && sharedStrings[si] !== undefined ? sharedStrings[si] : '';
        } else if (type === 'inlineStr') {
          val = nodeText(firstKid(cNode, 'is'));
        } else if (type === 'str' || type === 'e') {
          val = vRaw;
        } else if (type === 'b') {
          val = vRaw === '1' ? 'TRUE' : 'FALSE';
        } else if (vRaw !== '') {
          const num = Number(vRaw);
          if (Number.isFinite(num)) {
            if (xf?.isDate) val = formatExcelDate(num, xf.fmtCode);
            else if (xf?.isPct) val = `${Number((num * 100).toFixed(2))}%`;
            else val = Number.isInteger(num) ? String(num) : String(Number(num.toPrecision(12)));
          } else {
            val = vRaw;
          }
        }

        const cellObj = { v: val };
        if (xf?.bold) cellObj.b = 1;
        if (xf?.color) cellObj.c = xf.color;
        if (xf?.bg) cellObj.bg = xf.bg;
        if (xf?.align) cellObj.a = xf.align;
        else if (type === 'n' && vRaw !== '' && !xf?.isDate) cellObj.a = 'right';
        cellMap.set(`${r}:${c}`, cellObj);
      }
    }

    const totalRows = Math.max(0, maxRowIdx + 1);
    const totalCols = Math.max(0, maxColIdx + 1);
    grandTotalRows += totalRows;
    const renderRows = Math.min(totalRows, MAX_XLSX_ROWS);
    const renderCols = Math.min(totalCols, MAX_XLSX_COLS);

    const rows = [];
    for (let r = 0; r < renderRows; r++) {
      const rowArr = [];
      for (let c = 0; c < renderCols; c++) {
        const key = `${r}:${c}`;
        if (mergeCovered.has(key)) {
          rowArr.push(null);
          continue;
        }
        const cell = cellMap.get(key) || { v: '' };
        const span = mergeAnchor.get(key);
        if (span) {
          cell.rs = Math.min(span.rowspan, renderRows - r);
          cell.cs = Math.min(span.colspan, renderCols - c);
        }
        rowArr.push(cell);
      }
      rows.push(rowArr);
    }

    sheets.push({
      name,
      totalRows,
      totalCols,
      renderCols,
      truncated: totalRows > MAX_XLSX_ROWS || totalCols > MAX_XLSX_COLS,
      colWidths,
      rows,
    });
  }

  return {
    kind: 'xlsx',
    stats: { sheetCount: sheets.length, totalRows: grandTotalRows },
    sheets,
  };
}

// ---------------- PowerPoint (.pptx) Parser ----------------

const THEME_FALLBACK_COLORS = {
  dk1: '#111827', tx1: '#111827',
  lt1: '#ffffff', bg1: '#ffffff',
  dk2: '#1e293b', tx2: '#334155',
  lt2: '#f1f5f9', bg2: '#f8fafc',
  accent1: '#2563eb', accent2: '#ea580c', accent3: '#10b981',
  accent4: '#f59e0b', accent5: '#8b5cf6', accent6: '#06b6d4',
};

function extractDrawingColor(parentNode) {
  if (!parentNode) return '';
  const srgb = findAll(parentNode, 'srgbClr')[0];
  if (srgb?.attrs?.val) return normalizeHexColor(srgb.attrs.val);
  const scheme = findAll(parentNode, 'schemeClr')[0];
  if (scheme?.attrs?.val && THEME_FALLBACK_COLORS[scheme.attrs.val]) {
    return THEME_FALLBACK_COLORS[scheme.attrs.val];
  }
  return '';
}

function parseXfrm(node) {
  const xfrm = firstKid(firstKid(node, 'spPr'), 'xfrm') || firstKid(node, 'xfrm');
  if (!xfrm) return null;
  const off = firstKid(xfrm, 'off');
  const ext = firstKid(xfrm, 'ext');
  if (!off || !ext) return null;
  const x = Number(off.attrs.x), y = Number(off.attrs.y);
  const cx = Number(ext.attrs.cx), cy = Number(ext.attrs.cy);
  if (![x, y, cx, cy].every(Number.isFinite) || cx <= 0 || cy <= 0) return null;
  return { x, y, cx, cy };
}

function renderDrawingTextBody(txBody, isTitle = false) {
  if (!txBody) return '';
  const paras = kidsOf(txBody, 'p');
  const out = [];
  for (const p of paras) {
    const pPr = firstKid(p, 'pPr');
    const algnRaw = pPr?.attrs?.algn || '';
    const align = algnRaw === 'ctr' ? 'center' : algnRaw === 'r' ? 'right' : algnRaw === 'just' ? 'justify' : '';
    const buChar = firstKid(pPr, 'buChar')?.attrs?.char;
    const buAuto = firstKid(pPr, 'buAutoNum');
    const buNone = firstKid(pPr, 'buNone');
    const lvl = Number(pPr?.attrs?.lvl || 0);
    let runsHtml = '';
    for (const c of p.children || []) {
      if (c.local === 'r') {
        const rPr = firstKid(c, 'rPr');
        const txt = nodeText(firstKid(c, 't'));
        if (!txt) continue;
        const css = [];
        if (rPr?.attrs?.b === '1' || rPr?.attrs?.b === 'true') css.push('font-weight:700');
        if (rPr?.attrs?.i === '1' || rPr?.attrs?.i === 'true') css.push('font-style:italic');
        if (rPr?.attrs?.u && rPr.attrs.u !== 'none') css.push('text-decoration:underline');
        const sz = Number(rPr?.attrs?.sz);
        if (Number.isFinite(sz) && sz > 0) css.push(`font-size:${(sz / 100).toFixed(1)}px`);
        const fill = firstKid(rPr, 'solidFill');
        const col = extractDrawingColor(fill);
        if (col) css.push(`color:${col}`);
        runsHtml += css.length ? `<span style="${css.join(';')}">${escHtml(txt)}</span>` : escHtml(txt);
      } else if (c.local === 'br') {
        runsHtml += '<br/>';
      } else if (c.local === 'fld') {
        const txt = nodeText(firstKid(c, 't'));
        if (txt) runsHtml += escHtml(txt);
      }
    }
    if (!runsHtml) continue;
    const pCss = [];
    if (align) pCss.push(`text-align:${align}`);
    if (lvl > 0) pCss.push(`padding-left:${lvl * 16}px`);
    const bullet = !buNone && (buChar || buAuto) ? `<span class="sl-bu">${escHtml(buChar || '•')}</span>` : '';
    const cls = isTitle ? 'sl-p sl-title-p' : 'sl-p';
    out.push(`<div class="${cls}"${pCss.length ? ` style="${pCss.join(';')}"` : ''}>${bullet}${runsHtml}</div>`);
  }
  return out.join('');
}

function renderPptTable(tblNode) {
  const rows = kidsOf(tblNode, 'tr');
  if (!rows.length) return '';
  let html = '<table class="sl-tbl">';
  for (let r = 0; r < rows.length; r++) {
    html += '<tr>';
    for (const tc of kidsOf(rows[r], 'tc')) {
      if (tc.attrs.hMerge === '1' || tc.attrs.vMerge === '1') continue;
      const cs = Number(tc.attrs.gridSpan || 1);
      const rs = Number(tc.attrs.rowSpan || 1);
      const tcPr = firstKid(tc, 'tcPr');
      const bg = extractDrawingColor(firstKid(tcPr, 'solidFill'));
      const inner = renderDrawingTextBody(firstKid(tc, 'txBody'), false) || '&nbsp;';
      const attrs = [];
      if (cs > 1) attrs.push(`colspan="${cs}"`);
      if (rs > 1) attrs.push(`rowspan="${rs}"`);
      if (bg) attrs.push(`style="background:${bg}"`);
      html += `<td${attrs.length ? ' ' + attrs.join(' ') : ''}>${inner}</td>`;
    }
    html += '</tr>';
  }
  html += '</table>';
  return html;
}

function parsePptx(zip) {
  const presXml = zip.getEntryText('ppt/presentation.xml');
  if (!presXml) throw new Error('演示文稿缺少 ppt/presentation.xml');
  const presDoc = parseXml(presXml);
  const presRels = parseRelationships(zip, 'ppt/_rels/presentation.xml.rels', 'ppt');

  const sldSz = findAll(presDoc, 'sldSz')[0];
  const slideW = Number(sldSz?.attrs?.cx) || 12192000;
  const slideH = Number(sldSz?.attrs?.cy) || 6858000;
  const aspectRatio = Number((slideW / slideH).toFixed(4));
  // Reference pixel width (~960px) for scaling font sizes cleanly inside slide canvas
  const refWidthPx = 960;
  const refHeightPx = Math.round(refWidthPx / aspectRatio);
  const mediaBudget = { used: 0, cache: new Map() };

  const sldIds = findAll(presDoc, 'sldId');
  const slides = [];
  let imageCount = 0;

  for (let i = 0; i < Math.min(sldIds.length, MAX_PPTX_SLIDES); i++) {
    const rid = sldIds[i].attrs['r:id'] || sldIds[i].attrs.id;
    const rel = rid ? presRels.get(rid) : null;
    if (!rel) continue;
    const sPath = rel.target;
    const sXml = zip.getEntryText(sPath);
    if (!sXml) continue;

    const sDir = posixPath.dirname(sPath);
    const sBase = posixPath.basename(sPath);
    const sRels = parseRelationships(zip, posixPath.join(sDir, '_rels', `${sBase}.rels`), sDir);
    const sDoc = parseXml(sXml);

    // Background
    let bgColor = '#ffffff';
    let bgImage = '';
    const bgNode = findAll(sDoc, 'bg')[0];
    if (bgNode) {
      const solid = firstKid(firstKid(bgNode, 'bgPr'), 'solidFill') || firstKid(bgNode, 'bgRef');
      const c = extractDrawingColor(solid);
      if (c) bgColor = c;
      const gradStops = findAll(bgNode, 'gs');
      if (gradStops.length >= 2) {
        const c1 = extractDrawingColor(gradStops[0]);
        const c2 = extractDrawingColor(gradStops[gradStops.length - 1]);
        if (c1 && c2) bgColor = `linear-gradient(135deg, ${c1}, ${c2})`;
      }
      const bgBlip = findAll(bgNode, 'blip')[0];
      const bgRid = bgBlip?.attrs?.['r:embed'] || bgBlip?.attrs?.embed;
      if (bgRid && sRels.has(bgRid)) {
        const uri = loadMediaDataUri(zip, sRels.get(bgRid).target, mediaBudget);
        if (uri) bgImage = uri;
      }
    }

    const elements = [];
    const spTree = findAll(sDoc, 'spTree')[0];
    let fallbackIdx = 0;

    const walkGroup = (container, ox = 0, oy = 0, sx = 1, sy = 1) => {
      for (const node of container?.children || []) {
        if (node.local === 'grpSp') {
          const gXf = firstKid(firstKid(node, 'grpSpPr'), 'xfrm');
          const off = firstKid(gXf, 'off');
          const ext = firstKid(gXf, 'ext');
          const chOff = firstKid(gXf, 'chOff');
          const chExt = firstKid(gXf, 'chExt');
          if (off && ext && chOff && chExt && Number(chExt.attrs.cx) > 0 && Number(chExt.attrs.cy) > 0) {
            const nsx = sx * (Number(ext.attrs.cx) / Number(chExt.attrs.cx));
            const nsy = sy * (Number(ext.attrs.cy) / Number(chExt.attrs.cy));
            const nox = ox + (Number(off.attrs.x) - Number(chOff.attrs.x) * (Number(ext.attrs.cx) / Number(chExt.attrs.cx))) * sx;
            const noy = oy + (Number(off.attrs.y) - Number(chOff.attrs.y) * (Number(ext.attrs.cy) / Number(chExt.attrs.cy))) * sy;
            walkGroup(node, nox, noy, nsx, nsy);
          } else {
            walkGroup(node, ox, oy, sx, sy);
          }
          continue;
        }

        const xf = parseXfrm(node);
        const box = xf
          ? {
              left: ((ox + xf.x * sx) / slideW) * 100,
              top: ((oy + xf.y * sy) / slideH) * 100,
              width: ((xf.cx * sx) / slideW) * 100,
              height: ((xf.cy * sy) / slideH) * 100,
            }
          : null;

        if (node.local === 'pic') {
          const blip = findAll(node, 'blip')[0];
          const pRid = blip?.attrs?.['r:embed'] || blip?.attrs?.embed;
          if (!pRid || !sRels.has(pRid)) continue;
          const uri = loadMediaDataUri(zip, sRels.get(pRid).target, mediaBudget);
          if (!uri) continue;
          imageCount++;
          elements.push({
            type: 'image',
            src: uri,
            box: box || { left: 10, top: 15, width: 80, height: 70 },
          });
        } else if (node.local === 'sp') {
          const phType = findAll(node, 'ph')[0]?.attrs?.type || '';
          const isTitle = phType === 'title' || phType === 'ctrTitle';
          const fill = extractDrawingColor(firstKid(firstKid(node, 'spPr'), 'solidFill'));
          const html = renderDrawingTextBody(firstKid(node, 'txBody'), isTitle);
          if (!html && !fill) continue;
          const b = box || {
            left: 6,
            top: isTitle ? 8 : Math.min(78, 22 + fallbackIdx * 16),
            width: 88,
            height: isTitle ? 16 : 62,
          };
          fallbackIdx++;
          elements.push({ type: 'shape', html, fill, isTitle, box: b });
        } else if (node.local === 'graphicFrame') {
          const tbl = findAll(node, 'tbl')[0];
          if (!tbl) continue;
          const html = renderPptTable(tbl);
          if (html) {
            elements.push({
              type: 'table',
              html,
              box: box || { left: 6, top: 20, width: 88, height: 64 },
            });
          }
        }
      }
    };

    if (spTree) walkGroup(spTree);

    // Speaker notes
    let notes = '';
    for (const r of sRels.values()) {
      if (r.type && r.type.includes('/notesSlide')) {
        const nXml = zip.getEntryText(r.target);
        if (nXml) {
          const nDoc = parseXml(nXml);
          const txts = findAll(nDoc, 't').map(nodeText).join(' ').replace(/\s+/g, ' ').trim();
          if (txts && !/^\d+$/.test(txts)) notes = txts.slice(0, 600);
        }
      }
    }

    slides.push({
      index: i + 1,
      bgColor,
      bgImage,
      elements,
      notes,
    });
  }

  return {
    kind: 'pptx',
    aspectRatio,
    refWidthPx,
    refHeightPx,
    truncated: sldIds.length > MAX_PPTX_SLIDES,
    totalSlides: sldIds.length,
    stats: { slideCount: slides.length, images: imageCount },
    slides,
  };
}

// ---------------- CSV / TSV Parser (UTF-8 + GB18030 fallback) ----------------

function decodeSmartText(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buf);
    } catch {
      return buf.toString('utf8');
    }
  }
}

function parseCsvBuffer(buf, ext, fileName) {
  const text = decodeSmartText(buf);
  const sep = ext === '.tsv' ? '\t' : ',';
  const rawRows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === sep) {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some(x => x !== '')) rawRows.push(row);
      row = [];
      if (rawRows.length > MAX_XLSX_ROWS + 200) break;
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.some(x => x !== '')) rawRows.push(row);
  }

  const totalRows = rawRows.length;
  const totalCols = rawRows.reduce((m, r) => Math.max(m, r.length), 0);
  const renderRows = Math.min(totalRows, MAX_XLSX_ROWS);
  const renderCols = Math.min(totalCols, MAX_XLSX_COLS);
  const rows = [];
  for (let r = 0; r < renderRows; r++) {
    const arr = [];
    for (let c = 0; c < renderCols; c++) {
      const v = rawRows[r]?.[c] ?? '';
      arr.push(r === 0 ? { v, b: 1 } : { v });
    }
    rows.push(arr);
  }

  return {
    kind: 'xlsx',
    stats: { sheetCount: 1, totalRows },
    sheets: [{
      name: basename(fileName, ext) || 'Sheet1',
      totalRows,
      totalCols,
      renderCols,
      truncated: totalRows > MAX_XLSX_ROWS || totalCols > MAX_XLSX_COLS,
      colWidths: {},
      rows,
    }],
  };
}

// ---------------- Public API ----------------

export function statOfficeFile(rawPath) {
  const localPath = uriOrPathToLocal(rawPath);
  if (!localPath) return { ok: false, error: '无效路径' };
  try {
    const st = statSync(localPath);
    return { ok: true, localPath, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
  } catch {
    return { ok: false, localPath, error: '文件不存在' };
  }
}

export function previewOfficeFile(rawPath) {
  const localPath = uriOrPathToLocal(rawPath);
  if (!localPath) {
    return { ok: false, error: '无法解析该文档的本地路径' };
  }
  const ext = extname(localPath).toLowerCase();
  const meta = FORMAT_META[ext];
  if (!meta) {
    return { ok: false, unsupported: true, localPath, error: `暂不支持预览 ${ext || '此类型'} 文件` };
  }

  let st;
  try {
    st = statSync(localPath);
  } catch {
    return { ok: false, localPath, error: `找不到本地文件：${localPath}` };
  }
  if (!st.isFile()) {
    return { ok: false, localPath, error: '目标路径不是文件' };
  }

  const fileName = basename(localPath);
  const baseInfo = {
    ok: true,
    localPath,
    fileName,
    ext,
    formatLabel: meta.label,
    badge: meta.badge,
    accent: meta.accent,
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs),
  };

  if (meta.kind === 'legacy') {
    return {
      ...baseInfo,
      kind: 'legacy',
      message: `${meta.label} 属于旧版/专有二进制格式，请点击右上角「用系统默认程序打开」直接查看，或转换为 .docx / .xlsx / .pptx 后即可在侧边栏实时预览。`,
    };
  }

  if (st.size > MAX_FILE_BYTES) {
    return {
      ...baseInfo,
      kind: 'legacy',
      message: `文件体积较大（${(st.size / 1024 / 1024).toFixed(1)} MB），为保证侧边栏流畅，请点击右上角「用系统默认程序打开」查看。`,
    };
  }

  try {
    const buf = readFileSync(localPath);
    if (meta.kind === 'csv') {
      return { ...baseInfo, ...parseCsvBuffer(buf, ext, fileName) };
    }
    const zip = readZipArchive(buf);
    if (meta.kind === 'docx') return { ...baseInfo, ...parseDocx(zip, fileName) };
    if (meta.kind === 'xlsx') return { ...baseInfo, ...parseXlsx(zip) };
    if (meta.kind === 'pptx') return { ...baseInfo, ...parsePptx(zip) };
    return { ok: false, localPath, error: '未知文档类型' };
  } catch (err) {
    return {
      ...baseInfo,
      kind: 'error',
      error: `文档解析失败：${err?.message || String(err)}`,
    };
  }
}
