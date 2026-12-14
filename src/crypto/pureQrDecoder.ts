/**
 * Pure TypeScript ISO/IEC 18004 QR Code Decoder (Versions 1–25, EC L/M/Q/H, Masks 0–7).
 *
 * Zero external dependencies, Node-24/25 strip-only TypeScript compatible, fast (<10ms).
 * Supports:
 *  - Adaptive local block thresholding (with global Otsu fallback)
 *  - 1:1:3:1:1 finder-pattern locator with horizontal, vertical & diagonal cross-checks
 *  - Alignment-pattern locator (Versions 2–25)
 *  - Projective perspective homography sampling with noise-tolerant majority read
 *  - BCH(15,5) format info & BCH(18,6) version info error-tolerant decoding
 *  - Full GF(256) (0x11d) Reed-Solomon syndrome + Berlekamp-Massey + Chien + Forney correction
 *  - Numeric, Alphanumeric, Byte (UTF-8), ECI, FNC1, and Structured Append segment decoding
 */

export type QrEcLevel = 'L' | 'M' | 'Q' | 'H';

export interface DecodedQrResult {
  text: string;
  version: number;
  ecLevel: QrEcLevel;
}

const MAX_SUPPORTED_VERSION = 25;

// ISO/IEC 18004 Annex E alignment pattern center coordinates (index = version 1..25)
const ALIGNMENT_COORDS: ReadonlyArray<readonly number[]> = [
  [], // unused 0
  [], // V1
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
  [6, 28, 50, 72, 94],
  [6, 26, 50, 74, 98],
  [6, 30, 54, 78, 102],
  [6, 28, 54, 80, 106],
  [6, 32, 58, 84, 110],
];

// ISO/IEC 18004 Table 9: EC codewords per block for [L, M, Q, H], versions 1..25
const EC_CODEWORDS_PER_BLOCK: Readonly<Record<QrEcLevel, readonly number[]>> = {
  L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26],
  M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28],
  Q: [0, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30],
  H: [0, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30],
};

// ISO/IEC 18004 Table 9: Total RS blocks for [L, M, Q, H], versions 1..25
const NUM_ERROR_CORRECTION_BLOCKS: Readonly<Record<QrEcLevel, readonly number[]>> = {
  L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12],
  M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21],
  Q: [0, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29],
  H: [0, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35],
};

// Format indicator 2-bit EC encoding -> QrEcLevel
const EC_BITS_TO_LEVEL: readonly QrEcLevel[] = ['M', 'L', 'H', 'Q'];

const ALPHANUMERIC_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

/* ==========================================================================
   1. GF(256) (Primitive Polynomial 0x11d) & Reed-Solomon Error Correction
   ========================================================================== */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function gfDiv(a: number, b: number): number {
  if (b === 0) throw new Error('GF(256) division by zero');
  if (a === 0) return 0;
  return GF_EXP[(GF_LOG[a] - GF_LOG[b] + 255) % 255];
}

/**
 * Evaluate polynomial `poly` where poly[0] is the highest-degree term (x^(n-1))
 * and poly[n-1] is the constant term (x^0) at `x` via Horner's method.
 */
function evalHighFirstPoly(poly: Uint8Array, x: number): number {
  let acc = 0;
  for (let i = 0; i < poly.length; i += 1) {
    acc = gfMul(acc, x) ^ poly[i];
  }
  return acc;
}

/**
 * Evaluate polynomial `poly` where poly[0] is the constant term (x^0)
 * and poly[i] is the x^i coefficient at `x`.
 */
function evalLowFirstPoly(poly: Uint8Array | number[], x: number): number {
  let acc = 0;
  for (let i = poly.length - 1; i >= 0; i -= 1) {
    acc = gfMul(acc, x) ^ poly[i];
  }
  return acc;
}

/**
 * Full GF(256) (0x11d) Reed-Solomon decoder:
 *   Syndrome -> Berlekamp-Massey -> Chien Search -> Forney Magnitude -> Syndrome Verify.
 * Mutates `block` in place if correctable; returns true on success, false if uncorrectable.
 */
export function rsCorrectBlock(block: Uint8Array, ecLen: number): boolean {
  const n = block.length;
  if (ecLen <= 0 || ecLen >= n) return false;

  // 1. Syndromes S_j = R(alpha^j) for j = 0..ecLen-1 (ISO/IEC 18004 first root b0 = 0)
  const syndromes = new Uint8Array(ecLen);
  let hasError = false;
  for (let j = 0; j < ecLen; j += 1) {
    const s = evalHighFirstPoly(block, GF_EXP[j]);
    syndromes[j] = s;
    if (s !== 0) hasError = true;
  }
  if (!hasError) return true;

  // 2. Berlekamp-Massey algorithm -> error locator polynomial Lambda(x) (low-degree first, Lambda[0] = 1)
  let C: number[] = [1];
  let B: number[] = [1];
  let L = 0;
  let m = 1;
  let b = 1;

  for (let step = 0; step < ecLen; step += 1) {
    let d = syndromes[step];
    for (let i = 1; i <= L; i += 1) {
      d ^= gfMul(C[i] ?? 0, syndromes[step - i]);
    }
    if (d === 0) {
      m += 1;
    } else {
      const T = C.slice();
      const coef = gfDiv(d, b);
      const neededLen = B.length + m;
      while (C.length < neededLen) C.push(0);
      for (let i = 0; i < B.length; i += 1) {
        C[i + m] ^= gfMul(coef, B[i]);
      }
      if (2 * L <= step) {
        L = step + 1 - L;
        B = T;
        b = d;
        m = 1;
      } else {
        m += 1;
      }
    }
  }

  // Trim trailing zeros in Lambda
  while (C.length > 1 && C[C.length - 1] === 0) C.pop();
  const numErrors = C.length - 1;
  if (numErrors <= 0 || numErrors !== L || numErrors * 2 > ecLen) {
    return false;
  }

  // 3. Chien search: find all X_k = alpha^pow (0 <= pow < n) such that Lambda(X_k^-1) = 0
  const errIndices: number[] = [];
  const errPowers: number[] = [];
  for (let pow = 0; pow < n; pow += 1) {
    const xInv = GF_EXP[(255 - pow) % 255];
    if (evalLowFirstPoly(C, xInv) === 0) {
      errIndices.push(n - 1 - pow);
      errPowers.push(pow);
    }
  }
  if (errIndices.length !== numErrors) {
    return false;
  }

  // 4. Forney algorithm:
  //    Omega(x) = S(x) * Lambda(x) mod x^ecLen
  //    Lambda'(x) = formal derivative in characteristic 2 (odd coefficients shifted down by 1)
  //    Since b0 = 0, e_k = X_k * Omega(X_k^-1) / Lambda'(X_k^-1)
  const omega = new Uint8Array(ecLen);
  for (let i = 0; i < ecLen; i += 1) {
    let acc = 0;
    const maxJ = Math.min(i, C.length - 1);
    for (let j = 0; j <= maxJ; j += 1) {
      acc ^= gfMul(syndromes[i - j], C[j]);
    }
    omega[i] = acc;
  }

  const lambdaPrime: number[] = [];
  for (let i = 1; i < C.length; i += 2) {
    lambdaPrime[i - 1] = C[i];
    if (i < C.length - 1) lambdaPrime[i] = 0;
  }

  for (let k = 0; k < numErrors; k += 1) {
    const pow = errPowers[k];
    const xk = GF_EXP[pow];
    const xInv = GF_EXP[(255 - pow) % 255];
    const denom = evalLowFirstPoly(lambdaPrime, xInv);
    if (denom === 0) return false;
    const numer = evalLowFirstPoly(omega, xInv);
    const mag = gfMul(xk, gfDiv(numer, denom));
    block[errIndices[k]] ^= mag;
  }

  // 5. Re-verify all syndromes are strictly zero after correction
  for (let j = 0; j < ecLen; j += 1) {
    if (evalHighFirstPoly(block, GF_EXP[j]) !== 0) {
      return false;
    }
  }
  return true;
}

