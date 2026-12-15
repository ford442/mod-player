/**
 * Streaming FLAC encoder (#551, phase 2). Pure TypeScript, no dependency, no wasm: it runs in the
 * export worker next to the render (and on the main thread for the FX mix), is lazy with the rest
 * of the export code, and its output is tested against two independent decoders.
 *
 * Why not a wasm / npm encoder: libFLAC builds are 200–400 kB of wasm that every pool worker
 * would fetch and instantiate under COEP (one more asset in the cache policy and SRI story),
 * the pure-JS ports hold the whole PCM in memory, and the part of FLAC that matters for tracker
 * music is small. A tracker mix is clean, bandlimited, often partly silent: fixed polynomial
 * predictors (orders 0–4) with partitioned Rice coding and stereo decorrelation capture most of
 * what `flac -2` / `-3` gets (libFLAC's own fast levels use the same tools), digital silence
 * becomes CONSTANT subframes (a few bytes per 4096 frames), and noise falls back to VERBATIM,
 * so the file is never larger than the PCM. No LPC: that is the known ~3–6 % left on the table.
 *
 * Format facts used (RFC 9639):
 * - Fixed block size (4096), frame number coded UTF-8-style in the header, CRC-8 + CRC-16.
 * - 16 / 24-bit stereo; the same TPDF dither and the same quantizer as the WAV path
 *   (`DitherRng`, `quantize`), so a FLAC decodes to exactly the samples the WAV holds.
 * - STREAMINFO with the MD5 of the unencoded samples, a VORBIS_COMMENT block carrying the tags
 *   the WAV `LIST/INFO` carries, and for a loop region an APPLICATION `riff` block holding the
 *   `smpl` chunk (what `flac --keep-foreign-metadata` stores) plus `LOOPSTART` / `LOOPLENGTH`
 *   comments (the tags game engines and loop-aware players read).
 * - Streaming: frames are encoded as blocks arrive and folded into Blobs (`BlobAccumulator`);
 *   the metadata is built at `finish()`, when the totals and the MD5 are known.
 */
import { BlobAccumulator } from '../../utils/blobAccumulator';
import { DEFAULT_DITHER_SEED, DitherRng, buildSmplChunk, quantize, type WavLoop } from '../../utils/wavEncoder';
import { Md5 } from './md5';

export type FlacBitDepth = 16 | 24;

/** 4096 frames: libFLAC's default for ≤ 48 kHz, and within the streamable subset at every export rate. */
export const FLAC_BLOCK_SIZE = 4096;

/** Vorbis comments written next to the audio. Empty values are left out. */
export interface FlacTags {
  title?: string;
  artist?: string;
  /** ENCODER */
  software?: string;
  comment?: string;
}

export interface FlacEncodeOptions {
  sampleRate: number;
  bitDepth?: FlacBitDepth;
  /** TPDF dither before quantizing, as the WAV encoder. Default true. */
  dither?: boolean;
  ditherSeed?: number;
  tags?: FlacTags;
  /** A forward loop in frames of this file (end exclusive): `smpl` APPLICATION block + LOOPSTART / LOOPLENGTH. */
  loop?: WavLoop;
  blockSize?: number;
  /** Vendor string of the VORBIS_COMMENT block. */
  vendor?: string;
}

export interface FlacStreamResult {
  blob: Blob;
  frameCount: number;
  /** Largest |sample| of the float input (pre-quantization). */
  peak: number;
}

const MAX_PARTITION_ORDER = 8;
const DEFAULT_VENDOR = 'XASM-1 Player';

// ── CRCs ────────────────────────────────────────────────────────────────────────────────────

const CRC8 = new Uint8Array(256);
const CRC16 = new Uint16Array(256);
for (let n = 0; n < 256; n++) {
  let c8 = n;
  for (let k = 0; k < 8; k++) c8 = c8 & 0x80 ? ((c8 << 1) ^ 0x07) & 0xff : (c8 << 1) & 0xff;
  CRC8[n] = c8;
  let c16 = n << 8;
  for (let k = 0; k < 8; k++) c16 = c16 & 0x8000 ? ((c16 << 1) ^ 0x8005) & 0xffff : (c16 << 1) & 0xffff;
  CRC16[n] = c16;
}

