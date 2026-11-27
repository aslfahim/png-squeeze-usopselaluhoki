// png-squeeze: scanline-block adaptive PNG compressor.
//
// Entry for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026"
// bounty (png-squeeze-01-run-20261127), account @usopselaluhoki.
//
// Mechanism (scanline-block adaptive):
//   The image is cut into horizontal blocks of 16 scanlines. Instead of choosing a
//   PNG filter per row, one filter is chosen per whole block: a few representative
//   rows of the block (offsets 0, 5, 10, 15) are trial-filtered with each of the
//   five filters and scored by the sum of |signed byte|; the filter with the lowest
//   sampled cost wins the entire block. Flat UI bands, text rows and gradient bands
//   therefore each get the filter that suits them, while the search stays cheap
//   (only 4 sampled rows per block are ever trial-filtered) and the work is fixed,
//   so the output is deterministic and the 60 s wall is met by construction.
//   On top of the block filter the entry reduces colour type: a palette (type 3,
//   transparent entries first, then by luminance) when the image holds at most
//   256 colours, grey (type 0, with a tRNS key when the only transparency is one
//   fully-transparent value) when R=G=B, RGB (type 2) when opaque, grey+alpha
//   (type 4) and RGBA (type 6) otherwise. Each candidate is weighed by real zlib
//   streams (level 9, default and filtered strategies) and the smallest whole
//   file wins.
//
// Only Node built-ins are used (node:fs, node:path, node:zlib). No clock, no
// randomness, no network, no files outside /input, /output and /bot are read.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants as zlibConstants, deflateSync, inflateSync } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;
const BLOCK_ROWS = 16;
// Representative rows sampled inside each block to pick its filter.
const SAMPLE_OFFSETS = [0, 5, 10, 15];