/* ==========================================================================
   2. BCH Format Info & Version Info Tables
   ========================================================================== */

function popcount32(v: number): number {
  let x = v >>> 0;
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function encodeFormatInfo(ecBits: number, mask: number): number {
  const data = ((ecBits & 0x3) << 3) | (mask & 0x7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

interface FormatTableEntry {
  bits: number;
  ecLevel: QrEcLevel;
  mask: number;
}

const VALID_FORMAT_INFOS: readonly FormatTableEntry[] = (() => {
  const out: FormatTableEntry[] = [];
  for (let ecBits = 0; ecBits < 4; ecBits += 1) {
    for (let mask = 0; mask < 8; mask += 1) {
      out.push({
        bits: encodeFormatInfo(ecBits, mask),
        ecLevel: EC_BITS_TO_LEVEL[ecBits],
        mask,
      });
    }
  }
  return out;
})();

function encodeVersionInfo(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

const VALID_VERSION_INFOS: ReadonlyArray<{ version: number; bits: number }> = (() => {
  const out: Array<{ version: number; bits: number }> = [];
  for (let v = 7; v <= MAX_SUPPORTED_VERSION; v += 1) {
    out.push({ version: v, bits: encodeVersionInfo(v) });
  }
  return out;
})();

function decodeFormatInfoFromCopies(copy1: number, copy2: number): { ecLevel: QrEcLevel; mask: number; dist: number } | null {
  let best: FormatTableEntry | null = null;
  let bestDist = 4; // BCH(15,5) min distance is 7 -> max correctable is 3 bits
  for (let i = 0; i < VALID_FORMAT_INFOS.length; i += 1) {
    const entry = VALID_FORMAT_INFOS[i];
    const d1 = popcount32(copy1 ^ entry.bits);
    if (d1 < bestDist) {
      bestDist = d1;
      best = entry;
      if (bestDist === 0) break;
    }
    const d2 = popcount32(copy2 ^ entry.bits);
    if (d2 < bestDist) {
      bestDist = d2;
      best = entry;
      if (bestDist === 0) break;
    }
  }
  if (!best) return null;
  return { ecLevel: best.ecLevel, mask: best.mask, dist: bestDist };
}

function decodeVersionInfoFromCopies(copy1: number, copy2: number): number | null {
  let bestVersion = 0;
  let bestDist = 4; // BCH(18,6) min distance is 7 -> max correctable is 3 bits
  for (let i = 0; i < VALID_VERSION_INFOS.length; i += 1) {
    const entry = VALID_VERSION_INFOS[i];
    const d1 = popcount32(copy1 ^ entry.bits);
    if (d1 < bestDist) {
      bestDist = d1;
      bestVersion = entry.version;
      if (bestDist === 0) break;
    }
    const d2 = popcount32(copy2 ^ entry.bits);
    if (d2 < bestDist) {
      bestDist = d2;
      bestVersion = entry.version;
      if (bestDist === 0) break;
    }
  }
  return bestVersion > 0 ? bestVersion : null;
}

/* ==========================================================================
   3. Bit Matrix Geometry, Unmasking, De-interleaving & Segment Parsing
   ========================================================================== */

export function totalRawCodewordsForVersion(version: number): number {
  const size = 4 * version + 17;
  let rawBits = size * size - 192 - 2 * (size - 16) - 31;
  if (version >= 2) {
    const numAlign = ALIGNMENT_COORDS[version].length;
    rawBits -= (numAlign * numAlign - 3) * 25 - 2 * (numAlign - 2) * 5;
  }
  if (version >= 7) {
    rawBits -= 36;
  }
  return rawBits >> 3;
}

function buildFunctionMask(version: number, size: number): Uint8Array {
  const mask = new Uint8Array(size * size);
  const markRect = (r0: number, c0: number, h: number, w: number) => {
    const rEnd = Math.min(size, r0 + h);
    const cEnd = Math.min(size, c0 + w);
    for (let r = Math.max(0, r0); r < rEnd; r += 1) {
      const rowOff = r * size;
      for (let c = Math.max(0, c0); c < cEnd; c += 1) {
        mask[rowOff + c] = 1;
      }
    }
  };

  // Finder patterns + separators + format info areas
  markRect(0, 0, 9, 9);
  markRect(0, size - 8, 9, 8);
  markRect(size - 8, 0, 8, 9);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    mask[6 * size + i] = 1;
    mask[i * size + 6] = 1;
  }

  // Alignment patterns
  const align = ALIGNMENT_COORDS[version];
  for (let i = 0; i < align.length; i += 1) {
    const ar = align[i];
    for (let j = 0; j < align.length; j += 1) {
      const ac = align[j];
      if (
        (ar <= 8 && ac <= 8) ||
        (ar <= 8 && ac >= size - 9) ||
        (ar >= size - 9 && ac <= 8)
      ) {
        continue;
      }
      markRect(ar - 2, ac - 2, 5, 5);
    }
  }

  // Version info blocks (v >= 7)
  if (version >= 7) {
    markRect(0, size - 11, 6, 3);
    markRect(size - 11, 0, 3, 6);
  }

  return mask;
}

function isMaskFlipped(maskId: number, r: number, c: number): boolean {
  switch (maskId) {
    case 0:
      return ((r + c) & 1) === 0;
    case 1:
      return (r & 1) === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (((r >> 1) + Math.floor(c / 3)) & 1) === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0;
    default:
      return ((((r + c) % 2) + ((r * c) % 3)) & 1) === 0;
  }
}

class BitReader {
  private readonly bytes: Uint8Array;
  private bitPos = 0;
  private readonly totalBits: number;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.totalBits = bytes.length * 8;
  }

  remaining(): number {
    return this.totalBits - this.bitPos;
  }

  readBits(count: number): number {
    if (count < 0 || count > 24 || this.bitPos + count > this.totalBits) {
      return -1;
    }
    let val = 0;
    for (let i = 0; i < count; i += 1) {
      const byteIdx = this.bitPos >> 3;
      const bitIdx = 7 - (this.bitPos & 7);
      val = (val << 1) | ((this.bytes[byteIdx] >> bitIdx) & 1);
      this.bitPos += 1;
    }
    return val;
  }
}

function decodeDataSegments(dataBytes: Uint8Array, version: number): string | null {
  const reader = new BitReader(dataBytes);
  const textChunks: string[] = [];
  const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
  const pendingBytes: number[] = [];

  const flushPendingBytes = () => {
    if (pendingBytes.length === 0) return;
    textChunks.push(utf8Decoder.decode(new Uint8Array(pendingBytes)));
    pendingBytes.length = 0;
  };

  let sawAnySegment = false;

  while (reader.remaining() >= 4) {
    const mode = reader.readBits(4);
    if (mode === 0b0000) {
      // Terminator
      break;
    }

    if (mode === 0b0001) {
      // Numeric mode
      flushPendingBytes();
      const countBits = version <= 9 ? 10 : version <= 26 ? 12 : 14;
      const count = reader.readBits(countBits);
      if (count < 0) return null;
      let rem = count;
      let digits = '';
      while (rem >= 3) {
        const v = reader.readBits(10);
        if (v < 0 || v >= 1000) return null;
        digits += String(v).padStart(3, '0');
        rem -= 3;
      }
      if (rem === 2) {
        const v = reader.readBits(7);
        if (v < 0 || v >= 100) return null;
        digits += String(v).padStart(2, '0');
      } else if (rem === 1) {
        const v = reader.readBits(4);
        if (v < 0 || v >= 10) return null;
        digits += String(v);
      }
      textChunks.push(digits);
      sawAnySegment = true;
    } else if (mode === 0b0010) {
      // Alphanumeric mode
      flushPendingBytes();
      const countBits = version <= 9 ? 9 : version <= 26 ? 11 : 13;
      const count = reader.readBits(countBits);
      if (count < 0) return null;
      let rem = count;
      let chars = '';
      while (rem >= 2) {
        const v = reader.readBits(11);
        if (v < 0 || v >= 45 * 45) return null;
        chars += ALPHANUMERIC_CHARS[Math.floor(v / 45)] + ALPHANUMERIC_CHARS[v % 45];
        rem -= 2;
      }
      if (rem === 1) {
        const v = reader.readBits(6);
        if (v < 0 || v >= 45) return null;
        chars += ALPHANUMERIC_CHARS[v];
      }
      textChunks.push(chars);
      sawAnySegment = true;
    } else if (mode === 0b0100) {
      // Byte mode (UTF-8 / ISO-8859-1)
      const countBits = version <= 9 ? 8 : 16;
      const count = reader.readBits(countBits);
      if (count < 0 || reader.remaining() < count * 8) return null;
      for (let i = 0; i < count; i += 1) {
        const b = reader.readBits(8);
        if (b < 0) return null;
        pendingBytes.push(b);
      }
      sawAnySegment = true;
    } else if (mode === 0b0111) {
      // ECI mode header (skip assignment number cleanly)
      const first = reader.readBits(8);
      if (first < 0) return null;
      if ((first & 0x80) === 0) {
        // 1-byte ECI
      } else if ((first & 0xc0) === 0x80) {
        if (reader.readBits(8) < 0) return null;
      } else if ((first & 0xe0) === 0xc0) {
        if (reader.readBits(16) < 0) return null;
      } else {
        return null;
      }
    } else if (mode === 0b0101 || mode === 0b1001) {
      // FNC1 first / second position
      if (mode === 0b1001 && reader.readBits(8) < 0) return null;
    } else if (mode === 0b0011) {
      // Structured Append header (16 bits)
      if (reader.readBits(16) < 0) return null;
    } else {
      return null;
    }
  }

  flushPendingBytes();
  if (!sawAnySegment) return null;
  return textChunks.join('');
}

function readFormatInfoBits(matrix: Uint8Array, size: number): { copy1: number; copy2: number } {
  // Copy 1 around top-left finder:
  // bit 0..5 at (0..5, 8), bit 6 at (7, 8), bit 7 at (8, 8), bit 8 at (8, 7), bits 9..14 at (8, 5..0)
  let copy1 = 0;
  for (let i = 0; i <= 5; i += 1) {
    copy1 |= (matrix[i * size + 8] & 1) << i;
  }
  copy1 |= (matrix[7 * size + 8] & 1) << 6;
  copy1 |= (matrix[8 * size + 8] & 1) << 7;
  copy1 |= (matrix[8 * size + 7] & 1) << 8;
  for (let i = 9; i < 15; i += 1) {
    copy1 |= (matrix[8 * size + (14 - i)] & 1) << i;
  }

  // Copy 2:
  // bits 0..7 at (8, size-1..size-8), bits 8..14 at (size-7..size-1, 8)
  let copy2 = 0;
  for (let i = 0; i < 8; i += 1) {
    copy2 |= (matrix[8 * size + (size - 1 - i)] & 1) << i;
  }
  for (let i = 8; i < 15; i += 1) {
    copy2 |= (matrix[(size - 15 + i) * size + 8] & 1) << i;
  }

  return { copy1, copy2 };
}

function readVersionInfoBits(matrix: Uint8Array, size: number): { copy1: number; copy2: number } {
  let copy1 = 0;
  let copy2 = 0;
  for (let i = 0; i < 18; i += 1) {
    const a = Math.floor(i / 3);
    const b = size - 11 + (i % 3);
    copy1 |= (matrix[a * size + b] & 1) << i;
    copy2 |= (matrix[b * size + a] & 1) << i;
  }
  return { copy1, copy2 };
}

function decodeOrientedBitMatrix(matrix: Uint8Array, size: number): DecodedQrResult | null {
  if (size < 21 || ((size - 17) & 3) !== 0) return null;
  let version = (size - 17) >> 2;
  if (version < 1 || version > MAX_SUPPORTED_VERSION) return null;

  // Verify version info for V7+ (still tolerate minor damage if dimension matches)
  if (version >= 7) {
    const { copy1: v1, copy2: v2 } = readVersionInfoBits(matrix, size);
    const decodedVer = decodeVersionInfoFromCopies(v1, v2);
    if (decodedVer !== null && decodedVer === version) {
      version = decodedVer;
    }
  }

  const { copy1, copy2 } = readFormatInfoBits(matrix, size);
  const fmt = decodeFormatInfoFromCopies(copy1, copy2);
  if (!fmt) return null;

  const { ecLevel, mask } = fmt;
  const totalCodewords = totalRawCodewordsForVersion(version);
  const ecPerBlock = EC_CODEWORDS_PER_BLOCK[ecLevel][version];
  const totalBlocks = NUM_ERROR_CORRECTION_BLOCKS[ecLevel][version];
  if (!ecPerBlock || !totalBlocks) return null;

  const funcMask = buildFunctionMask(version, size);

  // Extract raw interleaved codewords in ISO/IEC 18004 zig-zag order
  const rawCodewords = new Uint8Array(totalCodewords);
  let cwIdx = 0;
  let curByte = 0;
  let bitCount = 0;
  let dirUp = true;

  for (let col = size - 1; col > 0 && cwIdx < totalCodewords; col -= 2) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size && cwIdx < totalCodewords; step += 1) {
      const r = dirUp ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = col - dc;
        const idx = r * size + c;
        if (funcMask[idx]) continue;
        let bit = matrix[idx] & 1;
        if (isMaskFlipped(mask, r, c)) bit ^= 1;
        curByte = (curByte << 1) | bit;
        bitCount += 1;
        if (bitCount === 8) {
          rawCodewords[cwIdx] = curByte;
          cwIdx += 1;
          curByte = 0;
          bitCount = 0;
          if (cwIdx >= totalCodewords) break;
        }
      }
    }
    dirUp = !dirUp;
  }

  if (cwIdx < totalCodewords) return null;

  // De-interleave into RS blocks
  const g2Blocks = totalCodewords % totalBlocks;
  const g1Blocks = totalBlocks - g2Blocks;
  const shortBlockTotal = Math.floor(totalCodewords / totalBlocks);
  const g1Data = shortBlockTotal - ecPerBlock;
  const g2Data = g2Blocks > 0 ? shortBlockTotal + 1 - ecPerBlock : 0;

  const blocks: Uint8Array[] = [];
  const dataLens: number[] = [];
  for (let i = 0; i < g1Blocks; i += 1) {
    blocks.push(new Uint8Array(g1Data + ecPerBlock));
    dataLens.push(g1Data);
  }
  for (let i = 0; i < g2Blocks; i += 1) {
    blocks.push(new Uint8Array(g2Data + ecPerBlock));
    dataLens.push(g2Data);
  }

  let rawOffset = 0;
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let byteIdx = 0; byteIdx < maxDataLen; byteIdx += 1) {
    for (let b = 0; b < totalBlocks; b += 1) {
      if (byteIdx < dataLens[b]) {
        blocks[b][byteIdx] = rawCodewords[rawOffset];
        rawOffset += 1;
      }
    }
  }
  for (let ecIdx = 0; ecIdx < ecPerBlock; ecIdx += 1) {
    for (let b = 0; b < totalBlocks; b += 1) {
      blocks[b][dataLens[b] + ecIdx] = rawCodewords[rawOffset];
      rawOffset += 1;
    }
  }

  // GF(256) Reed-Solomon error correction per block
  let totalDataBytes = 0;
  for (let b = 0; b < totalBlocks; b += 1) {
    if (!rsCorrectBlock(blocks[b], ecPerBlock)) {
      return null;
    }
    totalDataBytes += dataLens[b];
  }

  // Concatenate corrected data bytes
  const dataBytes = new Uint8Array(totalDataBytes);
  let outPos = 0;
  for (let b = 0; b < totalBlocks; b += 1) {
    dataBytes.set(blocks[b].subarray(0, dataLens[b]), outPos);
    outPos += dataLens[b];
  }

  const text = decodeDataSegments(dataBytes, version);
  if (text === null) return null;

  return { text, version, ecLevel };
}