export function flacCrc8(bytes: Uint8Array, end = bytes.length): number {
  let crc = 0;
  for (let i = 0; i < end; i++) crc = CRC8[crc ^ bytes[i]!]!;
  return crc;
}

export function flacCrc16(bytes: Uint8Array, end = bytes.length): number {
  let crc = 0;
  for (let i = 0; i < end; i++) crc = ((crc << 8) & 0xffff) ^ CRC16[(crc >> 8) ^ bytes[i]!]!;
  return crc;
}

// ── Bit writer ──────────────────────────────────────────────────────────────────────────────

/** Big-endian bit writer over a reusable buffer; bits are staged in a 32-bit accumulator. */
class BitWriter {
  private bytes: Uint8Array<ArrayBuffer>;
  private pos = 0;
  private acc = 0;
  private accBits = 0;

  constructor(capacity: number) {
    this.bytes = new Uint8Array(capacity);
  }

  reset(): void {
    this.pos = 0;
    this.acc = 0;
    this.accBits = 0;
  }

  /** Whole bytes written so far (the accumulator holds < 8 more bits). */
  get length(): number {
    return this.pos;
  }

  private ensure(extra: number): void {
    if (this.pos + extra <= this.bytes.length) return;
    const grown = new Uint8Array(Math.ceil(Math.max(this.bytes.length * 2, this.pos + extra)));
    grown.set(this.bytes.subarray(0, this.pos));
    this.bytes = grown;
  }

  /** `n` ≤ 24 bits of `value` (already < 2^n). */
  private put(value: number, n: number): void {
    this.acc = (this.acc << n) | value;
    this.accBits += n;
    while (this.accBits >= 8) {
      this.accBits -= 8;
      this.bytes[this.pos++] = (this.acc >>> this.accBits) & 255;
    }
  }

  /** `n` ≤ 32 bits of the unsigned `value`. */
  bits(value: number, n: number): void {
    if (n === 0) return;
    this.ensure(8);
    if (n > 24) {
      this.put(Math.floor(value / 2 ** (n - 24)) & 0xffffff, 24);
      this.put((value >>> 0) & ((1 << (n - 24)) - 1), n - 24);
    } else {
      this.put(value & (n === 24 ? 0xffffff : (1 << n) - 1), n);
    }
  }

  /** A two's-complement signed value of `n` ≤ 32 bits. */
  signed(value: number, n: number): void {
    this.bits(n === 32 ? value >>> 0 : value & ((1 << n) - 1), n);
  }

  /** `q` zero bits and a one. */
  unary(q: number): void {
    this.ensure(q / 8 + 8);
    let zeros = q;
    while (zeros >= 24) {
      this.put(0, 24);
      zeros -= 24;
    }
    this.put(1, zeros + 1);
  }

  /** Rice code of the folded value `u` with parameter `k` (≤ 30). */
  rice(u: number, k: number): void {
    const q = u >>> k;
    if (this.pos + q / 8 + 12 > this.bytes.length) this.ensure(q / 8 + 12);
    let zeros = q;
    while (zeros >= 24) {
      this.put(0, 24);
      zeros -= 24;
    }
    // The terminating 1 and the k low bits in one go while they fit the 24-bit window.
    const n = zeros + 1 + k;
    if (n <= 24) {
      this.put((1 << k) | (u & ((1 << k) - 1)), zeros + 1 + k);
    } else {
      this.put(1, zeros + 1);
      this.bits(u & ((1 << k) - 1), k);
    }
  }

  alignZero(): void {
    if (this.accBits > 0) this.put(0, 8 - this.accBits);
  }

  byte(value: number): void {
    this.bits(value, 8);
  }

  /** The written bytes (byte-aligned), as a view valid until the next `reset()`. */
  view(): Uint8Array<ArrayBuffer> {
    return this.bytes.subarray(0, this.pos);
  }
}

// ── Subframe analysis ───────────────────────────────────────────────────────────────────────

type SubframePlan =
  | { kind: 'constant'; bits: number }
  | { kind: 'verbatim'; bits: number }
  | { kind: 'fixed'; bits: number; order: number; partitionOrder: number; params: Uint8Array; riceMethod: 0 | 1 };

