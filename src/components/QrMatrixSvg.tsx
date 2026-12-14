import { type Component, createMemo } from 'solid-js';

/**
 * Pure TypeScript ISO/IEC 18004 Byte-Mode QR Code Generator (ECC Level L, Versions 1..14).
 * Zero external dependencies, Node-25 strip-only compatible, renders crisp square SVG `<path>`.
 */

interface QrVersionSpec {
  size: number;
  dataCodewords: number;
  ecPerBlock: number;
  g1Blocks: number;
  g1Data: number;
  g2Blocks: number;
  g2Data: number;
  align: number[];
}

const QR_VERSIONS_L: Record<number, QrVersionSpec> = {
  1: { size: 21, dataCodewords: 19, ecPerBlock: 7, g1Blocks: 1, g1Data: 19, g2Blocks: 0, g2Data: 0, align: [] },
  2: { size: 25, dataCodewords: 34, ecPerBlock: 10, g1Blocks: 1, g1Data: 34, g2Blocks: 0, g2Data: 0, align: [6, 18] },
  3: { size: 29, dataCodewords: 55, ecPerBlock: 15, g1Blocks: 1, g1Data: 55, g2Blocks: 0, g2Data: 0, align: [6, 22] },
  4: { size: 33, dataCodewords: 80, ecPerBlock: 20, g1Blocks: 1, g1Data: 80, g2Blocks: 0, g2Data: 0, align: [6, 26] },
  5: { size: 37, dataCodewords: 108, ecPerBlock: 26, g1Blocks: 1, g1Data: 108, g2Blocks: 0, g2Data: 0, align: [6, 30] },
  6: { size: 41, dataCodewords: 136, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 0, g2Data: 0, align: [6, 34] },
  7: { size: 45, dataCodewords: 156, ecPerBlock: 20, g1Blocks: 2, g1Data: 78, g2Blocks: 0, g2Data: 0, align: [6, 22, 38] },
  8: { size: 49, dataCodewords: 194, ecPerBlock: 24, g1Blocks: 2, g1Data: 97, g2Blocks: 0, g2Data: 0, align: [6, 24, 42] },
  9: { size: 53, dataCodewords: 232, ecPerBlock: 30, g1Blocks: 2, g1Data: 116, g2Blocks: 0, g2Data: 0, align: [6, 26, 46] },
  10: { size: 57, dataCodewords: 274, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 2, g2Data: 69, align: [6, 28, 50] },
  11: { size: 61, dataCodewords: 324, ecPerBlock: 20, g1Blocks: 4, g1Data: 81, g2Blocks: 0, g2Data: 0, align: [6, 30, 54] },
  12: { size: 65, dataCodewords: 370, ecPerBlock: 24, g1Blocks: 2, g1Data: 92, g2Blocks: 2, g2Data: 93, align: [6, 32, 58] },
  13: { size: 69, dataCodewords: 428, ecPerBlock: 26, g1Blocks: 4, g1Data: 107, g2Blocks: 0, g2Data: 0, align: [6, 34, 62] },
  14: { size: 73, dataCodewords: 461, ecPerBlock: 30, g1Blocks: 3, g1Data: 115, g2Blocks: 1, g2Data: 116, align: [6, 26, 46, 66] },
};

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

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncodeBlock(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(data.length + ecLen);
  res.set(data);
  for (let i = 0; i < data.length; i += 1) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j += 1) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

