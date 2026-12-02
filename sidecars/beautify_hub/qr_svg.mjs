// ============================================================================
// AGY Beautify: Zero-Dependency ISO/IEC 18004 QR Code Generator (SVG Output)
//   - Pure JS Byte-mode QR Encoder (Versions 1-10, EC Level L & M)
//   - Full GF(256) Reed-Solomon multi-block interleaving
//   - Exact BCH(15,5) format info + BCH(18,6) version info (V7-V10)
//   - All 8 mask patterns evaluated with ISO/IEC 18004 4-rule penalty scoring
//   - Crisp single-path SVG output with 4-module quiet zone
// ============================================================================

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecLen) {
  let poly = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(dataBytes, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < dataBytes.length; i++) {
    const factor = dataBytes[i] ^ rem[0];
    for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// [totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data]
const EC_TABLES = {
  M: [
    null,
    [26, 10, 1, 16, 0, 0],
    [44, 16, 1, 28, 0, 0],
    [70, 26, 1, 44, 0, 0],
    [100, 18, 2, 32, 0, 0],
    [134, 24, 2, 43, 0, 0],
    [172, 16, 4, 27, 0, 0],
    [196, 18, 4, 31, 0, 0],
    [242, 22, 2, 38, 2, 39],
    [292, 22, 3, 36, 2, 37],
    [346, 26, 4, 43, 1, 44],
  ],
  L: [
    null,
    [26, 7, 1, 19, 0, 0],
    [44, 10, 1, 34, 0, 0],
    [70, 15, 1, 55, 0, 0],
    [100, 20, 1, 80, 0, 0],
    [134, 26, 1, 108, 0, 0],
    [172, 18, 2, 68, 0, 0],
    [196, 20, 2, 78, 0, 0],
    [242, 24, 2, 97, 0, 0],
    [292, 30, 2, 116, 0, 0],
    [346, 18, 2, 68, 2, 69],
  ],
};

const EC_FORMAT_BITS = { L: 0b01, M: 0b00 };

const ALIGNMENT_CENTERS = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function computeFormatBits(ecLevel, maskId) {
  const data = (EC_FORMAT_BITS[ecLevel] << 3) | (maskId & 7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if (rem & (1 << i)) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if (rem & (1 << i)) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function pickVersion(byteLen, ecLevel) {
  const table = EC_TABLES[ecLevel];
  for (let v = 1; v <= 10; v++) {
    const [, , g1n, g1d, g2n, g2d] = table[v];
    const totalDataBytes = g1n * g1d + g2n * g2d;
    const countBits = v <= 9 ? 8 : 16;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= totalDataBytes * 8) return v;
  }
  return 0;
}

function buildCodewords(bytes, version, ecLevel) {
  const [, ecPerBlock, g1n, g1d, g2n, g2d] = EC_TABLES[ecLevel][version];
  const totalDataBytes = g1n * g1d + g2n * g2d;
  const totalDataBits = totalDataBytes * 8;

  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  // Byte mode indicator (0100) + byte length + UTF-8 payload
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  // Terminator (up to 4 zero bits)
  const termLen = Math.min(4, totalDataBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataBytes.push(b);
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (dataBytes.length < totalDataBytes) {
    dataBytes.push(padBytes[padIdx % 2]);
    padIdx++;
  }

  // Split into RS blocks
  const dataBlocks = [];
  const ecBlocks = [];
  let pos = 0;
  for (let i = 0; i < g1n; i++) {
    const blk = Uint8Array.from(dataBytes.slice(pos, pos + g1d));
    pos += g1d;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeEcc(blk, ecPerBlock));
  }
  for (let i = 0; i < g2n; i++) {
    const blk = Uint8Array.from(dataBytes.slice(pos, pos + g2d));
    pos += g2d;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeEcc(blk, ecPerBlock));
  }

  // Interleave data codewords, then EC codewords
  const out = [];
  const maxDataLen = Math.max(g1d, g2d);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const blk of ecBlocks) out.push(blk[i]);
  }
  return Uint8Array.from(out);
}

function createBaseMatrix(version) {
  const size = version * 4 + 17;
  const mat = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, val) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    mat[r][c] = val ? 1 : 0;
    isFunc[r][c] = 1;
  };

  // Finder patterns + 1-module white separators
  const drawFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inOuter && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        setFunc(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns (V2-V10): skip only the 3 finder corners, NOT timing-line centers!
  const centers = ALIGNMENT_CENTERS[version] || [];
  const lastIdx = centers.length - 1;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === lastIdx) || (i === lastIdx && j === 0)) continue;
      const cr = centers[i];
      const cc = centers[j];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(cr + dr, cc + dc, dark);
        }
      }
    }
  }

  // Reserve format info zones + dark module
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8][i]) setFunc(8, i, 0);
    if (!isFunc[i][8]) setFunc(i, 8, 0);
  }
  for (let i = size - 8; i < size; i++) {
    setFunc(8, i, 0);
    setFunc(i, 8, 0);
  }
  setFunc(size - 8, 8, 1); // Always-dark module

  // Version info blocks (V7-V10)
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >>> i) & 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(b, a, bit);
      setFunc(a, b, bit);
    }
  }

  return { size, mat, isFunc };
}