const SUBFRAME_HEADER_BITS = 8;

/** Residual of the fixed predictor of `order` into `out[order…n)`; warm-up samples stay in `x`. */
function fixedResidual(x: Int32Array, n: number, order: number, out: Int32Array): void {
  switch (order) {
    case 0:
      for (let i = 0; i < n; i++) out[i] = x[i]!;
      break;
    case 1:
      for (let i = 1; i < n; i++) out[i] = x[i]! - x[i - 1]!;
      break;
    case 2:
      for (let i = 2; i < n; i++) out[i] = x[i]! - 2 * x[i - 1]! + x[i - 2]!;
      break;
    case 3:
      for (let i = 3; i < n; i++) out[i] = x[i]! - 3 * x[i - 1]! + 3 * x[i - 2]! - x[i - 3]!;
      break;
    default:
      for (let i = 4; i < n; i++) out[i] = x[i]! - 4 * x[i - 1]! + 6 * x[i - 2]! - 4 * x[i - 3]! + x[i - 4]!;
  }
}

/** Result of `estimateFixed`: the cheapest fixed order and Σ|residual| at that order. */
interface FixedEstimate {
  order: number;
  sum: number;
}

/**
 * Cheapest fixed order by Σ|residual| (libFLAC's own heuristic), over the samples every order can
 * predict, so the comparison is fair. One pass with rolling differences (each order's residual is
 * the difference of the previous order's).
 */
function estimateFixed(x: Int32Array, n: number, out: FixedEstimate): void {
  if (n < 6) {
    out.order = 0;
    out.sum = 0;
    for (let i = 0; i < n; i++) out.sum += Math.abs(x[i]!);
    return;
  }
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let s4 = 0;
  const e1b = x[1]! - x[0]!;
  const e1c = x[2]! - x[1]!;
  const e1d = x[3]! - x[2]!;
  let p1 = e1d;
  let p2 = e1d - e1c;
  let p3 = p2 - (e1c - e1b);
  for (let i = 4; i < n; i++) {
    const x0 = x[i]!;
    const e1 = x0 - x[i - 1]!;
    const e2 = e1 - p1;
    const e3 = e2 - p2;
    const e4 = e3 - p3;
    s0 += x0 < 0 ? -x0 : x0;
    s1 += e1 < 0 ? -e1 : e1;
    s2 += e2 < 0 ? -e2 : e2;
    s3 += e3 < 0 ? -e3 : e3;
    s4 += e4 < 0 ? -e4 : e4;
    p1 = e1;
    p2 = e2;
    p3 = e3;
  }
  let order = 0;
  let sum = s0;
  if (s1 < sum) {
    order = 1;
    sum = s1;
  }
  if (s2 < sum) {
    order = 2;
    sum = s2;
  }
  if (s3 < sum) {
    order = 3;
    sum = s3;
  }
  if (s4 < sum) {
    order = 4;
    sum = s4;
  }
  out.order = order;
  out.sum = sum;
}

/** Rough bits of a subframe from its estimate: enough to rank channel pairs. */
function estimateBits(e: FixedEstimate, n: number, bps: number): number {
  // Capped at verbatim: noise-like signals cost their depth, and the side channel one bit more.
  return Math.min(n * bps, n * (Math.log2(e.sum / n + 1) + 1.2));
}

/** Folds a signed residual to the unsigned value Rice coding stores. */
function fold(r: number): number {
  return ((r << 1) ^ (r >> 31)) >>> 0;
}

const POW2 = new Float64Array(32).map((_, i) => 2 ** i);

/** Rice parameter that minimizes the cost of `count` values summing to `sum` (estimate: floor(log2(mean))). */
function riceParameter(sum: number, count: number): number {
  if (count === 0 || sum === 0) return 0;
  const mean = Math.floor(sum / count);
  if (mean < 2) return 0;
  return Math.min(30, 31 - Math.clz32(mean));
}

function riceBitsEstimate(sum: number, count: number, k: number): number {
  return count * (k + 1) + Math.floor(sum / POW2[k]!);
}

