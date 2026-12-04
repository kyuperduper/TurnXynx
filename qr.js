/**
 * qr.js — 의존성 없는 QR 코드 생성기 (byte 모드, 오류정정 M, 버전 1~10).
 * 링크 하나를 QR로 그리기 위한 최소 구현이며, 외부 CDN 없이 GitHub Pages에서 동작한다.
 * 참고 규격: ISO/IEC 18004. 구현은 nayuki QR Code generator 의 구조를 따랐다.
 */

const ECC_M = {
  1: { ecc: 10, groups: [[1, 16]] },
  2: { ecc: 16, groups: [[1, 28]] },
  3: { ecc: 26, groups: [[1, 44]] },
  4: { ecc: 18, groups: [[2, 32]] },
  5: { ecc: 24, groups: [[2, 43]] },
  6: { ecc: 16, groups: [[4, 27]] },
  7: { ecc: 18, groups: [[4, 31]] },
  8: { ecc: 22, groups: [[2, 38], [2, 39]] },
  9: { ecc: 22, groups: [[3, 36], [2, 37]] },
  10: { ecc: 26, groups: [[4, 43], [1, 44]] },
};

const ALIGN_POS = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
  6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
};

const FORMAT_ECL_M = 0; // M = 00

function dataCodewords(version) {
  return ECC_M[version].groups.reduce((sum, [count, len]) => sum + count * len, 0);
}

function utf8Bytes(text) {
  return Array.from(new TextEncoder().encode(text));
}

function countBits(version) {
  return version <= 9 ? 8 : 16;
}

function pickVersion(byteLen) {
  for (let v = 1; v <= 10; v += 1) {
    const capacity = dataCodewords(v) * 8;
    const need = 4 + countBits(v) + byteLen * 8;
    if (need <= capacity) return v;
  }
  return 0;
}

// ── GF(256) / Reed–Solomon ────────────────────────────────────────────────
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(function initGF() {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
}());

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, degree) {
  const gen = rsGeneratorPoly(degree);
  const result = new Array(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ result[0];
    result.shift();
    result.push(0);
    for (let i = 0; i < degree; i += 1) result[i] ^= gfMul(gen[i + 1], factor);
  }
  return result;
}

// ── 데이터 비트 스트림 ─────────────────────────────────────────────────────
function buildCodewords(bytes, version) {
  const capacityBits = dataCodewords(version) * 8;
  const bits = [];
  const push = (value, length) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4); // byte mode
  push(bytes.length, countBits(version));
  for (const b of bytes) push(b, 8);

  const terminator = Math.min(4, capacityBits - bits.length);
  push(0, terminator);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j];
    codewords.push(byte);
  }
  const pad = [0xec, 0x11];
  let p = 0;
  while (codewords.length < dataCodewords(version)) {
    codewords.push(pad[p % 2]);
    p += 1;
  }
  return codewords;
}

function interleave(codewords, version) {
  const { ecc, groups } = ECC_M[version];
  const blocks = [];
  let offset = 0;
  for (const [count, len] of groups) {
    for (let i = 0; i < count; i += 1) {
      const data = codewords.slice(offset, offset + len);
      offset += len;
      blocks.push({ data, ecc: rsRemainder(data, ecc) });
    }
  }
  const out = [];
  const maxLen = Math.max(...blocks.map((b) => b.data.length));
  for (let i = 0; i < maxLen; i += 1) {
    for (const block of blocks) if (i < block.data.length) out.push(block.data[i]);
  }
  for (let i = 0; i < ecc; i += 1) {
    for (const block of blocks) out.push(block.ecc[i]);
  }
  return out;
}

// ── 매트릭스 ───────────────────────────────────────────────────────────────
function makeMatrix(size) {
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));
  return { modules, reserved };
}

function setFn(m, r, c, dark) {
  if (r < 0 || c < 0 || r >= m.modules.length || c >= m.modules.length) return;
  m.modules[r][c] = dark;
  m.reserved[r][c] = true;
}

function drawFinder(m, r, c) {
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const rr = r + dr;
      const cc = c + dc;
      if (rr < 0 || cc < 0 || rr >= m.modules.length || cc >= m.modules.length) continue;
      const inRing = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const dark = inRing && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
      setFn(m, rr, cc, dark);
    }
  }
}

function drawFunctionPatterns(m, version) {
  const size = m.modules.length;
  for (let i = 0; i < size; i += 1) {
    setFn(m, 6, i, i % 2 === 0);
    setFn(m, i, 6, i % 2 === 0);
  }
  drawFinder(m, 0, 0);
  drawFinder(m, 0, size - 7);
  drawFinder(m, size - 7, 0);

  const pos = ALIGN_POS[version];
  for (let i = 0; i < pos.length; i += 1) {
    for (let j = 0; j < pos.length; j += 1) {
      const skip = (i === 0 && j === 0) || (i === 0 && j === pos.length - 1) || (i === pos.length - 1 && j === 0);
      if (skip) continue;
      const r = pos[i];
      const c = pos[j];
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFn(m, r + dr, c + dc, dark);
        }
      }
    }
  }

  // 형식 정보 자리 예약
  for (let i = 0; i <= 8; i += 1) {
    if (!m.reserved[8][i]) setFn(m, 8, i, false);
    if (!m.reserved[i][8]) setFn(m, i, 8, false);
  }
  for (let i = 0; i < 8; i += 1) {
    setFn(m, 8, size - 1 - i, false);
    if (!m.reserved[size - 1 - i][8]) setFn(m, size - 1 - i, 8, false);
  }
  // 다크 모듈
  setFn(m, size - 8, 8, true);

  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) rem = ((rem << 1) ^ ((rem >>> 11) * 0x1f25)) & 0x3fff;
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(m, b, a, dark);
      setFn(m, a, b, dark);
    }
  }
}