// ---------------------------------------------------------------------------
// CRC-32 (ISO 3309, the one PNG uses) and PNG chunk assembly.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function asciiBytes(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** One PNG chunk: length, type, data, CRC. */
function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(asciiBytes(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

/** A whole PNG file from [type, data] chunk pairs. */
function pngOf(chunks) {
  let size = PNG_SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  for (const [type, data] of chunks) {
    out.set(chunkBytes(type, data), at);
    at += 12 + data.length;
  }
  return out;
}

/** IHDR data: 1280x720, bit depth 8, the colour type, compression 0, filter 0, no interlace. */
function ihdrOf(colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, WIDTH);
  v.setUint32(4, HEIGHT);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// Minimal PNG decoder for the input screenshots (colour type 6, 8-bit,
// non-interlaced, stored or deflated IDAT). Returns RGBA bytes, 4 per pixel.
// ---------------------------------------------------------------------------

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('input is not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  const idatParts = [];
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('input bit depth / interlace unsupported');
      colourType = data[9];
      if (colourType !== 6) throw new Error(`input colour type ${colourType} unsupported`);
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (width !== WIDTH || height !== HEIGHT) throw new Error(`input is ${width}x${height}, expected ${WIDTH}x${HEIGHT}`);
  const zlib = idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts);
  const raw = inflateSync(zlib);
  const stride = WIDTH * 4;
  const expected = HEIGHT * (stride + 1);
  if (raw.length !== expected) throw new Error(`input IDAT inflates to ${raw.length} bytes, expected ${expected}`);
  const rgba = new Uint8Array(HEIGHT * stride);
  for (let y = 0; y < HEIGHT; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    if (ft === 0) {
      rgba.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[o - stride + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        rgba[o + i] = raw[src + i] + (((i >= 4 ? rgba[o + i - 4] : 0) + (y > 0 ? rgba[o - stride + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0;
        const b = y > 0 ? rgba[o - stride + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[o - stride + i - 4] : 0;
        rgba[o + i] = raw[src + i] + paethPredictor(a, b, c);
      }
    } else {
      throw new Error(`input row ${y} has filter type ${ft}`);
    }
  }
  return rgba;
}

// ---------------------------------------------------------------------------
// Image analysis: opacity, greyness, distinct colours (up to 256).
// A colour key packs RGBA into one 32-bit word built from the bytes, so the
// result never depends on the machine's byte order.
// ---------------------------------------------------------------------------

function colourKey(r, g, b, a) {
  return (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = colourKey(r, g, b, a);
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([key, count]) => ({
      r: key & 0xff,
      g: (key >>> 8) & 0xff,
      b: (key >>> 16) & 0xff,
      a: (key >>> 24) & 0xff,
      key,
      count,
    }));
  }
  return { opaque, grey, colours };
}

/**
 * The one fully-transparent value (grey sample, or packed RGB) the image may
 * key by tRNS instead of carrying an alpha channel: every non-opaque pixel is
 * alpha 0 with that exact value, and no opaque pixel uses the value. Null
 * when there is no such value.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---------------------------------------------------------------------------
// Sample planes: the image's pixels re-expressed in a target colour type.
// ---------------------------------------------------------------------------

function samplesOf(rgba, colourType) {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const channels = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * channels);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += channels) {
    if (colourType === 0) {
      out[s] = rgba[d];
    } else if (colourType === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Palette form: entries ordered transparent-first (by alpha), then by
// luminance so neighbouring indices hold similar colours and the filtered
// index bytes stay small; ties break on the colour key for determinism.
// The tRNS chunk covers exactly the leading transparent entries.
// ---------------------------------------------------------------------------

function luminance(c) {
  return 299 * c.r + 587 * c.g + 114 * c.b;
}

function paletteForm(rgba, colours, order) {
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(colourKey(rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]));
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** The channel (non-palette) form for a colour type, with its tRNS if any. */
function channelForm(rgba, grey, opaque, colourType) {
  const key = opaque ? null : transparentKey(rgba, grey);
  let trns = null;
  if (key !== null) {
    if (colourType === 0) trns = Uint8Array.of(0, key);
    else if (colourType === 2) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = colourType === 0 ? 1 : colourType === 4 ? 2 : colourType === 2 ? 3 : 4;
  return { colourType, bpp, samples: samplesOf(rgba, colourType), plte: null, trns };
}

// ---------------------------------------------------------------------------
// PNG row filters. filterRowInto writes the filtered bytes of one row into
// `out` (stride bytes); `cur` and `prev` are raw sample rows, `bpp` the bytes
// per pixel of the colour type.
// ---------------------------------------------------------------------------

function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    if (prev === null) {
      out.set(cur);
    } else {
      for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    }
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredictor(a, b, c);
    }
  }
}

/** Sum of a filtered row's bytes read as signed values (-128..127), absolute. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/**
 * The block-adaptive filter plan: each 16-row block gets the single filter
 * whose trial-filtered sampled rows have the least signed sum (lowest filter
 * type wins a tie). Only the sampled rows are trial-filtered, so the search
 * costs a fraction of a per-row choice while still adapting to flat, text
 * and gradient bands.
 */
function blockFilter(samples, width, height, bpp, raw) {
  const stride = width * bpp;
  const trial = new Uint8Array(stride);
  for (let y0 = 0; y0 < height; y0 += BLOCK_ROWS) {
    const yEnd = Math.min(height, y0 + BLOCK_ROWS);
    let bestType = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      let cost = 0;
      for (const off of SAMPLE_OFFSETS) {
        const y = y0 + off;
        if (y >= yEnd) break;
        const cur = samples.subarray(y * stride, (y + 1) * stride);
        const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
        filterRowInto(t, cur, prev, bpp, trial);
        cost += signedSum(trial);
      }
      if (cost < bestCost) {
        bestCost = cost;
        bestType = t;
      }
    }
    for (let y = y0; y < yEnd; y++) {
      const at = y * (stride + 1);
      raw[at] = bestType;
      filterRowInto(
        bestType,
        samples.subarray(y * stride, (y + 1) * stride),
        y === 0 ? null : samples.subarray((y - 1) * stride, y * stride),
        bpp,
        raw.subarray(at + 1, at + 1 + stride),
      );
    }
  }
  return raw;
}

/** Every row filtered by one fixed filter type (the comparison plan). */
function fixedFilter(samples, width, height, bpp, type, raw) {
  const stride = width * bpp;
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    raw[at] = type;
    filterRowInto(
      type,
      samples.subarray(y * stride, (y + 1) * stride),
      y === 0 ? null : samples.subarray((y - 1) * stride, y * stride),
      bpp,
      raw.subarray(at + 1, at + 1 + stride),
    );
  }
  return raw;
}

// ---------------------------------------------------------------------------
// zlib trials: level 9 with the default and filtered strategies; the smaller
// stream wins. Fixed work only — no clock is ever read.
// ---------------------------------------------------------------------------

const ZLIB_STRATEGIES = [zlibConstants.Z_DEFAULT_STRATEGY, zlibConstants.Z_FILTERED_STRATEGY];

function bestZlib(raw) {
  let best = null;
  for (const strategy of ZLIB_STRATEGIES) {
    const z = deflateSync(raw, { level: 9, memLevel: 9, strategy });
    if (best === null || z.length < best.length) best = z;
  }
  return best;
}

/** A form's filtered data weighed as a whole file; returns the file bytes. */
function fileOfForm(form, raw) {
  const zlib = bestZlib(raw);
  const chunks = [['IHDR', ihdrOf(form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** Filter one form's samples under a plan and weigh the resulting file. */
function weighPlan(form, plan) {
  const size = HEIGHT * (WIDTH * form.bpp + 1);
  const raw = new Uint8Array(size);
  if (plan === 'block') blockFilter(form.samples, WIDTH, HEIGHT, form.bpp, raw);
  else fixedFilter(form.samples, WIDTH, HEIGHT, form.bpp, 4, raw);
  const file = fileOfForm(form, raw);
  if (DEBUG) console.error(`  candidate ct=${form.colourType} plan=${plan} bytes=${file.length}`);
  return file;
}

const DEBUG = process.env.MAKEFUN_DEBUG === '1';

// ---------------------------------------------------------------------------
// Whole-image compression: candidate forms, each under the block plan (and
// the fixed-Paeth plan for channel forms), smallest file wins.
// ---------------------------------------------------------------------------

function compressImage(rgba, id) {
  const { opaque, grey, colours } = analyse(rgba);
  let best = null;
  let bestLabel = '';
  const keep = (file, label) => {
    if (best === null || file.length < best.length) {
      best = file;
      bestLabel = label;
    }
  };
  if (colours !== null) {
    // Palette forms: luminance order and count order, both block-filtered.
    for (const order of ['luminance', 'count']) {
      keep(weighPlan(paletteForm(rgba, colours, order), 'block'), `palette-${order}`);
    }
    if (!grey) {
      if (DEBUG) console.error(`${id}: winner ${bestLabel} bytes=${best.length}`);
      return best;
    }
    // Grey and few colours: the grey channel form may still win (no PLTE).
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let colourType;
  if (grey) colourType = opaque || key !== null ? 0 : 4;
  else colourType = opaque || key !== null ? 2 : 6;
  const form = channelForm(rgba, grey, opaque, colourType);
  keep(weighPlan(form, 'block'), `ct${colourType}-block`);
  keep(weighPlan(form, 'paeth'), `ct${colourType}-paeth`);
  if (DEBUG) console.error(`${id}: winner ${bestLabel} bytes=${best.length}`);
  return best;
}

// ---------------------------------------------------------------------------
// Driver: every instance under the input dir, answer under the output dir.
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const rgba = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const file = compressImage(rgba, id);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), file);
}