/**
 * Best partitioned-Rice layout for `res[order…n)`: tries every partition order whose partitions
 * divide the block, with a per-partition parameter from the partition's mean.
 */
function planResidual(res: Int32Array, n: number, order: number, scratch: Float64Array): Omit<SubframePlan & { kind: 'fixed' }, 'kind' | 'order'> {
  let bestBits = Infinity;
  let bestOrder = 0;
  let bestMethod: 0 | 1 = 0;
  const candidate = PARAM_SCRATCH;
  const best = PARAM_BEST;
  // Per-sample folded values are summed per finest partition once; coarser orders merge them.
  let maxP = 0;
  while (maxP < MAX_PARTITION_ORDER && n % (1 << (maxP + 1)) === 0 && n >> (maxP + 1) > order) maxP++;
  const finestCount = 1 << maxP;
  const finestLen = n >> maxP;
  for (let p = 0; p < finestCount; p++) {
    const from = p === 0 ? order : p * finestLen;
    const to = (p + 1) * finestLen;
    let sum = 0;
    for (let i = from; i < to; i++) sum += fold(res[i]!);
    scratch[p] = sum;
  }
  for (let p = maxP; p >= 0; p--) {
    const parts = 1 << p;
    const len = n >> p;
    let bits = 0;
    let maxParam = 0;
    const merge = finestCount >> p;
    for (let j = 0; j < parts; j++) {
      let sum = 0;
      for (let m = 0; m < merge; m++) sum += scratch[j * merge + m]!;
      const count = j === 0 ? len - order : len;
      const k = riceParameter(sum, count);
      candidate[j] = k;
      if (k > maxParam) maxParam = k;
      bits += riceBitsEstimate(sum, count, k);
    }
    const method: 0 | 1 = maxParam > 14 ? 1 : 0;
    bits += 2 + 4 + parts * (method === 0 ? 4 : 5);
    if (bits < bestBits) {
      bestBits = bits;
      bestOrder = p;
      best.set(candidate.subarray(0, parts));
      bestMethod = method;
    }
  }
  return { bits: bestBits, partitionOrder: bestOrder, params: best.slice(0, 1 << bestOrder), riceMethod: bestMethod };
}

const PARAM_SCRATCH = new Uint8Array(1 << MAX_PARTITION_ORDER);
const PARAM_BEST = new Uint8Array(1 << MAX_PARTITION_ORDER);

function planSubframe(
  x: Int32Array,
  n: number,
  bps: number,
  order: number,
  res: Int32Array,
  scratch: Float64Array,
): SubframePlan {
  let constant = true;
  const first = x[0]!;
  for (let i = 1; i < n; i++) {
    if (x[i] !== first) {
      constant = false;
      break;
    }
  }
  if (constant) return { kind: 'constant', bits: SUBFRAME_HEADER_BITS + bps };
  const verbatimBits = SUBFRAME_HEADER_BITS + n * bps;
  if (n < 6) return { kind: 'verbatim', bits: verbatimBits };
  fixedResidual(x, n, order, res);
  const layout = planResidual(res, n, order, scratch);
  const bits = SUBFRAME_HEADER_BITS + order * bps + layout.bits;
  if (bits >= verbatimBits) return { kind: 'verbatim', bits: verbatimBits };
  return { kind: 'fixed', order, ...layout, bits };
}

function writeSubframe(w: BitWriter, x: Int32Array, n: number, bps: number, plan: SubframePlan, res: Int32Array): void {
  w.bits(0, 1);
  if (plan.kind === 'constant') {
    w.bits(0, 6);
    w.bits(0, 1);
    w.signed(x[0]!, bps);
    return;
  }
  if (plan.kind === 'verbatim') {
    w.bits(1, 6);
    w.bits(0, 1);
    for (let i = 0; i < n; i++) w.signed(x[i]!, bps);
    return;
  }
  w.bits(0b001000 | plan.order, 6);
  w.bits(0, 1);
  for (let i = 0; i < plan.order; i++) w.signed(x[i]!, bps);
  fixedResidual(x, n, plan.order, res);
  w.bits(plan.riceMethod, 2);
  w.bits(plan.partitionOrder, 4);
  const parts = 1 << plan.partitionOrder;
  const len = n >> plan.partitionOrder;
  const paramBits = plan.riceMethod === 0 ? 4 : 5;
  for (let j = 0; j < parts; j++) {
    const k = plan.params[j]!;
    w.bits(k, paramBits);
    const from = j === 0 ? plan.order : j * len;
    const to = (j + 1) * len;
    for (let i = from; i < to; i++) w.rice(fold(res[i]!), k);
  }
}