function mirrorBitMatrix(matrix: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size * size);
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      out[c * size + r] = matrix[r * size + c];
    }
  }
  return out;
}

/**
 * Decode a sampled `size x size` QR bit matrix (1 = dark, 0 = light).
 * Automatically handles mirrored scans (e.g. front-facing selfie camera).
 */
export function decodeQrFromBitMatrix(matrix: Uint8Array, size: number): DecodedQrResult | null {
  const direct = decodeOrientedBitMatrix(matrix, size);
  if (direct) return direct;
  return decodeOrientedBitMatrix(mirrorBitMatrix(matrix, size), size);
}

/* ==========================================================================
   4. Adaptive Local Block Thresholding & Global Otsu Fallback
   ========================================================================== */

function rgbaToLuma(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number): Uint8Array {
  const count = width * height;
  const luma = new Uint8Array(count);
  for (let i = 0, p = 0; i < count; i += 1, p += 4) {
    // Fast integer Rec.601 luminance: (77R + 150G + 29B) >> 8
    luma[i] = (77 * rgba[p] + 150 * rgba[p + 1] + 29 * rgba[p + 2]) >> 8;
  }
  return luma;
}

/**
 * Adaptive local 8x8 block thresholding with 5x5 neighborhood smoothing (ZXing HybridBinarizer style).
 * Returns binary matrix (1 = dark, 0 = light).
 */