function writeFormatBits(mat, size, ecLevel, maskId) {
  const f = computeFormatBits(ecLevel, maskId);
  const bitAt = idx => (f >>> idx) & 1;

  // Copy 1: around top-left finder
  const tlCoords = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  for (let i = 0; i < 15; i++) {
    const [r, c] = tlCoords[i];
    mat[r][c] = bitAt(14 - i);
  }

  // Copy 2: bottom-left vertical (bits 14..8) + top-right horizontal (bits 7..0)
  for (let i = 0; i < 7; i++) {
    mat[size - 1 - i][8] = bitAt(14 - i);
  }
  for (let i = 0; i < 8; i++) {
    mat[8][size - 8 + i] = bitAt(7 - i);
  }
}

function placeDataBits(mat, isFunc, size, codewords) {
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? (size - 1 - step) : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = rightCol - dc;
        if (isFunc[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        mat[r][c] = bit;
      }
    }
    upward = !upward;
  }
}

function scorePenalty(mat, size) {
  let penalty = 0;

  // Rule 1: 5+ consecutive same-color modules in row/col
  for (let r = 0; r < size; r++) {
    let run = 1;
    for (let c = 1; c < size; c++) {
      if (mat[r][c] === mat[r][c - 1]) {
        run++;
        if (run === 5) penalty += 3;
        else if (run > 5) penalty += 1;
      } else {
        run = 1;
      }
    }
  }
  for (let c = 0; c < size; c++) {
    let run = 1;
    for (let r = 1; r < size; r++) {
      if (mat[r][c] === mat[r - 1][c]) {
        run++;
        if (run === 5) penalty += 3;
        else if (run > 5) penalty += 1;
      } else {
        run = 1;
      }
    }
  }

  // Rule 2: 2x2 same-color blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = mat[r][c];
      if (v === mat[r][c + 1] && v === mat[r + 1][c] && v === mat[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const isPat = (arr, idx) => (
    arr[idx] === 1 && arr[idx + 1] === 0 && arr[idx + 2] === 1 &&
    arr[idx + 3] === 1 && arr[idx + 4] === 1 && arr[idx + 5] === 0 && arr[idx + 6] === 1
  );
  for (let r = 0; r < size; r++) {
    const row = mat[r];
    for (let c = 0; c <= size - 11; c++) {
      if (
        (isPat(row, c) && row[c + 7] === 0 && row[c + 8] === 0 && row[c + 9] === 0 && row[c + 10] === 0) ||
        (row[c] === 0 && row[c + 1] === 0 && row[c + 2] === 0 && row[c + 3] === 0 && isPat(row, c + 4))
      ) {
        penalty += 40;
      }
    }
  }
  const colBuf = new Uint8Array(size);
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) colBuf[r] = mat[r][c];
    for (let r = 0; r <= size - 11; r++) {
      if (
        (isPat(colBuf, r) && colBuf[r + 7] === 0 && colBuf[r + 8] === 0 && colBuf[r + 9] === 0 && colBuf[r + 10] === 0) ||
        (colBuf[r] === 0 && colBuf[r + 1] === 0 && colBuf[r + 2] === 0 && colBuf[r + 3] === 0 && isPat(colBuf, r + 4))
      ) {
        penalty += 40;
      }
    }
  }

  // Rule 4: dark module balance around 50%
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) darkCount += mat[r][c];
  }
  const pct = (darkCount * 100) / (size * size);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  penalty += k * 10;

  return penalty;
}

export function encodeQrMatrix(text, ecLevel = 'M') {
  const bytes = Buffer.from(String(text ?? ''), 'utf8');
  let level = ecLevel === 'L' ? 'L' : 'M';
  let version = pickVersion(bytes.length, level);
  if (!version && level === 'M') {
    level = 'L';
    version = pickVersion(bytes.length, level);
  }
  if (!version) {
    throw new Error(`QR payload too long (${bytes.length} bytes, max 271 bytes)`);
  }

  const codewords = buildCodewords(bytes, version, level);
  const { size, mat: base, isFunc } = createBaseMatrix(version);
  placeDataBits(base, isFunc, size, codewords);

  let bestMat = null;
  let bestMask = 0;
  let bestScore = Infinity;

  for (let maskId = 0; maskId < 8; maskId++) {
    const cand = base.map(row => new Uint8Array(row));
    const fn = MASK_FNS[maskId];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && fn(r, c)) cand[r][c] ^= 1;
      }
    }
    writeFormatBits(cand, size, level, maskId);
    const sc = scorePenalty(cand, size);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = maskId;
      bestMat = cand;
    }
  }

  return { version, size, ecLevel: level, mask: bestMask, modules: bestMat };
}

export function renderQrSvg(text, {
  ecLevel = 'M',
  quietZone = 4,
  pxSize = 192,
  darkColor = '#0f172a',
  lightColor = '#ffffff',
} = {}) {
  const qr = encodeQrMatrix(text, ecLevel);
  const total = qr.size + quietZone * 2;
  const parts = [];
  for (let r = 0; r < qr.size; r++) {
    let c = 0;
    while (c < qr.size) {
      if (!qr.modules[r][c]) { c++; continue; }
      let run = 1;
      while (c + run < qr.size && qr.modules[r][c + run]) run++;
      parts.push(`M${c + quietZone},${r + quietZone}h${run}v1h-${run}z`);
      c += run;
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" ` +
    `width="${pxSize}" height="${pxSize}" shape-rendering="crispEdges" role="img" aria-label="QR Code">` +
    `<rect width="${total}" height="${total}" fill="${lightColor}"/>` +
    `<path d="${parts.join('')}" fill="${darkColor}"/>` +
    `</svg>`
  );
}