// ── Stream pieces ───────────────────────────────────────────────────────────────────────────

const SAMPLE_RATE_CODES = new Map<number, number>([
  [88200, 1],
  [176400, 2],
  [192000, 3],
  [8000, 4],
  [16000, 5],
  [22050, 6],
  [24000, 7],
  [32000, 8],
  [44100, 9],
  [48000, 10],
  [96000, 11],
]);

function blockSizeCode(blockSize: number): { code: number; extra: number; extraBits: 0 | 8 | 16 } {
  const pow = [256, 512, 1024, 2048, 4096, 8192, 16384, 32768].indexOf(blockSize);
  if (pow >= 0) return { code: 8 + pow, extra: 0, extraBits: 0 };
  if (blockSize <= 256) return { code: 6, extra: blockSize - 1, extraBits: 8 };
  return { code: 7, extra: blockSize - 1, extraBits: 16 };
}

/** UTF-8-style coding of the frame number (up to 31 bits → 6 bytes). */
function writeUtf8Number(w: BitWriter, value: number): void {
  if (value < 0x80) {
    w.byte(value);
    return;
  }
  let extra = 1;
  while (extra < 5 && value >= 2 ** (5 * extra + 6)) extra++;
  // First byte: (extra+1) one bits, a zero, then the top bits; continuation bytes 10xxxxxx.
  const lead = (0xff00 >> (extra + 1)) & 0xff;
  w.byte(lead | Math.floor(value / 2 ** (6 * extra)));
  for (let i = extra - 1; i >= 0; i--) w.byte(0x80 | (Math.floor(value / 2 ** (6 * i)) & 0x3f));
}

const textEncoder = new TextEncoder();

function metadataHeader(last: boolean, type: number, length: number): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(4);
  header[0] = (last ? 0x80 : 0) | type;
  header[1] = (length >>> 16) & 255;
  header[2] = (length >>> 8) & 255;
  header[3] = length & 255;
  return header;
}

export function buildVorbisCommentBlock(
  vendor: string,
  comments: readonly (readonly [string, string])[],
): Uint8Array<ArrayBuffer> {
  const vendorBytes = textEncoder.encode(vendor);
  const encoded = comments.map(([key, value]) => textEncoder.encode(`${key}=${value}`));
  const size = 4 + vendorBytes.length + 4 + encoded.reduce((n, e) => n + 4 + e.length, 0);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  let at = 0;
  view.setUint32(at, vendorBytes.length, true);
  at += 4;
  out.set(vendorBytes, at);
  at += vendorBytes.length;
  view.setUint32(at, encoded.length, true);
  at += 4;
  for (const e of encoded) {
    view.setUint32(at, e.length, true);
    at += 4;
    out.set(e, at);
    at += e.length;
  }
  return out;
}

/** The Vorbis comments for tags (+ loop): what `LIST/INFO` carries in a WAV, and the loop tags. */
export function flacComments(tags: FlacTags | undefined, loop: WavLoop | undefined): [string, string][] {
  const out: [string, string][] = [];
  const add = (key: string, value: string | undefined) => {
    const v = value?.trim();
    if (v) out.push([key, v]);
  };
  add('TITLE', tags?.title);
  add('ARTIST', tags?.artist);
  add('ENCODER', tags?.software);
  add('COMMENT', tags?.comment);
  if (loop) {
    out.push(['LOOPSTART', String(loop.startFrame)]);
    out.push(['LOOPLENGTH', String(loop.endFrame - loop.startFrame)]);
  }
  return out;
}