function binarizeAdaptive(luma: Uint8Array, width: number, height: number): Uint8Array {
  const BLOCK_SHIFT = 3; // 8x8 blocks
  const BLOCK_SIZE = 8;
  const subW = Math.max(1, (width + BLOCK_SIZE - 1) >> BLOCK_SHIFT);
  const subH = Math.max(1, (height + BLOCK_SIZE - 1) >> BLOCK_SHIFT);
  const blackPoints = new Uint8Array(subW * subH);

  let globalMin = 255;
  let globalMax = 0;
  for (let i = 0; i < luma.length; i += 4) {
    const v = luma[i];
    if (v < globalMin) globalMin = v;
    if (v > globalMax) globalMax = v;
  }
  const globalMid = (globalMin + globalMax) >> 1;

  for (let by = 0; by < subH; by += 1) {
    const yStart = Math.min(by << BLOCK_SHIFT, Math.max(0, height - BLOCK_SIZE));
    const yEnd = Math.min(height, yStart + BLOCK_SIZE);
    for (let bx = 0; bx < subW; bx += 1) {
      const xStart = Math.min(bx << BLOCK_SHIFT, Math.max(0, width - BLOCK_SIZE));
      const xEnd = Math.min(width, xStart + BLOCK_SIZE);

      let sum = 0;
      let min = 255;
      let max = 0;
      let count = 0;

      for (let y = yStart; y < yEnd; y += 1) {
        const rowOff = y * width;
        for (let x = xStart; x < xEnd; x += 1) {
          const v = luma[rowOff + x];
          sum += v;
          if (v < min) min = v;
          if (v > max) max = v;
          count += 1;
        }
      }

      let avg = count > 0 ? Math.floor(sum / count) : globalMid;
      if (max - min <= 24) {
        // Low-contrast flat block (quiet zone or solid patch): avoid flipping uniform white/black
        avg = min >> 1;
        if (by > 0 && bx > 0) {
          const neighborAvg =
            (blackPoints[(by - 1) * subW + bx] +
              2 * blackPoints[by * subW + (bx - 1)] +
              blackPoints[(by - 1) * subW + (bx - 1)]) >>
            2;
          if (min < neighborAvg) {
            avg = neighborAvg;
          }
        }
      }
      blackPoints[by * subW + bx] = avg;
    }
  }

  const bin = new Uint8Array(width * height);
  for (let by = 0; by < subH; by += 1) {
    const yStart = by << BLOCK_SHIFT;
    const yEnd = Math.min(height, yStart + BLOCK_SIZE);
    const top = Math.max(0, Math.min(subH - 5, by - 2));
    const bottom = Math.min(subH - 1, top + 4);

    for (let bx = 0; bx < subW; bx += 1) {
      const xStart = bx << BLOCK_SHIFT;
      const xEnd = Math.min(width, xStart + BLOCK_SIZE);
      const left = Math.max(0, Math.min(subW - 5, bx - 2));
      const right = Math.min(subW - 1, left + 4);

      let sum = 0;
      let nBlocks = 0;
      for (let ny = top; ny <= bottom; ny += 1) {
        const rowOff = ny * subW;
        for (let nx = left; nx <= right; nx += 1) {
          sum += blackPoints[rowOff + nx];
          nBlocks += 1;
        }
      }
      const thresh = nBlocks > 0 ? Math.floor(sum / nBlocks) : globalMid;

      for (let y = yStart; y < yEnd; y += 1) {
        const rowOff = y * width;
        for (let x = xStart; x < xEnd; x += 1) {
          bin[rowOff + x] = luma[rowOff + x] <= thresh ? 1 : 0;
        }
      }
    }
  }

  return bin;
}

/**
 * Fast Otsu global threshold binarizer (ideal fallback for crisp/low-res digital QR images).
 */
function binarizeGlobalOtsu(luma: Uint8Array, width: number, height: number): Uint8Array {
  const hist = new Uint32Array(256);
  const total = width * height;
  for (let i = 0; i < total; i += 1) {
    hist[luma[i]] += 1;
  }

  let sumAll = 0;
  for (let t = 0; t < 256; t += 1) sumAll += t * hist[t];

  let sumB = 0;
  let wB = 0;
  let bestVar = -1;
  let bestThresh = 127;

  for (let t = 0; t < 256; t += 1) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const diff = mB - mF;
    const betweenVar = wB * wF * diff * diff;
    if (betweenVar > bestVar) {
      bestVar = betweenVar;
      bestThresh = t;
    }
  }

  const bin = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    bin[i] = luma[i] <= bestThresh ? 1 : 0;
  }
  return bin;
}

/**
 * Fast 3x3 binary majority (median) despeckle filter to crush salt-and-pepper camera/sensor noise.
 * Only invoked as a fallback if direct adaptive & Otsu passes do not yield a valid QR.
 */
function despeckleBinary3x3(bin: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height);
  out.set(bin);
  for (let y = 1; y < height - 1; y += 1) {
    const prevRow = (y - 1) * width;
    const curRow = y * width;
    const nextRow = (y + 1) * width;
    for (let x = 1; x < width - 1; x += 1) {
      const sum =
        bin[prevRow + x - 1] +
        bin[prevRow + x] +
        bin[prevRow + x + 1] +
        bin[curRow + x - 1] +
        bin[curRow + x] +
        bin[curRow + x + 1] +
        bin[nextRow + x - 1] +
        bin[nextRow + x] +
        bin[nextRow + x + 1];
      out[curRow + x] = sum >= 5 ? 1 : 0;
    }
  }
  return out;
}

/* ==========================================================================
   5. Finder Pattern (1:1:3:1:1) Detector + Horizontal/Vertical/Diagonal Checks
   ========================================================================== */

interface FinderPattern {
  x: number;
  y: number;
  moduleSize: number;
  count: number;
}

function foundPatternRatio(c0: number, c1: number, c2: number, c3: number, c4: number): boolean {
  const total = c0 + c1 + c2 + c3 + c4;
  if (total < 7) return false;
  const modSize = total / 7;
  const maxVar = modSize * 0.55;
  return (
    Math.abs(modSize - c0) < maxVar &&
    Math.abs(modSize - c1) < maxVar &&
    Math.abs(3 * modSize - c2) < 3 * maxVar &&
    Math.abs(modSize - c3) < maxVar &&
    Math.abs(modSize - c4) < maxVar
  );
}

function foundPatternDiagonalRatio(c0: number, c1: number, c2: number, c3: number, c4: number): boolean {
  const total = c0 + c1 + c2 + c3 + c4;
  if (total < 7) return false;
  const modSize = total / 7;
  const maxVar = modSize * 0.75;
  return (
    Math.abs(modSize - c0) < maxVar &&
    Math.abs(modSize - c1) < maxVar &&
    Math.abs(3 * modSize - c2) < 3 * maxVar &&
    Math.abs(modSize - c3) < maxVar &&
    Math.abs(modSize - c4) < maxVar
  );
}