function bchFormatBits(maskPattern: number): number {
  // ECC Level L = 01
  const data = (0b01 << 3) | (maskPattern & 0x7);
  let rem = data << 10;
  const gen = 0x537;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >> i) & 1) {
      rem ^= gen << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersionBits(version: number): number {
  let rem = version << 12;
  const gen = 0x1f25;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >> i) & 1) {
      rem ^= gen << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function buildQrMatrix(text: string): { size: number; modules: Uint8Array } | null {
  const bytes = new TextEncoder().encode(text);
  let version = 0;
  for (let v = 1; v <= 14; v += 1) {
    const spec = QR_VERSIONS_L[v];
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    const neededBytes = Math.ceil((headerBits + bytes.length * 8) / 8);
    if (neededBytes <= spec.dataCodewords) {
      version = v;
      break;
    }
  }
  if (version === 0) return null;

  const spec = QR_VERSIONS_L[version];
  const bitBuf: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bitBuf.push((val >> i) & 1);
    }
  };

  // Byte mode (0100) + length + payload
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i], 8);
  }
  const maxDataBits = spec.dataCodewords * 8;
  const termLen = Math.min(4, maxDataBits - bitBuf.length);
  pushBits(0, termLen);
  while (bitBuf.length % 8 !== 0) bitBuf.push(0);

  const dataCw = new Uint8Array(spec.dataCodewords);
  for (let i = 0; i < bitBuf.length / 8; i += 1) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bitBuf[i * 8 + j];
    dataCw[i] = b;
  }
  const padBytes = [0xec, 0x11];
  for (let i = bitBuf.length / 8, p = 0; i < spec.dataCodewords; i += 1, p += 1) {
    dataCw[i] = padBytes[p & 1];
  }

  // Split blocks & compute Reed-Solomon ECC
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < spec.g1Blocks; i += 1) {
    const blk = dataCw.slice(offset, offset + spec.g1Data);
    offset += spec.g1Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsEncodeBlock(blk, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.g2Blocks; i += 1) {
    const blk = dataCw.slice(offset, offset + spec.g2Data);
    offset += spec.g2Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsEncodeBlock(blk, spec.ecPerBlock));
  }

  const interleaved: number[] = [];
  const maxBlockLen = Math.max(spec.g1Data, spec.g2Data);
  for (let i = 0; i < maxBlockLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) interleaved.push(blk[i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const blk of ecBlocks) {
      interleaved.push(blk[i]);
    }
  }

  const size = spec.size;
  const reserved = new Uint8Array(size * size);
  const grid = new Uint8Array(size * size);
  const setMod = (r: number, c: number, dark: boolean, isFunc: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    grid[r * size + c] = dark ? 1 : 0;
    if (isFunc) reserved[r * size + c] = 1;
  };

  const drawFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setMod(r, c, dark, true);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  const alignCenters = spec.align;
  for (const ar of alignCenters) {
    for (const ac of alignCenters) {
      if (
        (ar <= 8 && ac <= 8) ||
        (ar <= 8 && ac >= size - 9) ||
        (ar >= size - 9 && ac <= 8)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dark =
            Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
          setMod(ar + dr, ac + dc, dark, true);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    const dark = (i & 1) === 0;
    setMod(6, i, dark, true);
    setMod(i, 6, dark, true);
  }

  // Dark module & reserve format info areas
  setMod(size - 8, 8, true, true);
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      reserved[8 * size + i] = 1;
      reserved[i * size + 8] = 1;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8 * size + (size - 1 - i)] = 1;
    reserved[(size - 1 - i) * size + 8] = 1;
  }

  // Version info (versions >= 7)
  if (version >= 7) {
    const vBits = bchVersionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((vBits >> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setMod(a, b, dark, true);
      setMod(b, a, dark, true);
    }
  }

  // Place data bits in zig-zag columns
  const allBits: number[] = [];
  for (const byte of interleaved) {
    for (let b = 7; b >= 0; b -= 1) {
      allBits.push((byte >> b) & 1);
    }
  }
  let bitIdx = 0;
  let dirUp = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size; step += 1) {
      const r = dirUp ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = col - dc;
        if (!reserved[r * size + c]) {
          const bit = bitIdx < allBits.length ? allBits[bitIdx] : 0;
          bitIdx += 1;
          grid[r * size + c] = bit;
        }
      }
    }
    dirUp = !dirUp;
  }

  // Evaluate masks 0..7 & pick lowest penalty
  const applyMaskAndScore = (maskId: number): { mat: Uint8Array; score: number } => {
    const mat = grid.slice();
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (reserved[r * size + c]) continue;
        let flip = false;
        switch (maskId) {
          case 0:
            flip = ((r + c) & 1) === 0;
            break;
          case 1:
            flip = (r & 1) === 0;
            break;
          case 2:
            flip = c % 3 === 0;
            break;
          case 3:
            flip = (r + c) % 3 === 0;
            break;
          case 4:
            flip = (((r >> 1) + Math.floor(c / 3)) & 1) === 0;
            break;
          case 5:
            flip = ((r * c) % 2) + ((r * c) % 3) === 0;
            break;
          case 6:
            flip = ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0;
            break;
          default:
            flip = ((((r + c) % 2) + ((r * c) % 3)) & 1) === 0;
            break;
        }
        if (flip) mat[r * size + c] ^= 1;
      }
    }

    const fmt = bchFormatBits(maskId);
    // ISO/IEC 18004 Copy 1 (around top-left finder):
    // Vertical col 8: rows 0..5 -> bits 0..5, row 7 -> bit 6, row 8 -> bit 7
    for (let i = 0; i <= 5; i += 1) {
      mat[i * size + 8] = ((fmt >> i) & 1) === 1 ? 1 : 0;
    }
    mat[7 * size + 8] = ((fmt >> 6) & 1) === 1 ? 1 : 0;
    mat[8 * size + 8] = ((fmt >> 7) & 1) === 1 ? 1 : 0;
    // Horizontal row 8: col 7 -> bit 8, cols 5..0 -> bits 9..14 (MSB at (8, 0))
    mat[8 * size + 7] = ((fmt >> 8) & 1) === 1 ? 1 : 0;
    for (let i = 9; i < 15; i += 1) {
      mat[8 * size + (14 - i)] = ((fmt >> i) & 1) === 1 ? 1 : 0;
    }
    // ISO/IEC 18004 Copy 2 (top-right horizontal + bottom-left vertical):
    // Horizontal row 8: cols size-1 down to size-8 -> bits 0..7
    for (let i = 0; i < 8; i += 1) {
      mat[8 * size + (size - 1 - i)] = ((fmt >> i) & 1) === 1 ? 1 : 0;
    }
    // Vertical col 8: rows size-7 up to size-1 -> bits 8..14 (MSB at (size-1, 8))
    for (let i = 8; i < 15; i += 1) {
      mat[(size - 15 + i) * size + 8] = ((fmt >> i) & 1) === 1 ? 1 : 0;
    }

    let score = 0;
    for (let r = 0; r < size; r += 1) {
      let runColor = -1;
      let runLen = 0;
      for (let c = 0; c < size; c += 1) {
        const v = mat[r * size + c];
        if (v === runColor) {
          runLen += 1;
        } else {
          if (runLen >= 5) score += 3 + (runLen - 5);
          runColor = v;
          runLen = 1;
        }
      }
      if (runLen >= 5) score += 3 + (runLen - 5);
    }
    for (let c = 0; c < size; c += 1) {
      let runColor = -1;
      let runLen = 0;
      for (let r = 0; r < size; r += 1) {
        const v = mat[r * size + c];
        if (v === runColor) {
          runLen += 1;
        } else {
          if (runLen >= 5) score += 3 + (runLen - 5);
          runColor = v;
          runLen = 1;
        }
      }
      if (runLen >= 5) score += 3 + (runLen - 5);
    }
    for (let r = 0; r < size - 1; r += 1) {
      for (let c = 0; c < size - 1; c += 1) {
        const v = mat[r * size + c];
        if (
          v === mat[r * size + c + 1] &&
          v === mat[(r + 1) * size + c] &&
          v === mat[(r + 1) * size + c + 1]
        ) {
          score += 3;
        }
      }
    }
    return { mat, score };
  };

  let best = applyMaskAndScore(0);
  for (let m = 1; m < 8; m += 1) {
    const cand = applyMaskAndScore(m);
    if (cand.score < best.score) best = cand;
  }
  return { size, modules: best.mat };
}