function buildStreamInfo(info: {
  minBlock: number;
  maxBlock: number;
  minFrame: number;
  maxFrame: number;
  sampleRate: number;
  bitDepth: number;
  totalSamples: number;
  md5: Uint8Array;
}): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(34);
  const view = new DataView(out.buffer);
  view.setUint16(0, info.minBlock);
  view.setUint16(2, info.maxBlock);
  out[4] = (info.minFrame >>> 16) & 255;
  out[5] = (info.minFrame >>> 8) & 255;
  out[6] = info.minFrame & 255;
  out[7] = (info.maxFrame >>> 16) & 255;
  out[8] = (info.maxFrame >>> 8) & 255;
  out[9] = info.maxFrame & 255;
  // 20 bits rate, 3 bits channels − 1, 5 bits depth − 1, 36 bits total samples.
  const totalHigh = Math.floor(info.totalSamples / 2 ** 32) & 0xf;
  const totalLow = info.totalSamples >>> 0;
  view.setUint32(10, ((info.sampleRate << 12) | (1 << 9) | ((info.bitDepth - 1) << 4) | totalHigh) >>> 0);
  view.setUint32(14, totalLow);
  out.set(info.md5, 18);
  return out;
}

// ── Encoder ─────────────────────────────────────────────────────────────────────────────────

export class FlacStreamEncoder {
  readonly sampleRate: number;
  readonly bitDepth: FlacBitDepth;
  private readonly blockSize: number;
  private readonly rng: DitherRng | null;
  private readonly tags: FlacTags | undefined;
  private readonly loop: WavLoop | undefined;
  private readonly vendor: string;
  private readonly scale: number;
  private readonly max: number;
  private readonly parts = new BlobAccumulator();
  private readonly md5 = new Md5();
  private readonly md5Bytes: Uint8Array<ArrayBuffer>;
  private readonly left: Int32Array;
  private readonly right: Int32Array;
  private readonly mid: Int32Array;
  private readonly side: Int32Array;
  private readonly res: Int32Array;
  private readonly scratch = new Float64Array(1 << MAX_PARTITION_ORDER);
  private readonly estL: FixedEstimate = { order: 0, sum: 0 };
  private readonly estR: FixedEstimate = { order: 0, sum: 0 };
  private readonly estM: FixedEstimate = { order: 0, sum: 0 };
  private readonly estS: FixedEstimate = { order: 0, sum: 0 };
  private readonly writer: BitWriter;
  private pending = 0;
  private frames = 0;
  private frameNumber = 0;
  private peakValue = 0;
  private minFrameBytes = Infinity;
  private maxFrameBytes = 0;
  private lastBlock = 0;
  private fullBlocks = 0;
  private finished = false;

  constructor(options: FlacEncodeOptions) {
    this.sampleRate = options.sampleRate;
    this.bitDepth = options.bitDepth ?? 16;
    this.blockSize = options.blockSize ?? FLAC_BLOCK_SIZE;
    if (!Number.isInteger(this.blockSize) || this.blockSize < 16 || this.blockSize > 65535) {
      throw new Error(`FLAC block size ${this.blockSize} out of range`);
    }
    const dither = options.dither ?? true;
    this.rng = dither ? new DitherRng(options.ditherSeed ?? DEFAULT_DITHER_SEED) : null;
    this.tags = options.tags;
    this.loop = options.loop;
    this.vendor = options.vendor ?? DEFAULT_VENDOR;
    this.scale = this.bitDepth === 16 ? 32768 : 8388608;
    this.max = this.bitDepth === 16 ? 32767 : 8388607;
    const n = this.blockSize;
    this.left = new Int32Array(n);
    this.right = new Int32Array(n);
    this.mid = new Int32Array(n);
    this.side = new Int32Array(n);
    this.res = new Int32Array(n);
    this.md5Bytes = new Uint8Array(n * 2 * (this.bitDepth / 8));
    // Worst case: verbatim 2 × (n × 25 bits) + headers.
    this.writer = new BitWriter(n * 8 + 64);
  }

  get frameCount(): number {
    return this.frames;
  }

  get byteLength(): number {
    return this.parts.size;
  }