function centerFromEnd(c2: number, c3: number, c4: number, end: number): number {
  return end - c4 - c3 - c2 * 0.5;
}

function crossCheckVertical(
  bin: Uint8Array,
  w: number,
  h: number,
  startY: number,
  centerX: number,
  maxCount: number,
  origTotal: number,
): number {
  const cx = Math.floor(centerX);
  if (cx < 0 || cx >= w) return Number.NaN;
  const maxTotalDiff = origTotal * 0.4;
  let y = Math.floor(startY);
  if (y < 0 || y >= h || bin[y * w + cx] === 0) return Number.NaN;

  let c2 = 0;
  while (y >= 0 && bin[y * w + cx] === 1) {
    c2 += 1;
    y -= 1;
  }
  if (y < 0) return Number.NaN;

  let c1 = 0;
  while (y >= 0 && bin[y * w + cx] === 0 && c1 <= maxCount) {
    c1 += 1;
    y -= 1;
  }
  if (y < 0 || c1 > maxCount) return Number.NaN;

  let c0 = 0;
  while (y >= 0 && bin[y * w + cx] === 1 && c0 <= maxCount) {
    c0 += 1;
    y -= 1;
  }
  if (c0 === 0 || c0 > maxCount) return Number.NaN;

  y = Math.floor(startY) + 1;
  while (y < h && bin[y * w + cx] === 1) {
    c2 += 1;
    y += 1;
  }
  if (y >= h) return Number.NaN;

  let c3 = 0;
  while (y < h && bin[y * w + cx] === 0 && c3 <= maxCount) {
    c3 += 1;
    y += 1;
  }
  if (y >= h || c3 > maxCount) return Number.NaN;

  let c4 = 0;
  while (y < h && bin[y * w + cx] === 1 && c4 <= maxCount) {
    c4 += 1;
    y += 1;
  }
  if (c4 === 0 || c4 > maxCount) return Number.NaN;

  const total = c0 + c1 + c2 + c3 + c4;
  if (Math.abs(total - origTotal) >= maxTotalDiff) return Number.NaN;
  if (!foundPatternRatio(c0, c1, c2, c3, c4)) return Number.NaN;
  return centerFromEnd(c2, c3, c4, y);
}

function crossCheckHorizontal(
  bin: Uint8Array,
  w: number,
  h: number,
  startX: number,
  centerY: number,
  maxCount: number,
  origTotal: number,
): number {
  const cy = Math.floor(centerY);
  if (cy < 0 || cy >= h) return Number.NaN;
  const rowOff = cy * w;
  const maxTotalDiff = origTotal * 0.4;
  let x = Math.floor(startX);
  if (x < 0 || x >= w || bin[rowOff + x] === 0) return Number.NaN;

  let c2 = 0;
  while (x >= 0 && bin[rowOff + x] === 1) {
    c2 += 1;
    x -= 1;
  }
  if (x < 0) return Number.NaN;

  let c1 = 0;
  while (x >= 0 && bin[rowOff + x] === 0 && c1 <= maxCount) {
    c1 += 1;
    x -= 1;
  }
  if (x < 0 || c1 > maxCount) return Number.NaN;

  let c0 = 0;
  while (x >= 0 && bin[rowOff + x] === 1 && c0 <= maxCount) {
    c0 += 1;
    x -= 1;
  }
  if (c0 === 0 || c0 > maxCount) return Number.NaN;

  x = Math.floor(startX) + 1;
  while (x < w && bin[rowOff + x] === 1) {
    c2 += 1;
    x += 1;
  }
  if (x >= w) return Number.NaN;

  let c3 = 0;
  while (x < w && bin[rowOff + x] === 0 && c3 <= maxCount) {
    c3 += 1;
    x += 1;
  }
  if (x >= w || c3 > maxCount) return Number.NaN;

  let c4 = 0;
  while (x < w && bin[rowOff + x] === 1 && c4 <= maxCount) {
    c4 += 1;
    x += 1;
  }
  if (c4 === 0 || c4 > maxCount) return Number.NaN;

  const total = c0 + c1 + c2 + c3 + c4;
  if (Math.abs(total - origTotal) >= maxTotalDiff) return Number.NaN;
  if (!foundPatternRatio(c0, c1, c2, c3, c4)) return Number.NaN;
  return centerFromEnd(c2, c3, c4, x);
}

function crossCheckDiagonal(
  bin: Uint8Array,
  w: number,
  h: number,
  centerY: number,
  centerX: number,
  dxDir: number,
): boolean {
  const cy = Math.floor(centerY);
  const cx = Math.floor(centerX);
  if (cy < 0 || cy >= h || cx < 0 || cx >= w || bin[cy * w + cx] === 0) return false;

  let i = 0;
  let c2 = 0;
  while (
    cy - i >= 0 &&
    cx - i * dxDir >= 0 &&
    cx - i * dxDir < w &&
    bin[(cy - i) * w + (cx - i * dxDir)] === 1
  ) {
    c2 += 1;
    i += 1;
  }
  let c1 = 0;
  while (
    cy - i >= 0 &&
    cx - i * dxDir >= 0 &&
    cx - i * dxDir < w &&
    bin[(cy - i) * w + (cx - i * dxDir)] === 0
  ) {
    c1 += 1;
    i += 1;
  }
  if (c1 === 0) return false;
  let c0 = 0;
  while (
    cy - i >= 0 &&
    cx - i * dxDir >= 0 &&
    cx - i * dxDir < w &&
    bin[(cy - i) * w + (cx - i * dxDir)] === 1
  ) {
    c0 += 1;
    i += 1;
  }
  if (c0 === 0) return false;

  i = 1;
  while (
    cy + i < h &&
    cx + i * dxDir >= 0 &&
    cx + i * dxDir < w &&
    bin[(cy + i) * w + (cx + i * dxDir)] === 1
  ) {
    c2 += 1;
    i += 1;
  }
  let c3 = 0;
  while (
    cy + i < h &&
    cx + i * dxDir >= 0 &&
    cx + i * dxDir < w &&
    bin[(cy + i) * w + (cx + i * dxDir)] === 0
  ) {
    c3 += 1;
    i += 1;
  }
  if (c3 === 0) return false;
  let c4 = 0;
  while (
    cy + i < h &&
    cx + i * dxDir >= 0 &&
    cx + i * dxDir < w &&
    bin[(cy + i) * w + (cx + i * dxDir)] === 1
  ) {
    c4 += 1;
    i += 1;
  }
  if (c4 === 0) return false;

  return foundPatternDiagonalRatio(c0, c1, c2, c3, c4);
}