export function encodeQrTextToMatrix(
  text: string,
): { size: number; modules: Uint8Array } | null {
  const val = (text ?? '').trim();
  if (!val) return null;
  return buildQrMatrix(val);
}

export const QrMatrixSvg: Component<{
  value: string;
  sizePx?: number;
  label?: string;
}> = (props) => {
  const qr = createMemo(() => {
    const val = (props.value ?? '').trim();
    if (!val) return null;
    return buildQrMatrix(val);
  });

  const svgPath = createMemo(() => {
    const q = qr();
    if (!q) return '';
    const quiet = 4;
    const parts: string[] = [];
    for (let r = 0; r < q.size; r += 1) {
      for (let c = 0; c < q.size; c += 1) {
        if (q.modules[r * q.size + c]) {
          parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
        }
      }
    }
    return parts.join('');
  });

  const viewBoxDim = () => (qr()?.size ?? 21) + 8;
  const px = () => props.sizePx ?? 168;

  return (
    <div
      class="win98-inset"
      style={{
        display: 'inline-flex',
        'align-items': 'center',
        'justify-content': 'center',
        padding: '4px',
        'background-color': '#ffffff',
        border: '1px solid var(--nt98-ui-bevel-hi)',
      }}
      data-testid="nt98-pairing-qr-svg"
    >
      {qr() ? (
        <svg
          width={px()}
          height={px()}
          viewBox={`0 0 ${viewBoxDim()} ${viewBoxDim()}`}
          shape-rendering="crispEdges"
          role="img"
          aria-label={props.label || 'AGORA98 Device Pairing QR Code'}
          style={{ display: 'block', 'background-color': '#ffffff' }}
        >
          <rect width={viewBoxDim()} height={viewBoxDim()} fill="#ffffff" />
          <path d={svgPath()} fill="#000000" />
        </svg>
      ) : (
        <div
          style={{
            width: `${px()}px`,
            height: `${px()}px`,
            display: 'grid',
            'place-items': 'center',
            'font-size': '11px',
            color: '#111111',
            padding: '8px',
            'text-align': 'center',
          }}
        >
          Payload too long for QR — use Copy Pairing Code below.
        </div>
      )}
    </div>
  );
};