  push(left: Float32Array, right: Float32Array, frames = Math.min(left.length, right.length)): void {
    if (this.finished) throw new Error('FlacStreamEncoder: push after finish');
    let peak = this.peakValue;
    const { rng, scale, max } = this;
    for (let i = 0; i < frames; i++) {
      const l = left[i] ?? 0;
      const r = right[i] ?? 0;
      const al = Math.abs(l);
      const ar = Math.abs(r);
      if (al > peak) peak = al;
      if (ar > peak) peak = ar;
      // Same order of dither draws as the WAV encoder: left, then right; exact silence undithered.
      this.left[this.pending] = quantize(l, scale, max, rng && l !== 0 ? rng.tpdf() : 0);
      this.right[this.pending] = quantize(r, scale, max, rng && r !== 0 ? rng.tpdf() : 0);
      if (++this.pending === this.blockSize) this.encodeFrame();
    }
    this.peakValue = peak;
    this.frames += frames;
  }

  private encodeFrame(): void {
    const n = this.pending;
    const { left, right, mid, side, res, scratch, writer } = this;
    const bps = this.bitDepth;
    for (let i = 0; i < n; i++) {
      const l = left[i]!;
      const r = right[i]!;
      side[i] = l - r;
      mid[i] = (l + r) >> 1;
    }

    // MD5 over the unencoded interleaved little-endian samples.
    const bytesPer = bps / 8;
    const md5Bytes = this.md5Bytes;
    for (let i = 0, o = 0; i < n; i++) {
      const l = left[i]!;
      const r = right[i]!;
      md5Bytes[o++] = l & 255;
      md5Bytes[o++] = (l >> 8) & 255;
      if (bytesPer === 3) md5Bytes[o++] = (l >> 16) & 255;
      md5Bytes[o++] = r & 255;
      md5Bytes[o++] = (r >> 8) & 255;
      if (bytesPer === 3) md5Bytes[o++] = (r >> 16) & 255;
    }
    this.md5.update(md5Bytes.subarray(0, n * 2 * bytesPer));

    // Rank the four candidate pairs on cheap per-signal estimates, then plan only the winner's two.
    const { estL, estR, estM, estS } = this;
    estimateFixed(left, n, estL);
    estimateFixed(right, n, estR);
    estimateFixed(mid, n, estM);
    estimateFixed(side, n, estS);
    const bl = estimateBits(estL, n, bps);
    const br = estimateBits(estR, n, bps);
    const bm = estimateBits(estM, n, bps);
    const bsd = estimateBits(estS, n, bps + 1);
    let assignment = 1; // 0b0001: two independent channels
    let cost = bl + br;
    if (bl + bsd < cost) {
      assignment = 8; // left/side
      cost = bl + bsd;
    }
    if (bsd + br < cost) {
      assignment = 9; // side/right
      cost = bsd + br;
    }
    if (bm + bsd < cost) assignment = 10; // mid/side
    let first = assignment === 1 || assignment === 8 ? left : assignment === 9 ? side : mid;
    let firstBps = assignment === 9 ? bps + 1 : bps;
    const firstEst = assignment === 1 || assignment === 8 ? estL : assignment === 9 ? estS : estM;
    let second = assignment === 1 || assignment === 9 ? right : side;
    let secondBps = assignment === 1 || assignment === 9 ? bps : bps + 1;
    const secondEst = assignment === 1 || assignment === 9 ? estR : estS;
    let planFirst = planSubframe(first, n, firstBps, firstEst.order, res, scratch);
    let planSecond = planSubframe(second, n, secondBps, secondEst.order, res, scratch);
    // The estimates rank pairs well on tonal material but flatter noise-like blocks (a decorrelated
    // pair can cost more than the two raw channels): when the winner is near incompressible, also
    // plan plain left/right and keep the cheaper, so a block is never worse than verbatim stereo.
    if (assignment !== 1 && planFirst.bits + planSecond.bits > 0.9 * 2 * n * bps) {
      const planL = planSubframe(left, n, bps, estL.order, res, scratch);
      const planR = planSubframe(right, n, bps, estR.order, res, scratch);
      if (planL.bits + planR.bits < planFirst.bits + planSecond.bits) {
        assignment = 1;
        first = left;
        firstBps = bps;
        second = right;
        secondBps = bps;
        planFirst = planL;
        planSecond = planR;
      }
    }
    const best = { assignment };

    writer.reset();
    const bs = blockSizeCode(n);
    writer.bits(0b11111111111110, 14);
    writer.bits(0, 1); // reserved
    writer.bits(0, 1); // fixed block size: the header carries the frame number
    writer.bits(bs.code, 4);
    // Rates without a code (0) are read from STREAMINFO, which is legal.
    const rateCode = SAMPLE_RATE_CODES.get(this.sampleRate) ?? 0;
    writer.bits(rateCode, 4);
    writer.bits(best.assignment, 4);
    writer.bits(bps === 16 ? 0b100 : 0b110, 3);
    writer.bits(0, 1);
    writeUtf8Number(writer, this.frameNumber);
    if (bs.extraBits) writer.bits(bs.extra, bs.extraBits);
    writer.byte(flacCrc8(writer.view()));

    writeSubframe(writer, first, n, firstBps, planFirst, res);
    writeSubframe(writer, second, n, secondBps, planSecond, res);
    writer.alignZero();
    const crc16 = flacCrc16(writer.view());
    writer.bits(crc16, 16);

    const bytes = writer.view().slice();
    this.parts.push(bytes);
    if (n === this.blockSize) this.fullBlocks++;
    this.lastBlock = n;
    // STREAMINFO's frame-size range covers every frame, the short last one included.
    this.minFrameBytes = Math.min(this.minFrameBytes, bytes.length);
    this.maxFrameBytes = Math.max(this.maxFrameBytes, bytes.length);
    this.frameNumber++;
    this.pending = 0;
  }

