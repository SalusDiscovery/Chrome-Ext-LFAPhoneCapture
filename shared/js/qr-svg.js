/**
 * qr-svg.js — Zero-Dependency ISO/IEC 18004 QR Code (Byte Mode, ECC-L, Versions 1–12)
 * SVG Generator for Chrome-Ext-LFAPhoneCapture.
 *
 * Works offline inside Manifest V3 Chrome Extensions (zero CDN/external libs) and Node.js.
 */
(function(global) {
  'use strict';

  // GF(256) with primitive polynomial 0x11D
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  }

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(deg) {
    let poly = [1];
    for (let i = 0; i < deg; i++) {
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

  function rsComputeRemainder(data, ecCount) {
    const gen = rsGeneratorPoly(ecCount);
    const rem = new Uint8Array(ecCount);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ rem[0];
      rem.copyWithin(0, 1);
      rem[ecCount - 1] = 0;
      if (factor !== 0) {
        for (let j = 0; j < ecCount; j++) {
          rem[j] ^= gfMul(gen[j + 1], factor);
        }
      }
    }
    return rem;
  }

  // ISO/IEC 18004 Table 9 (ECC Level L) + Table E.1 Alignment Pattern centers (Versions 1..12)
  // blocks: [ [numBlocks, dataCodewordsPerBlock], ... ]
  const VERSION_SPECS = [
    null,
    { ver: 1,  totalData: 19,  ecPerBlock: 7,  blocks: [[1, 19]],          align: [] },
    { ver: 2,  totalData: 34,  ecPerBlock: 10, blocks: [[1, 34]],          align: [6, 18] },
    { ver: 3,  totalData: 55,  ecPerBlock: 15, blocks: [[1, 55]],          align: [6, 22] },
    { ver: 4,  totalData: 80,  ecPerBlock: 20, blocks: [[1, 80]],          align: [6, 26] },
    { ver: 5,  totalData: 108, ecPerBlock: 26, blocks: [[1, 108]],         align: [6, 30] },
    { ver: 6,  totalData: 136, ecPerBlock: 18, blocks: [[2, 68]],          align: [6, 34] },
    { ver: 7,  totalData: 156, ecPerBlock: 20, blocks: [[2, 78]],          align: [6, 22, 38] },
    { ver: 8,  totalData: 194, ecPerBlock: 24, blocks: [[2, 97]],          align: [6, 24, 42] },
    { ver: 9,  totalData: 232, ecPerBlock: 30, blocks: [[2, 116]],         align: [6, 26, 46] },
    { ver: 10, totalData: 274, ecPerBlock: 18, blocks: [[2, 68], [2, 69]], align: [6, 28, 50] },
    { ver: 11, totalData: 324, ecPerBlock: 20, blocks: [[4, 81]],          align: [6, 30, 54] },
    { ver: 12, totalData: 370, ecPerBlock: 24, blocks: [[2, 92], [2, 93]], align: [6, 32, 58] }
  ];

  function pickVersion(byteLen) {
    for (let v = 1; v < VERSION_SPECS.length; v++) {
      const countBits = v <= 9 ? 8 : 16;
      const neededBits = 4 + countBits + byteLen * 8;
      if (neededBits <= VERSION_SPECS[v].totalData * 8) {
        return VERSION_SPECS[v];
      }
    }
    throw new Error(`QR payload too long (${byteLen} bytes > max 367 bytes)`);
  }

  function encodeDataCodewords(bytes, spec) {
    const bits = [];
    const pushBits = (val, n) => {
      for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    pushBits(0b0100, 4); // Byte mode
    pushBits(bytes.length, spec.ver <= 9 ? 8 : 16);
    for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

    const maxBits = spec.totalData * 8;
    const term = Math.min(4, maxBits - bits.length);
    for (let i = 0; i < term; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const out = new Uint8Array(spec.totalData);
    let idx = 0;
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k];
      out[idx++] = b;
    }
    let padToggle = 0;
    while (idx < spec.totalData) {
      out[idx++] = padToggle === 0 ? 0xec : 0x11;
      padToggle ^= 1;
    }
    return out;
  }

  function interleaveBlocks(dataCodewords, spec) {
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    let maxDataLen = 0;
    for (const [count, len] of spec.blocks) {
      for (let b = 0; b < count; b++) {
        const blk = dataCodewords.slice(offset, offset + len);
        offset += len;
        dataBlocks.push(blk);
        ecBlocks.push(rsComputeRemainder(blk, spec.ecPerBlock));
        if (len > maxDataLen) maxDataLen = len;
      }
    }

    const finalBytes = [];
    for (let i = 0; i < maxDataLen; i++) {
      for (const blk of dataBlocks) {
        if (i < blk.length) finalBytes.push(blk[i]);
      }
    }
    for (let i = 0; i < spec.ecPerBlock; i++) {
      for (const ec of ecBlocks) finalBytes.push(ec[i]);
    }
    return new Uint8Array(finalBytes);
  }

  function bchFormatBits(mask) {
    // ECC-L indicator = 0b01
    const data = (0b01 << 3) | (mask & 7);
    let rem = data << 10;
    for (let i = 14; i >= 10; i--) {
      if ((rem >>> i) & 1) rem ^= (0x537 << (i - 10));
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function golayVersionBits(ver) {
    let rem = ver << 12;
    for (let i = 17; i >= 12; i--) {
      if ((rem >>> i) & 1) rem ^= (0x1f25 << (i - 12));
    }
    return (ver << 12) | rem;
  }

  function createMatrix(ver) {
    const size = ver * 4 + 17;
    const mod = Array.from({ length: size }, () => new Uint8Array(size));
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
    const set = (r, c, dark) => {
      if (r < 0 || r >= size || c < 0 || c >= size) return;
      mod[r][c] = dark ? 1 : 0;
      isFunc[r][c] = 1;
    };

    const drawFinder = (r0, c0) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = r0 + dr, c = c0 + dc;
          if (r < 0 || r >= size || c < 0 || c >= size) continue;
          const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
          const onRing = dr === 0 || dr === 6 || dc === 0 || dc === 6;
          const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
          set(r, c, inOuter && (onRing || inCore));
        }
      }
    };
    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      set(6, i, (i % 2) === 0);
      set(i, 6, (i % 2) === 0);
    }

    // Alignment patterns
    const centers = VERSION_SPECS[ver].align;
    for (let i = 0; i < centers.length; i++) {
      for (let j = 0; j < centers.length; j++) {
        const cr = centers[i], cc = centers[j];
        if ((i === 0 && j === 0) ||
            (i === 0 && j === centers.length - 1) ||
            (i === centers.length - 1 && j === 0)) {
          continue;
        }
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const m = Math.max(Math.abs(dr), Math.abs(dc));
            set(cr + dr, cc + dc, m === 0 || m === 2);
          }
        }
      }
    }

    // Reserve format info areas + dark module
    for (let i = 0; i <= 8; i++) {
      if (i !== 6) {
        isFunc[8][i] = 1;
        isFunc[i][8] = 1;
      }
    }
    for (let i = size - 8; i < size; i++) {
      isFunc[8][i] = 1;
      isFunc[i][8] = 1;
    }
    set(size - 8, 8, true); // Dark module

    // Version info (ver >= 7)
    if (ver >= 7) {
      const vbits = golayVersionBits(ver);
      for (let i = 0; i < 18; i++) {
        const dark = ((vbits >>> i) & 1) === 1;
        const a = Math.floor(i / 3);
        const b = size - 11 + (i % 3);
        set(a, b, dark);
        set(b, a, dark);
      }
    }

    return { size, mod, isFunc };
  }

  function placeFormatBits(mod, size, mask) {
    const bits = bchFormatBits(mask);
    // Copy 1: around top-left finder
    for (let i = 0; i <= 5; i++) mod[8][i] = (bits >>> (14 - i)) & 1;
    mod[8][7] = (bits >>> 8) & 1;
    mod[8][8] = (bits >>> 7) & 1;
    mod[7][8] = (bits >>> 6) & 1;
    for (let i = 9; i < 15; i++) mod[14 - i][8] = (bits >>> (14 - i)) & 1;

    // Copy 2: top-right & bottom-left
    for (let i = 0; i < 8; i++) mod[8][size - 1 - i] = (bits >>> i) & 1;
    for (let i = 8; i < 15; i++) mod[size - 15 + i][8] = (bits >>> i) & 1;
  }

  function placeDataAndMask(base, codewords, mask) {
    const { size, isFunc } = base;
    const mod = base.mod.map((row) => new Uint8Array(row));
    const maskFn = [
      (r, c) => ((r + c) % 2) === 0,
      (r) => (r % 2) === 0,
      (_, c) => (c % 3) === 0,
      (r, c) => ((r + c) % 3) === 0,
      (r, c) => ((Math.floor(r / 2) + Math.floor(c / 3)) % 2) === 0,
      (r, c) => (((r * c) % 2) + ((r * c) % 3)) === 0,
      (r, c) => ((((r * c) % 2) + ((r * c) % 3)) % 2) === 0,
      (r, c) => ((((r + c) % 2) + ((r * c) % 3)) % 2) === 0
    ][mask];

    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let upward = true;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5; // skip vertical timing column
      for (let vert = 0; vert < size; vert++) {
        const r = upward ? (size - 1 - vert) : vert;
        for (let j = 0; j < 2; j++) {
          const c = right - j;
          if (isFunc[r][c]) continue;
          let dark = false;
          if (bitIdx < totalBits) {
            dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
            bitIdx++;
          }
          if (maskFn(r, c)) dark = !dark;
          mod[r][c] = dark ? 1 : 0;
        }
      }
      upward = !upward;
    }
    placeFormatBits(mod, size, mask);
    return mod;
  }

  function penaltyScore(mod, size) {
    let score = 0;
    // Rule 1: runs of 5+ same color
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (mod[r][c] === mod[r][c - 1]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else run = 1;
      }
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (mod[r][c] === mod[r - 1][c]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else run = 1;
      }
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = mod[r][c];
        if (v === mod[r][c + 1] && v === mod[r + 1][c] && v === mod[r + 1][c + 1]) score += 3;
      }
    }
    // Rule 4: dark ratio balance
    let dark = 0;
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) dark += mod[r][c];
    const pct = Math.abs((dark * 100) / (size * size) - 50);
    score += Math.floor(pct / 5) * 10;
    return score;
  }

  function encodeMatrix(text) {
    const bytes = new TextEncoder().encode(String(text));
    const spec = pickVersion(bytes.length);
    const dataCw = encodeDataCodewords(bytes, spec);
    const finalCw = interleaveBlocks(dataCw, spec);
    const base = createMatrix(spec.ver);

    let bestMod = null;
    let bestScore = Infinity;
    let bestMask = 0;
    for (let m = 0; m < 8; m++) {
      const cand = placeDataAndMask(base, finalCw, m);
      const sc = penaltyScore(cand, base.size);
      if (sc < bestScore) {
        bestScore = sc;
        bestMod = cand;
        bestMask = m;
      }
    }
    return { version: spec.ver, size: base.size, mask: bestMask, modules: bestMod };
  }

  function renderSvg(text, opts) {
    const quiet = (opts && Number.isFinite(opts.quietZone)) ? opts.quietZone : 4;
    const fg = (opts && opts.fg) || '#0f172a';
    const bg = (opts && opts.bg) || '#ffffff';
    const qr = encodeMatrix(text);
    const dim = qr.size + quiet * 2;
    const paths = [];
    for (let r = 0; r < qr.size; r++) {
      for (let c = 0; c < qr.size; c++) {
        if (qr.modules[r][c]) {
          paths.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
        }
      }
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="${bg}"/><path d="${paths.join('')}" fill="${fg}"/></svg>`;
    return { svg, version: qr.version, size: qr.size };
  }

  const api = { encodeMatrix, renderSvg };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.FIAQrSvg = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