function drawFormat(m, mask) {
  const size = m.modules.length;
  let data = (FORMAT_ECL_M << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = ((rem << 1) ^ ((rem >>> 9) * 0x537)) & 0x7ff;
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i += 1) setFn(m, i, 8, bit(i));
  setFn(m, 7, 8, bit(6));
  setFn(m, 8, 8, bit(7));
  setFn(m, 8, 7, bit(8));
  for (let i = 9; i < 15; i += 1) setFn(m, 8, 14 - i, bit(i));
  for (let i = 0; i < 8; i += 1) setFn(m, 8, size - 1 - i, bit(i));
  for (let i = 8; i < 15; i += 1) setFn(m, size - 15 + i, 8, bit(i));
  setFn(m, size - 8, 8, true);
}

function placeData(m, codewords, mask) {
  const size = m.modules.length;
  const totalBits = codewords.length * 8;
  let index = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (m.reserved[y][x]) continue;
        let dark = false;
        if (index < totalBits) {
          dark = ((codewords[index >>> 3] >>> (7 - (index & 7))) & 1) === 1;
        }
        if (maskFn(mask, y, x)) dark = !dark;
        m.modules[y][x] = dark;
        index += 1;
      }
    }
  }
}

function maskFn(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function penalty(modules) {
  const size = modules.length;
  let score = 0;
  const runs = (line) => {
    let s = 0;
    let run = 1;
    for (let i = 1; i < line.length; i += 1) {
      if (line[i] === line[i - 1]) run += 1;
      else {
        if (run >= 5) s += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) s += 3 + (run - 5);
    return s;
  };
  for (let r = 0; r < size; r += 1) score += runs(modules[r]);
  for (let c = 0; c < size; c += 1) {
    const col = [];
    for (let r = 0; r < size; r += 1) col.push(modules[r][c]);
    score += runs(col);
  }
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) score += 3;
    }
  }
  const pattern = [true, false, true, true, true, false, true];
  const light = [false, false, false, false];
  const check = (line) => {
    let s = 0;
    for (let i = 0; i + 7 <= line.length; i += 1) {
      let match = true;
      for (let j = 0; j < 7; j += 1) if (line[i + j] !== pattern[j]) { match = false; break; }
      if (!match) continue;
      const before = line.slice(Math.max(0, i - 4), i);
      const after = line.slice(i + 7, i + 11);
      if (before.length === 4 && before.every((v) => v === light[0])) s += 40;
      if (after.length === 4 && after.every((v) => v === light[0])) s += 40;
    }
    return s;
  };
  for (let r = 0; r < size; r += 1) score += check(modules[r]);
  for (let c = 0; c < size; c += 1) {
    const col = [];
    for (let r = 0; r < size; r += 1) col.push(modules[r][c]);
    score += check(col);
  }
  let dark = 0;
  for (const row of modules) for (const v of row) if (v) dark += 1;
  const percent = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

/** 텍스트 → { size, version, mask, modules(boolean[][]) }. 너무 길면 null. */
export function encodeQR(text) {
  const bytes = utf8Bytes(String(text));
  const version = pickVersion(bytes.length);
  if (!version) return null;
  const codewords = interleave(buildCodewords(bytes, version), version);
  const size = 17 + version * 4;

  let best = null;
  for (let mask = 0; mask < 8; mask += 1) {
    const m = makeMatrix(size);
    drawFunctionPatterns(m, version);
    placeData(m, codewords, mask);
    drawFormat(m, mask);
    const score = penalty(m.modules);
    if (!best || score < best.score) best = { score, mask, modules: m.modules };
  }
  return { size, version, mask: best.mask, modules: best.modules };
}

/** QR을 SVG 문자열로. 스케일은 모듈 1칸 픽셀 크기, quiet은 조용 영역(모듈 수). */
export function qrToSVG(qr, { scale = 8, quiet = 4, dark = '#111318', light = '#ffffff', radius = 0 } = {}) {
  if (!qr) return '';
  const dim = (qr.size + quiet * 2) * scale;
  const rects = [];
  for (let r = 0; r < qr.size; r += 1) {
    for (let c = 0; c < qr.size; c += 1) {
      if (!qr.modules[r][c]) continue;
      rects.push(`<rect x="${(c + quiet) * scale}" y="${(r + quiet) * scale}" width="${scale}" height="${scale}"/>`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="100%" height="100%" role="img" aria-label="참가자 링크 QR 코드" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" rx="${radius}" fill="${light}"/><g fill="${dark}">${rects.join('')}</g></svg>`;
}

export function qrSVG(text, options) {
  return qrToSVG(encodeQR(text), options);
}