  finish(): FlacStreamResult {
    if (this.finished) throw new Error('FlacStreamEncoder: finish called twice');
    this.finished = true;
    if (this.pending > 0) this.encodeFrame();

    const loop = this.loop
      ? { startFrame: this.loop.startFrame, endFrame: Math.min(this.loop.endFrame, this.frames) }
      : undefined;
    const effectiveLoop = loop && loop.endFrame > loop.startFrame ? loop : undefined;

    const blocks: Uint8Array<ArrayBuffer>[] = [];
    const comments = buildVorbisCommentBlock(this.vendor, flacComments(this.tags, effectiveLoop));
    const app = effectiveLoop ? buildRiffApplicationBlock(effectiveLoop, this.sampleRate) : null;
    const streamInfo = buildStreamInfo({
      minBlock: this.fullBlocks > 0 ? this.blockSize : this.lastBlock || this.blockSize,
      maxBlock: this.fullBlocks > 0 ? this.blockSize : this.lastBlock || this.blockSize,
      minFrame: Number.isFinite(this.minFrameBytes) ? this.minFrameBytes : 0,
      maxFrame: this.maxFrameBytes,
      sampleRate: this.sampleRate,
      bitDepth: this.bitDepth,
      totalSamples: this.frames,
      md5: this.md5.digest(),
    });
    blocks.push(new Uint8Array([0x66, 0x4c, 0x61, 0x43])); // "fLaC"
    blocks.push(metadataHeader(false, 0, streamInfo.length), streamInfo);
    blocks.push(metadataHeader(app === null, 4, comments.length), comments);
    if (app) blocks.push(metadataHeader(true, 2, app.length), app);

    return {
      blob: this.parts.toBlob('audio/flac', blocks),
      frameCount: this.frames,
      peak: this.peakValue,
    };
  }
}

/** APPLICATION block: id `riff` + the RIFF `smpl` chunk (chunk header included), as flac's foreign metadata. */
export function buildRiffApplicationBlock(loop: WavLoop, sampleRate: number): Uint8Array<ArrayBuffer> {
  const smpl = buildSmplChunk(loop, sampleRate);
  const out = new Uint8Array(4 + smpl.length);
  out.set([0x72, 0x69, 0x66, 0x66], 0); // "riff"
  out.set(smpl, 4);
  return out;
}

/** Encode whole channels as a FLAC blob (tests / small inputs; the export streams). */
export function encodeStereoFlac(left: Float32Array, right: Float32Array, options: FlacEncodeOptions): Blob {
  const encoder = new FlacStreamEncoder(options);
  encoder.push(left, right);
  return encoder.finish().blob;
}
