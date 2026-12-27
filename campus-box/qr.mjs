/**
 * Zero-dependency QR Code generator (Byte mode, ECC Level L, Versions 1–8).
 * Supports terminal UTF-8 half-block rendering and crisp SVG output.
 */

const VERSION_SPECS = [
  null,
  { version: 1, size: 21, dataBytes: 19, blocks: 1, ecPerBlock: 7, align: [] },
  { version: 2, size: 25, dataBytes: 34, blocks: 1, ecPerBlock: 10, align: [6, 18] },
  { version: 3, size: 29, dataBytes: 55, blocks: 1, ecPerBlock: 15, align: [6, 22] },
  { version: 4, size: 33, dataBytes: 80, blocks: 1, ecPerBlock: 20, align: [6, 26] },
  { version: 5, size: 37, dataBytes: 108, blocks: 1, ecPerBlock: 26, align: [6, 30] },
  { version: 6, size: 41, dataBytes: 136, blocks: 2, ecPerBlock: 18, align: [6, 34] },
  { version: 7, size: 45, dataBytes: 156, blocks: 2, ecPerBlock: 20, align: [6, 22, 38] },
  { version: 8, size: 49, dataBytes: 194, blocks: 2, ecPerBlock: 24, align: [6, 24, 42] },
];

// Format info (ECC Level L = 01, masks 0..7) precomputed with BCH(15,5) + 0x5412 XOR mask.
const FORMAT_INFO_L = [
  0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976,
];

// Version info BCH(18,6) for versions 7 and 8.
const VERSION_INFO = {
  7: 0x07c94,
  8: 0x085bc,
};

// GF(256) exp/log tables for primitive polynomial 0x11d.
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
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
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(data.length + ecLen);
  res.set(data, 0);
  for (let i = 0; i < data.length; i += 1) {
    const coef = res[i];
    if (coef === 0) continue;
    for (let j = 0; j < gen.length; j += 1) {
      res[i + j] ^= gfMul(gen[j], coef);
    }
  }
  return res.slice(data.length);
}

function encodeDataBytes(bytes, spec) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >> i) & 1);
    }
  };

  // Byte mode indicator (0100) + 8-bit character count (versions 1..9).
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) {
    pushBits(b, 8);
  }

  const maxBits = spec.dataBytes * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) {
      byte = (byte << 1) | bits[i + j];
    }
    codewords.push(byte);
  }

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (codewords.length < spec.dataBytes) {
    codewords.push(padBytes[padIdx % 2]);
    padIdx += 1;
  }

  return Uint8Array.from(codewords);
}

function interleaveBlocks(dataBytes, spec) {
  const blockSize = spec.dataBytes / spec.blocks;
  const dataBlocks = [];
  const ecBlocks = [];

  for (let b = 0; b < spec.blocks; b += 1) {
    const slice = dataBytes.slice(b * blockSize, (b + 1) * blockSize);
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEc(slice, spec.ecPerBlock));
  }

  const out = [];
  for (let i = 0; i < blockSize; i += 1) {
    for (let b = 0; b < spec.blocks; b += 1) {
      out.push(dataBlocks[b][i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (let b = 0; b < spec.blocks; b += 1) {
      out.push(ecBlocks[b][i]);
    }
  }
  return Uint8Array.from(out);
}

function createMatrix(size) {
  return Array.from({ length: size }, () => Array(size).fill(null));
}

function placeFinder(grid, reserved, row, col) {
  const size = grid.length;
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = row + dr;
      const c = col + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      reserved[r][c] = true;
      if (dr === -1 || dr === 7 || dc === -1 || dc === 7) {
        grid[r][c] = 0;
      } else if (
        dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
        (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
      ) {
        grid[r][c] = 1;
      } else {
        grid[r][c] = 0;
      }
    }
  }
}

function placeAlignment(grid, reserved, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const r = centerR + dr;
      const c = centerC + dc;
      reserved[r][c] = true;
      grid[r][c] = (Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0)) ? 1 : 0;
    }
  }
}

function setupFunctionPatterns(spec) {
  const size = spec.size;
  const grid = createMatrix(size);
  const reserved = Array.from({ length: size }, () => Array(size).fill(false));

  placeFinder(grid, reserved, 0, 0);
  placeFinder(grid, reserved, 0, size - 7);
  placeFinder(grid, reserved, size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    const bit = i % 2 === 0 ? 1 : 0;
    grid[6][i] = bit;
    reserved[6][i] = true;
    grid[i][6] = bit;
    reserved[i][6] = true;
  }

  // Dark module
  grid[size - 8][8] = 1;
  reserved[size - 8][8] = true;

  // Alignment patterns
  for (const r of spec.align) {
    for (const c of spec.align) {
      if (reserved[r][c]) continue;
      placeAlignment(grid, reserved, r, c);
    }
  }

  // Reserve format info cells
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      reserved[8][i] = true;
      reserved[i][8] = true;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8][size - 1 - i] = true;
    if (i < 7) {
      reserved[size - 1 - i][8] = true;
    }
  }

  // Version info cells for v7+
  if (VERSION_INFO[spec.version]) {
    const info = VERSION_INFO[spec.version];
    for (let i = 0; i < 18; i += 1) {
      const bit = (info >> i) & 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      grid[a][b] = bit;
      reserved[a][b] = true;
      grid[b][a] = bit;
      reserved[b][a] = true;
    }
  }

  return { grid, reserved };
}