function findFinderPatterns(bin: Uint8Array, w: number, h: number, rowStep: number): FinderPattern[] {
  const candidates: FinderPattern[] = [];

  const handleCandidate = (c0: number, c1: number, c2: number, c3: number, c4: number, row: number, endX: number) => {
    const total = c0 + c1 + c2 + c3 + c4;
    const estX = centerFromEnd(c2, c3, c4, endX);
    const maxCount = Math.ceil(c2 * 1.5);
    const cy = crossCheckVertical(bin, w, h, row, estX, maxCount, total);
    if (Number.isNaN(cy)) return;
    const cx = crossCheckHorizontal(bin, w, h, estX, cy, maxCount, total);
    if (Number.isNaN(cx)) return;
    if (!crossCheckDiagonal(bin, w, h, cy, cx, 1) && !crossCheckDiagonal(bin, w, h, cy, cx, -1)) {
      return;
    }

    const modSize = total / 7;
    for (let i = 0; i < candidates.length; i += 1) {
      const p = candidates[i];
      const tol = Math.max(modSize, p.moduleSize) * 1.5;
      if (
        Math.abs(p.x - cx) <= tol &&
        Math.abs(p.y - cy) <= tol &&
        Math.abs(p.moduleSize - modSize) <= Math.max(1.5, p.moduleSize * 0.5)
      ) {
        const nextCount = p.count + 1;
        p.x = (p.x * p.count + cx) / nextCount;
        p.y = (p.y * p.count + cy) / nextCount;
        p.moduleSize = (p.moduleSize * p.count + modSize) / nextCount;
        p.count = nextCount;
        return;
      }
    }
    candidates.push({ x: cx, y: cy, moduleSize: modSize, count: 1 });
  };

  const stateCounts = [0, 0, 0, 0, 0];

  for (let y = Math.min(rowStep - 1, h - 1); y < h; y += rowStep) {
    stateCounts[0] = 0;
    stateCounts[1] = 0;
    stateCounts[2] = 0;
    stateCounts[3] = 0;
    stateCounts[4] = 0;
    let state = 0;
    const rowOff = y * w;

    for (let x = 0; x < w; x += 1) {
      if (bin[rowOff + x] === 1) {
        if ((state & 1) === 1) state += 1;
        stateCounts[state] += 1;
      } else if ((state & 1) === 0) {
        if (state === 4) {
          if (foundPatternRatio(stateCounts[0], stateCounts[1], stateCounts[2], stateCounts[3], stateCounts[4])) {
            handleCandidate(stateCounts[0], stateCounts[1], stateCounts[2], stateCounts[3], stateCounts[4], y, x);
            stateCounts[0] = 0;
            stateCounts[1] = 0;
            stateCounts[2] = 0;
            stateCounts[3] = 0;
            stateCounts[4] = 0;
            state = 0;
          } else {
            stateCounts[0] = stateCounts[2];
            stateCounts[1] = stateCounts[3];
            stateCounts[2] = stateCounts[4];
            stateCounts[3] = 1;
            stateCounts[4] = 0;
            state = 3;
          }
        } else {
          state += 1;
          stateCounts[state] += 1;
        }
      } else {
        stateCounts[state] += 1;
      }
    }
    if (
      state === 4 &&
      foundPatternRatio(stateCounts[0], stateCounts[1], stateCounts[2], stateCounts[3], stateCounts[4])
    ) {
      handleCandidate(stateCounts[0], stateCounts[1], stateCounts[2], stateCounts[3], stateCounts[4], y, w);
    }
  }

  return candidates;
}

interface OrderedFinders {
  topLeft: FinderPattern;
  topRight: FinderPattern;
  bottomLeft: FinderPattern;
}

function orderFinderTriple(a: FinderPattern, b: FinderPattern, c: FinderPattern): OrderedFinders {
  const distSq = (p1: FinderPattern, p2: FinderPattern) =>
    (p1.x - p2.x) * (p1.x - p2.x) + (p1.y - p2.y) * (p1.y - p2.y);

  const dAB = distSq(a, b);
  const dBC = distSq(b, c);
  const dCA = distSq(c, a);

  let topLeft: FinderPattern;
  let p1: FinderPattern;
  let p2: FinderPattern;

  if (dBC >= dAB && dBC >= dCA) {
    topLeft = a;
    p1 = b;
    p2 = c;
  } else if (dCA >= dAB && dCA >= dBC) {
    topLeft = b;
    p1 = a;
    p2 = c;
  } else {
    topLeft = c;
    p1 = a;
    p2 = b;
  }

  // Screen space (X right, Y down): cross((TR - TL), (BL - TL)) > 0
  const cross =
    (p1.x - topLeft.x) * (p2.y - topLeft.y) - (p1.y - topLeft.y) * (p2.x - topLeft.x);
  if (cross > 0) {
    return { topLeft, topRight: p1, bottomLeft: p2 };
  }
  return { topLeft, topRight: p2, bottomLeft: p1 };
}

function selectTopFinderTriples(candidates: FinderPattern[]): OrderedFinders[] {
  if (candidates.length < 3) return [];
  const sorted = candidates
    .slice()
    .sort((a, b) => b.count - a.count)
    .slice(0, 12);

  const scored: Array<{ triple: OrderedFinders; score: number }> = [];

  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      for (let k = j + 1; k < sorted.length; k += 1) {
        const a = sorted[i];
        const b = sorted[j];
        const c = sorted[k];
        const avgMod = (a.moduleSize + b.moduleSize + c.moduleSize) / 3;
        const modSpread =
          (Math.abs(a.moduleSize - avgMod) +
            Math.abs(b.moduleSize - avgMod) +
            Math.abs(c.moduleSize - avgMod)) /
          Math.max(0.5, avgMod);
        if (modSpread > 1.0) continue;

        const ordered = orderFinderTriple(a, b, c);
        const { topLeft, topRight, bottomLeft } = ordered;
        const v1x = topRight.x - topLeft.x;
        const v1y = topRight.y - topLeft.y;
        const v2x = bottomLeft.x - topLeft.x;
        const v2y = bottomLeft.y - topLeft.y;
        const len1 = Math.hypot(v1x, v1y);
        const len2 = Math.hypot(v2x, v2y);
        if (len1 < avgMod * 10 || len2 < avgMod * 10) continue;

        const lenRatio = Math.max(len1, len2) / Math.min(len1, len2);
        if (lenRatio > 1.75) continue;

        const cosAngle = Math.abs((v1x * v2x + v1y * v2y) / (len1 * len2));
        if (cosAngle > 0.45) continue;

        const supportBonus = 1 / (1 + a.count + b.count + c.count);
        const score = modSpread * 2.0 + (lenRatio - 1) * 1.5 + cosAngle * 2.5 + supportBonus;
        scored.push({ triple: ordered, score });
      }
    }
  }

  scored.sort((u, v) => u.score - v.score);
  return scored.slice(0, 6).map((s) => s.triple);
}

/* ==========================================================================
   6. Alignment Pattern Locator (Versions 2–25) & Projective Homography
   ========================================================================== */

interface Point2D {
  x: number;
  y: number;
}

