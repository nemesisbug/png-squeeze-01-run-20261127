// png-squeeze — adaptive lossless PNG re-encoder (Node 22, stdlib only).
//
// One program answers all 8 instances of a set in a single run. For each
// 1280x720 RGBA screenshot it:
//   1. decodes the stored input PNG exactly (every channel, including the
//      colour of fully transparent pixels),
//   2. picks the smallest exact colour form — palette (<=256 colours),
//      grey / grey+alpha (all pixels grey), RGB / RGBA, or a tRNS-keyed
//      form when every non-opaque pixel is one transparent value,
//   3. screens per-row PNG filters — every fixed filter, the
//      minimum-signed-sum and fewest-distinct-pairs heuristics, and a
//      brute-force per-row choice scored by real deflate cost —
//   4. writes the best candidates with the strongest deflate available:
//      zlib level 9 (default and filtered strategies) and a purpose-built
//      optimal-parsing deflate (lazy matching with hash chains, per-block
//      dynamic Huffman, fixed-Huffman fallback), keeping the smallest.
//
// Deterministic by construction: no clock, no randomness, no environment
// input — the same input bytes always produce the same output bytes.
// Work is budgeted by fixed candidate lists, never by elapsed time.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const W = 1280;
const H = 720;

// ---------------------------------------------------------------- PNG codec

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Unfilter one row: raw filtered bytes -> samples. Shared by decode. */
function unfilterRow(ft, src, srcOff, prev, bpp, out, outOff, stride) {
  if (ft === 0) {
    out.set(src.subarray(srcOff, srcOff + stride), outOff);
  } else if (ft === 1) {
    for (let i = 0; i < stride; i++) {
      out[outOff + i] = src[srcOff + i] + (i >= bpp ? out[outOff + i - bpp] : 0);
    }
  } else if (ft === 2) {
    for (let i = 0; i < stride; i++) {
      out[outOff + i] = src[srcOff + i] + (prev === null ? 0 : prev[i]);
    }
  } else if (ft === 3) {
    for (let i = 0; i < stride; i++) {
      out[outOff + i] =
        src[srcOff + i] +
        (((i >= bpp ? out[outOff + i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[outOff + i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[outOff + i] = src[srcOff + i] + paeth(a, b, c);
    }
  }
}

/** Decode any accepted PNG to RGBA (width, height, rgba). */
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    unfilterRow(ft, raw, y * (stride + 1) + 1, prev, bpp, samples, y * stride, stride);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = palette[e];
      rgba[d + 1] = palette[e + 1];
      rgba[d + 2] = palette[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const counts = new Map();
  let opaque = true;
  let grey = true;
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = r * 16777216 + g * 65536 + b * 256 + a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([key, count]) => ({
        r: (key / 16777216) | 0,
        g: ((key / 65536) | 0) & 255,
        b: ((key / 256) | 0) & 255,
        a: key & 255,
        word: key,
        count,
      }));
  return { opaque, grey, colours };
}

/** The one fully transparent value the image may key by tRNS, or null. */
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

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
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

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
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
    indices[i] = index.get(rgba[d] * 16777216 + rgba[d + 1] * 65536 + rgba[d + 2] * 256 + rgba[d + 3]);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filtering

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    if (prev === null) out.set(cur);
    else for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

/**
 * Filter `samples` by `choice`: a fixed type 0-4, 'minsum', 'pairs' or
 * 'brute' (per-row real deflate cost at level 4 with the previous 32 KiB
 * of filtered data as dictionary). Returns the filtered byte stream.
 */
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const trialData = trial.map((r) => r.subarray(1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    if (choice === 'brute') {
      const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trialData[t]);
        const cost = deflateSync(trial[t], {
          level: BRUTE_LEVEL,
          memLevel: 9,
          dictionary: before,
        }).length;
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
    } else {
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trialData[t]);
        let cost;
        if (choice === 'minsum') cost = signedSum(trialData[t]);
        else {
          // pairs: fewest distinct neighbouring byte pairs.
          let n = 0;
          stamp++;
          const row = trialData[t];
          for (let i = 1; i < row.length; i++) {
            const pair = (row[i - 1] << 8) | row[i];
            if (seen[pair] !== stamp) {
              seen[pair] = stamp;
              n++;
            }
          }
          cost = n;
        }
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- custom deflate
// Optimal-parsing-style deflate: lazy matching over hash chains, then
// per-block dynamic Huffman (fixed-Huffman fallback). Written from the
// DEFLATE format (RFC 1951) alone; no code is copied from any compressor.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_CODE_OF = new Int16Array(259);
const LEN_EXT_BITS = new Uint8Array(259);
const LEN_EXT_VAL = new Uint16Array(259);
for (let i = 0; i < 29; i++) {
  const base = LEN_BASE[i];
  const next = i === 28 ? 259 : LEN_BASE[i + 1];
  for (let l = base; l < next; l++) {
    LEN_CODE_OF[l] = i;
    LEN_EXT_BITS[l] = LEN_EXTRA[i];
    LEN_EXT_VAL[l] = l - base;
  }
}
const DIST_CODE_OF = new Int16Array(32769);
const DIST_EXT_BITS = new Uint8Array(32769);
const DIST_EXT_VAL = new Uint16Array(32769);
for (let i = 0; i < 30; i++) {
  const base = DIST_BASE[i];
  const next = i === 29 ? 32769 : DIST_BASE[i + 1];
  for (let d = base; d < next; d++) {
    DIST_CODE_OF[d] = i;
    DIST_EXT_BITS[d] = DIST_EXTRA[i];
    DIST_EXT_VAL[d] = d - base;
  }
}
const FIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LITLEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DISTLEN = new Uint8Array(30).fill(5);

class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(cap + 1024);
    this.pos = 0;
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  write(code, len) {
    this.bitbuf |= code << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  writeRev(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >>> i) & 1);
    this.write(rev, len);
  }
  finish() {
    if (this.bitcnt > 0) {
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}

/** Optimal Huffman code lengths for `freq`, each at most `maxBits`. */
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const leaves = [];
  const weight = new Float64Array(2 * n);
  for (let i = 0; i < n; i++) if (freq[i] > 0) leaves.push(i);
  if (leaves.length === 0) return new Uint8Array(n);
  if (leaves.length === 1) {
    const out = new Uint8Array(n);
    out[leaves[0]] = 1;
    for (let i = 0; i < n; i++) {
      if (i !== leaves[0]) {
        out[i] = 1;
        break;
      }
    }
    return out;
  }
  for (const i of leaves) weight[i] = freq[i];
  const left = new Int32Array(2 * n).fill(-1);
  const right = new Int32Array(2 * n).fill(-1);
  let next = n;
  const q = leaves.slice().sort((a, b) => weight[a] - weight[b] || a - b);
  while (q.length > 1) {
    const a = q.shift();
    const b = q.shift();
    const node = next++;
    weight[node] = weight[a] + weight[b];
    left[node] = a;
    right[node] = b;
    let idx = 0;
    while (idx < q.length && weight[q[idx]] < weight[node]) idx++;
    q.splice(idx, 0, node);
  }
  const root = q[0];
  const lengths = new Uint8Array(n);
  const stack = [[root, 0]];
  while (stack.length) {
    const [node, d] = stack.pop();
    if (node < n) lengths[node] = d;
    else {
      stack.push([left[node], d + 1]);
      stack.push([right[node], d + 1]);
    }
  }
  // Limit lengths to maxBits: clamp, then redistribute until the Kraft sum
  // is exactly 1 (a complete code). Each redistribution step removes
  // exactly one unit of Kraft excess (in units of 2^-maxBits).
  const blCount = new Int32Array(maxBits + 2);
  for (let i = 0; i < n; i++) {
    if (lengths[i] === 0) continue;
    if (lengths[i] > maxBits) lengths[i] = maxBits;
    blCount[lengths[i]]++;
  }
  let excess = -(1 << maxBits);
  for (let b = 1; b <= maxBits; b++) excess += blCount[b] * (1 << (maxBits - b));
  const limited = excess > 0;
  while (excess > 0) {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0) break;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    excess--;
  }
  if (limited) {
    const order = [];
    for (let i = 0; i < n; i++) if (freq[i] > 0) order.push(i);
    order.sort((a, b) => freq[b] - freq[a] || a - b);
    let idx = order.length - 1;
    for (let bits = maxBits; bits >= 1; bits--) {
      let c = blCount[bits];
      while (c-- > 0 && idx >= 0) lengths[order[idx--]] = bits;
    }
    while (idx >= 0) lengths[order[idx--]] = maxBits;
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const n = lengths.length;
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits < 16; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len > 0) codes[i] = nextCode[len]++;
  }
  return codes;
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 2048;
const MAX_LAZY = 258;

function hash3(d, i) {
  return ((((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) * 2654435761) >>> 17) & (HASH_SIZE - 1);
}

function matchCost(len, dist) {
  return FIXED_LITLEN[257 + LEN_CODE_OF[len]] + LEN_EXT_BITS[len] + 5 + DIST_EXT_BITS[dist];
}

/**
 * Tokenize `data` by lazy matching. syms: 0-255 literal, 257-285 length
 * code; dists: match distance; lens: input bytes the token covers.
 */
function tokenize(data) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const syms = new Int32Array(n + 1);
  const dists = new Int32Array(n + 1);
  const lens = new Int32Array(n + 1);
  let count = 0;

  function insert(p) {
    if (p + 3 > n) return;
    const h = hash3(data, p);
    prev[p] = head[h];
    head[h] = p;
  }

  function longestAt(p) {
    if (p + 3 > n) return { len: 0, dist: 0 };
    const h = hash3(data, p);
    let cur = head[h];
    const limit = p > 32768 ? p - 32768 : 0;
    const maxLen = Math.min(258, n - p);
    let bestLen = 2;
    let bestDist = 0;
    let chain = MAX_CHAIN;
    const d0 = data[p];
    const d1 = data[p + 1];
    while (cur >= limit && chain-- > 0) {
      const dist = p - cur;
      if (data[cur] === d0 && data[cur + 1] === d1 && data[cur + bestLen] === data[p + bestLen]) {
        let len = 2;
        const cap = Math.min(maxLen, n - cur);
        while (len < cap && data[cur + len] === data[p + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = dist;
          if (len >= maxLen) break;
          if (len >= 32) chain = Math.min(chain, MAX_CHAIN >> 2);
        }
      }
      cur = prev[cur];
    }
    return { len: bestLen >= 3 ? bestLen : 0, dist: bestDist };
  }

  let pos = 0;
  while (pos < n) {
    const m = longestAt(pos);
    insert(pos);
    if (m.len === 0) {
      syms[count] = data[pos];
      dists[count] = 0;
      lens[count] = 1;
      count++;
      pos++;
      continue;
    }
    if (m.len < MAX_LAZY && pos + 1 < n) {
      const m1 = longestAt(pos + 1);
      if (m1.len > m.len && matchCost(m1.len, m1.dist) + FIXED_LITLEN[data[pos]] < matchCost(m.len, m.dist)) {
        syms[count] = data[pos];
        dists[count] = 0;
        lens[count] = 1;
        count++;
        pos++;
        continue;
      }
    }
    syms[count] = 257 + LEN_CODE_OF[m.len];
    dists[count] = m.dist;
    lens[count] = m.len;
    count++;
    for (let k = 1; k < m.len; k++) insert(pos + k);
    pos += m.len;
  }
  return { syms, dists, lens, count };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const BLOCK_BYTES = 150000;

function encodeBlock(w, syms, dists, lens, from, to, isLast) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (let i = from; i < to; i++) {
    litFreq[syms[i]]++;
    if (syms[i] > 256) distFreq[DIST_CODE_OF[dists[i]]]++;
  }
  litFreq[256]++;
  const hasDist = distFreq.some((f) => f > 0);

  let fixedBits = 0;
  for (let s = 0; s < 288; s++) if (litFreq[s]) fixedBits += litFreq[s] * FIXED_LITLEN[s];
  if (hasDist) for (let s = 0; s < 30; s++) if (distFreq[s]) fixedBits += distFreq[s] * 5;

  const litLen = buildLengths(litFreq, 15);
  const distLen = hasDist ? buildLengths(distFreq, 15) : new Uint8Array(30);
  if (!hasDist) distLen[0] = 1;
  let maxLit = 287;
  while (maxLit > 0 && litLen[maxLit] === 0) maxLit--;
  let maxDist = 29;
  while (maxDist > 0 && distLen[maxDist] === 0) maxDist--;
  const HLIT = maxLit + 1;
  const HDIST = maxDist + 1;
  const seqLen = HLIT + HDIST;
  const seq = new Uint8Array(seqLen);
  seq.set(litLen.subarray(0, HLIT), 0);
  seq.set(distLen.subarray(0, HDIST), HLIT);
  const clSyms = [];
  const clExtras = [];
  {
    let i = 0;
    while (i < seqLen) {
      const v = seq[i];
      let run = 1;
      while (i + run < seqLen && seq[i + run] === v) run++;
      i += run;
      if (v === 0) {
        let r = run;
        while (r >= 11) {
          const take = Math.min(r, 138);
          clSyms.push(18);
          clExtras.push(take - 11);
          r -= take;
        }
        if (r >= 3) {
          clSyms.push(17);
          clExtras.push(r - 3);
          r = 0;
        }
        while (r-- > 0) {
          clSyms.push(0);
          clExtras.push(0);
        }
      } else {
        clSyms.push(v);
        clExtras.push(0);
        let r = run - 1;
        while (r >= 3) {
          const take = Math.min(r, 6);
          clSyms.push(16);
          clExtras.push(take - 3);
          r -= take;
        }
        while (r-- > 0) {
          clSyms.push(v);
          clExtras.push(0);
        }
      }
    }
  }
  const clFreq = new Int32Array(19);
  for (const s of clSyms) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  let maxCl = 18;
  while (maxCl > 3 && clLen[CL_ORDER[maxCl]] === 0) maxCl--;
  const HCLEN = maxCl + 1;
  let dynBits = 14 + 3 * HCLEN;
  for (let i = 0; i < clSyms.length; i++) {
    dynBits += clLen[clSyms[i]] + (clSyms[i] === 16 ? 2 : clSyms[i] === 17 ? 3 : clSyms[i] === 18 ? 7 : 0);
  }
  let dataBits = 0;
  for (let s = 0; s < 288; s++) if (litFreq[s]) dataBits += litFreq[s] * litLen[s];
  for (let s = 0; s < 30; s++) if (distFreq[s]) dataBits += distFreq[s] * distLen[s];
  let extraBits = 0;
  for (let i = from; i < to; i++) {
    if (syms[i] > 256) extraBits += LEN_EXT_BITS[lens[i]] + DIST_EXT_BITS[dists[i]];
  }
  dataBits += extraBits;
  // fixedBits omits extra bits, so add them for a like-for-like choice.
  const useFixed = fixedBits + extraBits <= dynBits + dataBits;

  const litLenUse = useFixed ? FIXED_LITLEN : litLen;
  const distLenUse = useFixed ? FIXED_DISTLEN : distLen;
  const litCode = canonicalCodes(litLenUse);
  const distCode = canonicalCodes(distLenUse);

  w.write(isLast ? 1 : 0, 1);
  if (useFixed) {
    w.write(1, 2);
  } else {
    w.write(2, 2);
    w.write(HLIT - 257, 5);
    w.write(HDIST - 1, 5);
    w.write(HCLEN - 4, 4);
    const clCode = canonicalCodes(clLen);
    for (let i = 0; i < HCLEN; i++) w.write(clLen[CL_ORDER[i]], 3);
    let p = 0;
    for (let i = 0; i < clSyms.length; i++) {
      const s = clSyms[i];
      w.writeRev(clCode[s], clLen[s]);
      if (s === 16) w.write(clExtras[i], 2);
      else if (s === 17) w.write(clExtras[i], 3);
      else if (s === 18) w.write(clExtras[i], 7);
      if (s === 16) p += clExtras[i] + 3;
      else if (s === 17) p += clExtras[i] + 3;
      else if (s === 18) p += clExtras[i] + 11;
      else p += 1;
    }
    if (p !== seqLen) throw new Error('RLE plan does not cover the length sequence');
  }
  for (let i = from; i < to; i++) {
    const s = syms[i];
    w.writeRev(litCode[s], litLenUse[s]);
    if (s > 256) {
      const len = lens[i];
      if (LEN_EXT_BITS[len]) w.write(LEN_EXT_VAL[len], LEN_EXT_BITS[len]);
      const dc = DIST_CODE_OF[dists[i]];
      w.writeRev(distCode[dc], distLenUse[dc]);
      if (DIST_EXT_BITS[dists[i]]) w.write(DIST_EXT_VAL[dists[i]], DIST_EXT_BITS[dists[i]]);
    }
  }
  w.writeRev(litCode[256], litLenUse[256]);
}

/** A raw DEFLATE stream of `data` (no zlib wrapper). */
function deflateOptimal(data) {
  const { syms, dists, lens, count } = tokenize(data);
  const w = new BitWriter(data.length);
  const bounds = [0];
  let acc = 0;
  for (let i = 0; i < count; i++) {
    acc += lens[i];
    if (acc >= BLOCK_BYTES && i + 1 < count) {
      bounds.push(i + 1);
      acc = 0;
    }
  }
  bounds.push(count);
  for (let b = 0; b + 1 < bounds.length; b++) {
    encodeBlock(w, syms, dists, lens, bounds[b], bounds[b + 1], b + 2 === bounds.length);
  }
  return w.finish();
}

/** A zlib stream (header + raw deflate + Adler-32) of `data`. */
function zlibWrap(data) {
  const raw = deflateOptimal(data);
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(2 + raw.length, adler32(data));
  return out;
}

// ---------------------------------------------------------------- compress

const SCREEN = { level: 6, memLevel: 8 };

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** The smallest exact PNG of an RGBA image. */
function compressImage(rgba, width, height) {
  const forms = formsOf(rgba);
  const choices = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];
  // Screen every form x filter at zlib level 6; keep the best two.
  const top = [];
  for (const form of forms) {
    const overhead = chunkBytes(form);
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const total = deflateSync(data, SCREEN).length + overhead;
      const cand = { form, data, total };
      if (top.length < 2) top.push(cand);
      else {
        let worst = 0;
        for (let i = 1; i < top.length; i++) if (top[i].total > top[worst].total) worst = i;
        if (total < top[worst].total) top[worst] = cand;
      }
    }
  }
  // Final: zlib level 9 (default + filtered) and the custom deflate.
  let best = null;
  for (const cand of top) {
    const overhead = chunkBytes(cand.form);
    const finals = [
      deflateSync(cand.data, { level: 9, memLevel: 9 }),
      deflateSync(cand.data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }),
      zlibWrap(cand.data),
    ];
    for (const idat of finals) {
      const total = idat.length + overhead;
      if (best === null || total < best.total) best = { form: cand.form, idat, total };
    }
  }
  return pngOfForm(width, height, best.form, best.idat);
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (width !== W || height !== H) throw new Error(`${id}: ${width}x${height}, expected ${W}x${H}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), compressImage(rgba, width, height));
}