function placeDataBits(grid, reserved, codewords) {
  const size = grid.length;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (reserved[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          const byte = codewords[bitIdx >> 3];
          bit = (byte >> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        grid[r][c] = bit;
      }
    }
    upward = !upward;
  }
}

function maskCondition(maskId, r, c) {
  switch (maskId) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function applyMaskAndFormat(baseGrid, reserved, maskId) {
  const size = baseGrid.length;
  const grid = baseGrid.map((row, r) =>
    row.map((val, c) => (reserved[r][c] ? val : (maskCondition(maskId, r, c) ? val ^ 1 : val)))
  );

  const fmt = FORMAT_INFO_L[maskId];
  for (let i = 0; i <= 5; i += 1) {
    grid[8][i] = (fmt >> (14 - i)) & 1;
  }
  grid[8][7] = (fmt >> 8) & 1;
  grid[8][8] = (fmt >> 7) & 1;
  grid[7][8] = (fmt >> 6) & 1;
  for (let i = 0; i < 6; i += 1) {
    grid[5 - i][8] = (fmt >> (5 - i)) & 1;
  }

  for (let i = 0; i < 7; i += 1) {
    grid[size - 1 - i][8] = (fmt >> (14 - i)) & 1;
  }
  for (let i = 0; i < 8; i += 1) {
    grid[8][size - 8 + i] = (fmt >> (7 - i)) & 1;
  }

  return grid;
}

function penaltyScore(grid) {
  const n = grid.length;
  let score = 0;

  // Rule 1: adjacent modules in row/col
  for (let r = 0; r < n; r += 1) {
    let runColor = grid[r][0];
    let runLen = 1;
    for (let c = 1; c < n; c += 1) {
      if (grid[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = grid[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  for (let c = 0; c < n; c += 1) {
    let runColor = grid[0][c];
    let runLen = 1;
    for (let r = 1; r < n; r += 1) {
      if (grid[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = grid[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < n - 1; r += 1) {
    for (let c = 0; c < n - 1; c += 1) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
        score += 3;
      }
    }
  }

  return score;
}

/**
 * Generate a 2D QR code matrix (1 = dark, 0 = light) for a UTF-8 string.
 */
export function generateQrMatrix(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  const spec = VERSION_SPECS.slice(1).find((s) => bytes.length <= s.dataBytes - 2);
  if (!spec) {
    throw new Error(`QR payload too long (${bytes.length} bytes, max 192 bytes)`);
  }

  const dataBytes = encodeDataBytes(bytes, spec);
  const codewords = interleaveBlocks(dataBytes, spec);
  const { grid, reserved } = setupFunctionPatterns(spec);
  placeDataBits(grid, reserved, codewords);

  let bestGrid = null;
  let bestScore = Infinity;
  for (let maskId = 0; maskId < 8; maskId += 1) {
    const candidate = applyMaskAndFormat(grid, reserved, maskId);
    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestGrid = candidate;
    }
  }

  return bestGrid;
}

/**
 * Render a QR matrix into compact UTF-8 half-block lines for terminal display.
 */
export function renderQrTerminal(matrix, { quietZone = 2 } = {}) {
  const n = matrix.length;
  const total = n + quietZone * 2;
  const get = (r, c) => {
    const mr = r - quietZone;
    const mc = c - quietZone;
    if (mr < 0 || mr >= n || mc < 0 || mc >= n) return 0;
    return matrix[mr][mc] ? 1 : 0;
  };

  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = '';
    for (let c = 0; c < total; c += 1) {
      const top = get(r, c);
      const bottom = r + 1 < total ? get(r + 1, c) : 0;
      if (top && bottom) line += '█';
      else if (top && !bottom) line += '▀';
      else if (!top && bottom) line += '▄';
      else line += ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}

/**
 * Render a QR matrix as a standalone, crisp SVG element.
 */
export function renderQrSvg(matrix, { quietZone = 2, moduleSize = 6 } = {}) {
  const n = matrix.length;
  const dim = (n + quietZone * 2) * moduleSize;
  const rects = [];
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (matrix[r][c]) {
        const x = (c + quietZone) * moduleSize;
        const y = (r + quietZone) * moduleSize;
        rects.push(`<rect x="${x}" y="${y}" width="${moduleSize}" height="${moduleSize}"/>`);
      }
    }
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges" role="img" aria-label="Campus Join QR Code">`,
    `<rect width="${dim}" height="${dim}" fill="#ffffff"/>`,
    `<g fill="#0f172a">${rects.join('')}</g>`,
    `</svg>`,
  ].join('');
}