function findAlignmentPattern(
  bin: Uint8Array,
  w: number,
  h: number,
  estX: number,
  estY: number,
  modSize: number,
  searchRadius?: number,
): Point2D | null {
  const radius = Math.max(12, Math.round(searchRadius ?? modSize * 7.5));
  const minX = Math.max(0, Math.floor(estX - radius));
  const maxX = Math.min(w - 1, Math.ceil(estX + radius));
  const minY = Math.max(0, Math.floor(estY - radius));
  const maxY = Math.min(h - 1, Math.ceil(estY + radius));
  const maxVar = Math.max(1.2, modSize * 0.7);
  const minOuter = Math.max(1, Math.floor(modSize * 0.45));

  // Alignment pattern has NO white separator around it, so outer dark runs c0 & c4 have NO upper bound,
  // while the inner (white, black, white) runs (c1, c2, c3) are strictly 1:1:1 ~= modSize.
  const checkAlignInner = (c0: number, c1: number, c2: number, c3: number, c4: number): boolean => {
    if (c0 < minOuter || c4 < minOuter) return false;
    const innerAvg = (c1 + c2 + c3) / 3;
    if (Math.abs(innerAvg - modSize) > maxVar) return false;
    const tol = Math.max(1.0, innerAvg * 0.6);
    return (
      Math.abs(c1 - innerAvg) <= tol &&
      Math.abs(c2 - innerAvg) <= tol &&
      Math.abs(c3 - innerAvg) <= tol
    );
  };

  const crossCheckAlignY = (startY: number, cx: number): { cy: number; modY: number } | null => {
    const ix = Math.floor(cx);
    if (ix < 0 || ix >= w) return null;
    let y = startY;
    if (bin[y * w + ix] === 0) return null;
    const maxInner = Math.ceil(modSize * 2.2);
    let c2 = 0;
    while (y >= minY && bin[y * w + ix] === 1 && c2 <= maxInner) {
      c2 += 1;
      y -= 1;
    }
    let c1 = 0;
    while (y >= minY && bin[y * w + ix] === 0 && c1 <= maxInner) {
      c1 += 1;
      y -= 1;
    }
    let c0 = 0;
    while (y >= 0 && bin[y * w + ix] === 1 && c0 < minOuter + 2) {
      c0 += 1;
      y -= 1;
    }
    if (c0 < minOuter || c1 === 0) return null;

    y = startY + 1;
    while (y <= maxY && bin[y * w + ix] === 1 && c2 <= maxInner) {
      c2 += 1;
      y += 1;
    }
    let c3 = 0;
    while (y <= maxY && bin[y * w + ix] === 0 && c3 <= maxInner) {
      c3 += 1;
      y += 1;
    }
    let c4 = 0;
    while (y < h && bin[y * w + ix] === 1 && c4 < minOuter + 2) {
      c4 += 1;
      y += 1;
    }
    if (!checkAlignInner(c0, c1, c2, c3, c4)) return null;
    const cy = y - c4 - c3 - c2 * 0.5;
    return { cy, modY: (c1 + c2 + c3) / 3 };
  };

  // Verify the 5x5 alignment bullseye template (center dark, 8-neighbor ring light, 16-outer ring dark)
  const scoreBullseye5x5 = (cx: number, cy: number, stepX: number, stepY: number): number => {
    let matches = 0;
    for (let dr = -2; dr <= 2; dr += 1) {
      const py = Math.floor(cy + dr * stepY);
      if (py < 0 || py >= h) return 0;
      const rowOff = py * w;
      for (let dc = -2; dc <= 2; dc += 1) {
        const px = Math.floor(cx + dc * stepX);
        if (px < 0 || px >= w) return 0;
        const expected = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0) ? 1 : 0;
        if (bin[rowOff + px] === expected) matches += 1;
      }
    }
    return matches;
  };

  let best: Point2D | null = null;
  let bestScore = 20; // Require >= 21/25 template matches
  let bestDistSq = Number.POSITIVE_INFINITY;
  const counts = [0, 0, 0, 0, 0];

  for (let y = minY; y <= maxY; y += 1) {
    counts[0] = 0;
    counts[1] = 0;
    counts[2] = 0;
    counts[3] = 0;
    counts[4] = 0;
    let state = 0;
    const rowOff = y * w;
    for (let x = minX; x <= maxX; x += 1) {
      const dark = bin[rowOff + x] === 1;
      if (dark) {
        if ((state & 1) === 1) state += 1;
        counts[state] += 1;
      } else if ((state & 1) === 0) {
        if (state === 4) {
          if (checkAlignInner(counts[0], counts[1], counts[2], counts[3], counts[4])) {
            const cx = x - counts[4] - counts[3] - counts[2] * 0.5;
            const modX = (counts[1] + counts[2] + counts[3]) / 3;
            const resY = crossCheckAlignY(y, cx);
            if (resY) {
              const score = scoreBullseye5x5(cx, resY.cy, modX, resY.modY);
              if (score >= bestScore) {
                const dSq = (cx - estX) * (cx - estX) + (resY.cy - estY) * (resY.cy - estY);
                if (score > bestScore || dSq < bestDistSq) {
                  bestScore = score;
                  bestDistSq = dSq;
                  best = { x: cx, y: resY.cy };
                }
              }
            }
          }
          counts[0] = counts[2];
          counts[1] = counts[3];
          counts[2] = counts[4];
          counts[3] = 1;
          counts[4] = 0;
          state = 3;
        } else {
          state += 1;
          counts[state] += 1;
        }
      } else {
        counts[state] += 1;
      }
    }
    if (state === 4 && checkAlignInner(counts[0], counts[1], counts[2], counts[3], counts[4])) {
      const cx = maxX + 1 - counts[4] - counts[3] - counts[2] * 0.5;
      const modX = (counts[1] + counts[2] + counts[3]) / 3;
      const resY = crossCheckAlignY(y, cx);
      if (resY) {
        const score = scoreBullseye5x5(cx, resY.cy, modX, resY.modY);
        if (score >= bestScore) {
          const dSq = (cx - estX) * (cx - estX) + (resY.cy - estY) * (resY.cy - estY);
          if (score > bestScore || dSq < bestDistSq) {
            bestScore = score;
            bestDistSq = dSq;
            best = { x: cx, y: resY.cy };
          }
        }
      }
    }
  }

  return best;
}

interface Homography3x3 {
  a11: number;
  a12: number;
  a13: number;
  a21: number;
  a22: number;
  a23: number;
  a31: number;
  a32: number;
  a33: number;
}

function squareToQuad(p0: Point2D, p1: Point2D, p2: Point2D, p3: Point2D): Homography3x3 {
  const dx3 = p0.x - p1.x + p2.x - p3.x;
  const dy3 = p0.y - p1.y + p2.y - p3.y;
  if (Math.abs(dx3) < 1e-9 && Math.abs(dy3) < 1e-9) {
    return {
      a11: p1.x - p0.x,
      a12: p3.x - p0.x,
      a13: p0.x,
      a21: p1.y - p0.y,
      a22: p3.y - p0.y,
      a23: p0.y,
      a31: 0,
      a32: 0,
      a33: 1,
    };
  }
  const dx1 = p1.x - p2.x;
  const dx2 = p3.x - p2.x;
  const dy1 = p1.y - p2.y;
  const dy2 = p3.y - p2.y;
  const denom = dx1 * dy2 - dx2 * dy1;
  const a31 = (dx3 * dy2 - dx2 * dy3) / denom;
  const a32 = (dx1 * dy3 - dx3 * dy1) / denom;
  return {
    a11: p1.x - p0.x + a31 * p1.x,
    a12: p3.x - p0.x + a32 * p3.x,
    a13: p0.x,
    a21: p1.y - p0.y + a31 * p1.y,
    a22: p3.y - p0.y + a32 * p3.y,
    a23: p0.y,
    a31,
    a32,
    a33: 1,
  };
}

function adjugate3x3(m: Homography3x3): Homography3x3 {
  return {
    a11: m.a22 * m.a33 - m.a23 * m.a32,
    a12: m.a13 * m.a32 - m.a12 * m.a33,
    a13: m.a12 * m.a23 - m.a13 * m.a22,
    a21: m.a23 * m.a31 - m.a21 * m.a33,
    a22: m.a11 * m.a33 - m.a13 * m.a31,
    a23: m.a13 * m.a21 - m.a11 * m.a23,
    a31: m.a21 * m.a32 - m.a22 * m.a31,
    a32: m.a12 * m.a31 - m.a11 * m.a32,
    a33: m.a11 * m.a22 - m.a12 * m.a21,
  };
}

function mul3x3(a: Homography3x3, b: Homography3x3): Homography3x3 {
  return {
    a11: a.a11 * b.a11 + a.a12 * b.a21 + a.a13 * b.a31,
    a12: a.a11 * b.a12 + a.a12 * b.a22 + a.a13 * b.a32,
    a13: a.a11 * b.a13 + a.a12 * b.a23 + a.a13 * b.a33,
    a21: a.a21 * b.a11 + a.a22 * b.a21 + a.a23 * b.a31,
    a22: a.a21 * b.a12 + a.a22 * b.a22 + a.a23 * b.a32,
    a23: a.a21 * b.a13 + a.a22 * b.a23 + a.a23 * b.a33,
    a31: a.a31 * b.a11 + a.a32 * b.a21 + a.a33 * b.a31,
    a32: a.a31 * b.a12 + a.a32 * b.a22 + a.a33 * b.a32,
    a33: a.a31 * b.a13 + a.a32 * b.a23 + a.a33 * b.a33,
  };
}

/**
 * Compute projective homography mapping module space (u, v) -> image space (x, y).
 */
function buildQuadToQuadHomography(
  src0: Point2D,
  src1: Point2D,
  src2: Point2D,
  src3: Point2D,
  dst0: Point2D,
  dst1: Point2D,
  dst2: Point2D,
  dst3: Point2D,
): Homography3x3 {
  const sToQ = squareToQuad(dst0, dst1, dst2, dst3);
  const qToS = adjugate3x3(squareToQuad(src0, src1, src2, src3));
  return mul3x3(sToQ, qToS);
}

function sampleQrGrid(
  bin: Uint8Array,
  w: number,
  h: number,
  dimension: number,
  H: Homography3x3,
  modSize: number,
): Uint8Array {
  const grid = new Uint8Array(dimension * dimension);
  const useMajority = modSize >= 3.0;
  const eps = 0.22;

  for (let r = 0; r < dimension; r += 1) {
    const v = r + 0.5;
    const rowOff = r * dimension;
    for (let c = 0; c < dimension; c += 1) {
      const u = c + 0.5;
      const denom = H.a31 * u + H.a32 * v + H.a33;
      if (Math.abs(denom) < 1e-9) continue;

      if (!useMajority) {
        const ix = Math.floor((H.a11 * u + H.a12 * v + H.a13) / denom);
        const iy = Math.floor((H.a21 * u + H.a22 * v + H.a23) / denom);
        if (ix >= 0 && ix < w && iy >= 0 && iy < h) {
          grid[rowOff + c] = bin[iy * w + ix];
        }
      } else {
        // 5-point cross majority inside the inner 44% of each module to crush salt-and-pepper noise
        let darkVotes = 0;
        const pts: readonly [number, number][] = [
          [u, v],
          [u - eps, v],
          [u + eps, v],
          [u, v - eps],
          [u, v + eps],
        ];
        for (let k = 0; k < 5; k += 1) {
          const pu = pts[k][0];
          const pv = pts[k][1];
          const d = H.a31 * pu + H.a32 * pv + H.a33;
          const ix = Math.floor((H.a11 * pu + H.a12 * pv + H.a13) / d);
          const iy = Math.floor((H.a21 * pu + H.a22 * pv + H.a23) / d);
          if (ix >= 0 && ix < w && iy >= 0 && iy < h && bin[iy * w + ix] === 1) {
            darkVotes += 1;
          }
        }
        grid[rowOff + c] = darkVotes >= 3 ? 1 : 0;
      }
    }
  }
  return grid;
}

function decodeFromBinaryImage(bin: Uint8Array, w: number, h: number): DecodedQrResult | null {
  const coarseStep = Math.max(1, Math.floor(Math.min(w, h) / 180));
  let candidates = findFinderPatterns(bin, w, h, coarseStep);
  if (candidates.length < 3 && coarseStep > 1) {
    candidates = findFinderPatterns(bin, w, h, 1);
  }
  if (candidates.length < 3) return null;

  const triples = selectTopFinderTriples(candidates);
  for (let t = 0; t < triples.length; t += 1) {
    const { topLeft, topRight, bottomLeft } = triples[t];
    const modSize = (topLeft.moduleSize + topRight.moduleSize + bottomLeft.moduleSize) / 3;
    const modTop = (topLeft.moduleSize + topRight.moduleSize) * 0.5;
    const modLeft = (topLeft.moduleSize + bottomLeft.moduleSize) * 0.5;
    const distTop = Math.hypot(topRight.x - topLeft.x, topRight.y - topLeft.y);
    const distLeft = Math.hypot(bottomLeft.x - topLeft.x, bottomLeft.y - topLeft.y);

    const rawDim = Math.round((distTop / modTop + distLeft / modLeft) * 0.5) + 7;
    const rem = rawDim & 3;
    let baseDim = rawDim;
    if (rem === 0) baseDim += 1;
    else if (rem === 2) baseDim -= 1;
    else if (rem === 3) baseDim += 2;

    const maxDim = 4 * MAX_SUPPORTED_VERSION + 17;
    const dimCandidates: number[] = [];
    for (const delta of [0, -4, 4]) {
      const d = baseDim + delta;
      if (d >= 21 && d <= maxDim && !dimCandidates.includes(d)) {
        dimCandidates.push(d);
      }
    }

    for (let di = 0; di < dimCandidates.length; di += 1) {
      const dim = dimCandidates[di];
      const version = (dim - 17) >> 2;
      const srcTL: Point2D = { x: 3.5, y: 3.5 };
      const srcTR: Point2D = { x: dim - 3.5, y: 3.5 };
      const srcBL: Point2D = { x: 3.5, y: dim - 3.5 };

      let alignPoint: Point2D | null = null;
      if (version >= 2) {
        const scale = (dim - 10) / (dim - 7);
        const estX = topLeft.x + (topRight.x - topLeft.x) * scale + (bottomLeft.x - topLeft.x) * scale;
        const estY = topLeft.y + (topRight.y - topLeft.y) * scale + (bottomLeft.y - topLeft.y) * scale;
        const alignRadius = Math.max(modSize * 7.5, Math.min(distTop, distLeft) * 0.18);
        alignPoint = findAlignmentPattern(bin, w, h, estX, estY, modSize, alignRadius);
      }

      if (alignPoint) {
        const srcBR: Point2D = { x: dim - 6.5, y: dim - 6.5 };
        const H = buildQuadToQuadHomography(
          srcTL,
          srcTR,
          srcBR,
          srcBL,
          topLeft,
          topRight,
          alignPoint,
          bottomLeft,
        );
        const grid = sampleQrGrid(bin, w, h, dim, H, modSize);
        const decoded = decodeQrFromBitMatrix(grid, dim);
        if (decoded) return decoded;
      }

      // Affine 4th-corner projection (handles V1 and obscured bottom-right alignment patterns)
      const affineBR: Point2D = {
        x: topRight.x + bottomLeft.x - topLeft.x,
        y: topRight.y + bottomLeft.y - topLeft.y,
      };
      const srcAffineBR: Point2D = { x: dim - 3.5, y: dim - 3.5 };
      const H = buildQuadToQuadHomography(
        srcTL,
        srcTR,
        srcAffineBR,
        srcBL,
        topLeft,
        topRight,
        affineBR,
        bottomLeft,
      );
      const grid = sampleQrGrid(bin, w, h, dim, H, modSize);
      const decoded = decodeQrFromBitMatrix(grid, dim);
      if (decoded) return decoded;
    }
  }

  return null;
}

/* ==========================================================================
   7. Public RGBA Entrypoint
   ========================================================================== */

/**
 * Decode a QR Code directly from an RGBA pixel buffer (`Uint8ClampedArray | Uint8Array`).
 * Supports Versions 1–25, EC levels L/M/Q/H, Masks 0–7, Numeric/Alphanumeric/Byte modes,
 * perspective tilt, uneven lighting, and Reed-Solomon error correction.
 */
export function decodeQrFromRgba(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): DecodedQrResult | null {
  if (!rgba || width < 21 || height < 21 || rgba.length < width * height * 4) {
    return null;
  }

  const luma = rgbaToLuma(rgba, width, height);

  // Pass 1: Adaptive local 8x8 block thresholding (handles real camera uneven lighting & shadows)
  const adaptiveBin = binarizeAdaptive(luma, width, height);
  const adaptiveRes = decodeFromBinaryImage(adaptiveBin, width, height);
  if (adaptiveRes) return adaptiveRes;

  // Pass 2: Global Otsu thresholding (handles low-res digital screenshots & crisp tight quiet zones)
  const otsuBin = binarizeGlobalOtsu(luma, width, height);
  const otsuRes = decodeFromBinaryImage(otsuBin, width, height);
  if (otsuRes) return otsuRes;

  // Pass 3: 3x3 binary majority despeckle (crushes salt-and-pepper sensor/pixel noise)
  if (width >= 60 && height >= 60) {
    const cleanAdaptive = despeckleBinary3x3(adaptiveBin, width, height);
    const cleanAdaptiveRes = decodeFromBinaryImage(cleanAdaptive, width, height);
    if (cleanAdaptiveRes) return cleanAdaptiveRes;

    const cleanOtsu = despeckleBinary3x3(otsuBin, width, height);
    const cleanOtsuRes = decodeFromBinaryImage(cleanOtsu, width, height);
    if (cleanOtsuRes) return cleanOtsuRes;
  }

  // Pass 4: Inverted polarity fallback (handles light-on-dark QR renders)
  for (let i = 0; i < otsuBin.length; i += 1) otsuBin[i] ^= 1;
  return decodeFromBinaryImage(otsuBin, width, height);
}
