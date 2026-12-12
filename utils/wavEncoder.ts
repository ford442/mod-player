import { BlobAccumulator } from './blobAccumulator';
import { CD_SAMPLE_RATE, PLAYER_SAMPLE_RATE, type PlayerSampleRate } from './sampleRates';

/**
 * WAV encoder (#551, phase 1). Pure: no DOM, no AudioContext, so the export worker
 * runs it next to the render and the main thread never touches the PCM.
 *
 * - 16- and 24-bit integer PCM with TPDF dither (deterministic PRNG: a re-export is bit-identical),
 *   or 32-bit IEEE float (no dither, bit-exact).
 * - Optional `smpl` chunk with one forward loop, so samplers loop an exported loop seamlessly.
 * - Optional `LIST/INFO` tags (INAM / IART / ISFT / ICMT) from the module's metadata.
 * - RF64 (EBU Tech 3306) when the file would not fit a 32-bit RIFF size.
 * - Streaming: `WavStreamEncoder.push()` encodes a block at a time into typed arrays (no
 *   per-sample `DataView` calls); the header is built at `finish()`, once the size is known, and
 *   the result is a Blob of [header, …blocks] — the whole song is never held as float, and the
 *   encoded blocks are folded into Blobs as they accumulate (utils/blobAccumulator.ts), so they
 *   leave the worker's heap too.
 */

/**
 * Default WAV export rate = the live render rate (#490). Export at the rate you
 * heard: libopenmpt's resampler, the 48 kHz-authored room IRs and the character
 * stage's halfband then run exactly as they did live.
 */
export const EXPORT_SAMPLE_RATE = PLAYER_SAMPLE_RATE;

/** 96 kHz: an explicit high-rate export option (libopenmpt renders there natively). */
export const HIGH_RES_SAMPLE_RATE = 96000;

export type ExportSampleRate = PlayerSampleRate | typeof HIGH_RES_SAMPLE_RATE;

/** Export rate choices, default first. 44.1 kHz is an explicit "CD rate" option. */
export const EXPORT_SAMPLE_RATE_OPTIONS: readonly { rate: ExportSampleRate; label: string }[] = [
  { rate: PLAYER_SAMPLE_RATE, label: '48 kHz (as heard)' },
  { rate: CD_SAMPLE_RATE, label: '44.1 kHz (CD)' },
  { rate: HIGH_RES_SAMPLE_RATE, label: '96 kHz' },
];

/**
 * Frames a span of `seconds` takes at `sampleRate`: `ceil(seconds × rate)`, except that a span
 * that is a whole number of frames up to float noise (libopenmpt's clock is a sum of tick
 * lengths, so 1.92 s at 48 kHz can come out as 92160.00000000001) is not rounded up to one more.
 */
export function framesForSpan(seconds: number, sampleRate: number): number {
  const exact = Math.max(0, seconds) * sampleRate;
  const nearest = Math.round(exact);
  return Math.abs(exact - nearest) < 1e-6 ? nearest : Math.ceil(exact);
}

/** One video frame at 30 fps — used as duration parity tolerance. */
export const EXPORT_FRAME_SECONDS = 1 / 30;

/** Sample formats the WAV encoder writes. */
export type WavSampleFormat = 'pcm16' | 'pcm24' | 'float32';

export const WAV_SAMPLE_FORMAT_OPTIONS: readonly { format: WavSampleFormat; label: string }[] = [
  { format: 'pcm16', label: '16-bit' },
  { format: 'pcm24', label: '24-bit' },
  { format: 'float32', label: '32-bit float' },
];

export function wavBytesPerSample(format: WavSampleFormat): 2 | 3 | 4 {
  return format === 'pcm16' ? 2 : format === 'pcm24' ? 3 : 4;
}

/** A forward loop in frames: `start` inclusive, `end` exclusive (the smpl chunk stores end − 1). */
export interface WavLoop {
  startFrame: number;
  endFrame: number;
}

/** `LIST/INFO` tags. Empty / absent values are left out. */
export interface WavInfoTags {
  /** INAM */
  title?: string;
  /** IART */
  artist?: string;
  /** ISFT */
  software?: string;
  /** ICMT */
  comment?: string;
}

export interface WavEncodeOptions {
  sampleRate?: number;
  /** Default 'pcm16' (what every export wrote before #551). */
  format?: WavSampleFormat;
  /**
   * TPDF dither (±1 LSB triangular) before quantizing to 16 / 24 bit. Default true for the integer
   * formats; ignored for float32. Exact digital silence (0.0) is left undithered, so silent stems
   * stay silent.
   */
  dither?: boolean;
  /** Dither PRNG seed. Fixed default: the same input encodes to the same bytes. */
  ditherSeed?: number;
  loop?: WavLoop;
  info?: WavInfoTags;
  /** Kept for callers of the old API; the encoder takes separate left / right arrays. */
  interleaved?: boolean;
}

/** Fixed default dither seed, shared with the FLAC encoder: WAV and FLAC of one render hold the same samples. */
export const DEFAULT_DITHER_SEED = 0x5eed_d17e;

/** RIFF sizes are u32; above this the file is written as RF64 (EBU Tech 3306). */
export const RIFF_MAX_BYTES = 0xffff_ffff;

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

const textEncoder = new TextEncoder();

/** xorshift32: tiny, fast, deterministic. Returns a uniform value in [0, 1). */
export class DitherRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0 || 1;
  }

  next(): number {
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state / 4294967296;
  }

  /** Triangular (TPDF) noise in (−1, 1), zero mean, in LSB units. */
  tpdf(): number {
    return this.next() - this.next();
  }
}

export function quantize(sample: number, scale: number, max: number, noise: number): number {
  // Symmetric scale (2^(N−1)) keeps the transfer function linear; +1.0 clips to max.
  const v = Math.round(sample * scale + noise);
  if (v > max) return max;
  if (v < -max - 1) return -max - 1;
  return v;
}

/** Encode one block of stereo float into interleaved little-endian PCM bytes. */
function encodeBlock(
  left: Float32Array,
  right: Float32Array,
  frames: number,
  format: WavSampleFormat,
  rng: DitherRng | null,
): Uint8Array<ArrayBuffer> {
  if (format === 'float32') {
    const out = new Float32Array(frames * 2);
    for (let i = 0, j = 0; i < frames; i++, j += 2) {
      out[j] = left[i] ?? 0;
      out[j + 1] = right[i] ?? 0;
    }
    if (!LITTLE_ENDIAN) {
      const bytes = new Uint8Array(out.buffer);
      const view = new DataView(out.buffer);
      for (let k = 0; k < out.length; k++) view.setFloat32(k * 4, out[k] ?? 0, true);
      return bytes;
    }
    return new Uint8Array(out.buffer);
  }

  if (format === 'pcm16') {
    const out = new Int16Array(frames * 2);
    for (let i = 0, j = 0; i < frames; i++, j += 2) {
      const l = left[i] ?? 0;
      const r = right[i] ?? 0;
      out[j] = quantize(l, 32768, 32767, rng && l !== 0 ? rng.tpdf() : 0);
      out[j + 1] = quantize(r, 32768, 32767, rng && r !== 0 ? rng.tpdf() : 0);
    }
    if (!LITTLE_ENDIAN) {
      const view = new DataView(out.buffer);
      for (let k = 0; k < out.length; k++) view.setInt16(k * 2, out[k] ?? 0, true);
    }
    return new Uint8Array(out.buffer);
  }

  // 24-bit: byte-packed, three bytes per sample.
  const out = new Uint8Array(frames * 6);
  for (let i = 0, o = 0; i < frames; i++) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    const a = quantize(l, 8388608, 8388607, rng && l !== 0 ? rng.tpdf() : 0);
    out[o++] = a & 255;
    out[o++] = (a >> 8) & 255;
    out[o++] = (a >> 16) & 255;
    const b = quantize(r, 8388608, 8388607, rng && r !== 0 ? rng.tpdf() : 0);
    out[o++] = b & 255;
    out[o++] = (b >> 8) & 255;
    out[o++] = (b >> 16) & 255;
  }
  return out;
}

/** Little-endian byte writer for chunk headers (sizes may exceed 2^32 in RF64's ds64). */
class ByteWriter {
  private readonly bytes: Uint8Array<ArrayBuffer>;
  private readonly view: DataView;
  offset = 0;

  constructor(size: number) {
    this.bytes = new Uint8Array(size);
    this.view = new DataView(this.bytes.buffer);
  }

  ascii(text: string): void {
    for (let i = 0; i < text.length; i++) this.bytes[this.offset++] = text.charCodeAt(i) & 0x7f;
  }

  u16(v: number): void {
    this.view.setUint16(this.offset, v, true);
    this.offset += 2;
  }

  u32(v: number): void {
    this.view.setUint32(this.offset, v >>> 0, true);
    this.offset += 4;
  }

  u64(v: number): void {
    this.view.setBigUint64(this.offset, BigInt(Math.floor(v)), true);
    this.offset += 8;
  }

  raw(data: Uint8Array): void {
    this.bytes.set(data, this.offset);
    this.offset += data.length;
  }

  result(): Uint8Array<ArrayBuffer> {
    return this.bytes;
  }
}

/** `LIST` chunk (with header) for the given tags, or null when there are none. */
export function buildInfoChunk(info: WavInfoTags | undefined): Uint8Array<ArrayBuffer> | null {
  if (!info) return null;
  const fields: [string, string | undefined][] = [
    ['INAM', info.title],
    ['IART', info.artist],
    ['ISFT', info.software],
    ['ICMT', info.comment],
  ];
  const entries = fields
    .map(([id, value]) => [id, value?.trim() ?? ''] as const)
    .filter(([, value]) => value.length > 0)
    .map(([id, value]) => {
      // NUL-terminated, then padded to an even size (RIFF word alignment).
      const text = textEncoder.encode(value);
      const size = text.length + 1;
      return { id, text, size, padded: size + (size & 1) };
    });
  if (entries.length === 0) return null;
  const body = 4 + entries.reduce((n, e) => n + 8 + e.padded, 0);
  const w = new ByteWriter(8 + body);
  w.ascii('LIST');
  w.u32(body);
  w.ascii('INFO');
  for (const e of entries) {
    w.ascii(e.id);
    w.u32(e.size);
    w.raw(e.text);
    w.offset += e.padded - e.text.length; // NUL + pad (already zero)
  }
  return w.result();
}

/** `smpl` chunk (with header) holding one forward, infinitely repeating loop. */
export function buildSmplChunk(loop: WavLoop, sampleRate: number): Uint8Array<ArrayBuffer> {
  if (!(loop.endFrame > loop.startFrame) || loop.startFrame < 0) {
    throw new Error(`Invalid WAV loop ${loop.startFrame}..${loop.endFrame}`);
  }
  const body = 36 + 24;
  const w = new ByteWriter(8 + body);
  w.ascii('smpl');
  w.u32(body);
  w.u32(0); // manufacturer
  w.u32(0); // product
  w.u32(Math.round(1e9 / sampleRate)); // sample period, ns
  w.u32(60); // MIDI unity note (C4)
  w.u32(0); // pitch fraction
  w.u32(0); // SMPTE format
  w.u32(0); // SMPTE offset
  w.u32(1); // loop count
  w.u32(0); // sampler data
  w.u32(0); // cue point id
  w.u32(0); // type: forward
  w.u32(loop.startFrame);
  w.u32(loop.endFrame - 1); // inclusive last frame
  w.u32(0); // fraction
  w.u32(0); // play count: infinite
  return w.result();
}

export interface WavHeaderOptions {
  sampleRate: number;
  format: WavSampleFormat;
  /** Bytes of PCM in the data chunk. */
  dataBytes: number;
  /** Chunks placed between `fmt ` (/ `ds64`) and `data` (LIST, smpl…), each with its header. */
  extraChunks?: readonly Uint8Array[];
}

/**
 * Everything before the PCM: RIFF/RF64 header, `ds64` when needed, `fmt `, the extra chunks and
 * the `data` chunk header. Pure, so the RF64 switch is testable without a 4 GiB buffer.
 */
export function buildWavHeader(options: WavHeaderOptions): Uint8Array<ArrayBuffer> {
  const { sampleRate, format, dataBytes } = options;
  const extras = options.extraChunks ?? [];
  const extraBytes = extras.reduce((n, c) => n + c.length, 0);
  const bytesPerSample = wavBytesPerSample(format);
  const blockAlign = 2 * bytesPerSample;
  const fmtBody = format === 'float32' ? 18 : 16; // float carries cbSize = 0
  const dataPad = dataBytes & 1;

  const riffBodyWithoutDs64 = 4 + (8 + fmtBody) + extraBytes + 8 + dataBytes + dataPad;
  const rf64 = riffBodyWithoutDs64 > RIFF_MAX_BYTES || dataBytes > RIFF_MAX_BYTES;
  const ds64Bytes = rf64 ? 8 + 28 : 0;
  const riffBody = riffBodyWithoutDs64 + ds64Bytes;
  const headerBytes = 12 + ds64Bytes + 8 + fmtBody + extraBytes + 8;

  const w = new ByteWriter(headerBytes);
  w.ascii(rf64 ? 'RF64' : 'RIFF');
  w.u32(rf64 ? RIFF_MAX_BYTES : riffBody);
  w.ascii('WAVE');
  if (rf64) {
    w.ascii('ds64');
    w.u32(28);
    w.u64(riffBody);
    w.u64(dataBytes);
    w.u64(dataBytes / blockAlign); // sample (frame) count
    w.u32(0); // table length
  }
  w.ascii('fmt ');
  w.u32(fmtBody);
  w.u16(format === 'float32' ? 3 : 1); // WAVE_FORMAT_IEEE_FLOAT : WAVE_FORMAT_PCM
  w.u16(2);
  w.u32(sampleRate);
  w.u32(sampleRate * blockAlign);
  w.u16(blockAlign);
  w.u16(bytesPerSample * 8);
  if (format === 'float32') w.u16(0);
  for (const chunk of extras) w.raw(chunk);
  w.ascii('data');
  w.u32(rf64 ? RIFF_MAX_BYTES : dataBytes);
  return w.result();
}

export interface WavStreamResult {
  blob: Blob;
  frameCount: number;
  /** Largest |sample| of the float input (pre-quantization), for clip / silence reporting. */
  peak: number;
}

/**
 * Streaming stereo WAV encoder. Push float blocks as they render; `finish()` builds the header
 * and returns the file as a Blob. Only the encoded integer / float bytes are kept.
 */
export class WavStreamEncoder {
  readonly sampleRate: number;
  readonly format: WavSampleFormat;
  private readonly rng: DitherRng | null;
  private readonly loop: WavLoop | undefined;
  private readonly info: WavInfoTags | undefined;
  private readonly parts = new BlobAccumulator();
  private frames = 0;
  private peakValue = 0;
  private finished = false;

  constructor(options: WavEncodeOptions = {}) {
    this.sampleRate = options.sampleRate ?? EXPORT_SAMPLE_RATE;
    this.format = options.format ?? 'pcm16';
    const dither = options.dither ?? true;
    this.rng = dither && this.format !== 'float32' ? new DitherRng(options.ditherSeed ?? DEFAULT_DITHER_SEED) : null;
    this.loop = options.loop;
    this.info = options.info;
  }

  get frameCount(): number {
    return this.frames;
  }

  get byteLength(): number {
    return this.parts.size;
  }

  push(left: Float32Array, right: Float32Array, frames = Math.min(left.length, right.length)): void {
    if (this.finished) throw new Error('WavStreamEncoder: push after finish');
    if (frames <= 0) return;
    let peak = this.peakValue;
    for (let i = 0; i < frames; i++) {
      const l = Math.abs(left[i] ?? 0);
      const r = Math.abs(right[i] ?? 0);
      if (l > peak) peak = l;
      if (r > peak) peak = r;
    }
    this.peakValue = peak;
    const block = encodeBlock(left, right, frames, this.format, this.rng);
    this.parts.push(block);
    this.frames += frames;
  }

  finish(): WavStreamResult {
    if (this.finished) throw new Error('WavStreamEncoder: finish called twice');
    this.finished = true;
    const extraChunks: Uint8Array[] = [];
    const list = buildInfoChunk(this.info);
    if (list) extraChunks.push(list);
    if (this.loop) {
      const endFrame = Math.min(this.loop.endFrame, this.frames);
      if (endFrame > this.loop.startFrame) {
        extraChunks.push(buildSmplChunk({ startFrame: this.loop.startFrame, endFrame }, this.sampleRate));
      }
    }
    const dataBytes = this.parts.size;
    const header = buildWavHeader({
      sampleRate: this.sampleRate,
      format: this.format,
      dataBytes,
      extraChunks,
    });
    return {
      blob: this.parts.toBlob('audio/wav', [header], dataBytes & 1 ? [new Uint8Array(1)] : []),
      frameCount: this.frames,
      peak: this.peakValue,
    };
  }
}

/** Encode stereo float PCM (−1…1) into a WAV blob (16-bit dithered by default). */
export function encodeStereoWav(
  left: Float32Array,
  right: Float32Array,
  options: WavEncodeOptions = {},
): Blob {
  const encoder = new WavStreamEncoder(options);
  encoder.push(left, right);
  return encoder.finish().blob;
}

export function encodeInterleavedStereoWav(
  interleaved: Float32Array,
  options: WavEncodeOptions = {},
): Blob {
  const frameCount = Math.floor(interleaved.length / 2);
  const left = new Float32Array(frameCount);
  const right = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    left[i] = interleaved[i * 2] ?? 0;
    right[i] = interleaved[i * 2 + 1] ?? 0;
  }
  return encodeStereoWav(left, right, { ...options, interleaved: true });
}

/** Bytes a stereo WAV of `frames` frames takes (header not included). */
export function estimateWavDataBytes(frames: number, format: WavSampleFormat): number {
  return frames * 2 * wavBytesPerSample(format);
}

/** Duration of a stereo WAV blob from its sample count. */
export function wavDurationSeconds(
  frameCount: number,
  sampleRate: number = EXPORT_SAMPLE_RATE,
): number {
  return frameCount / sampleRate;
}

/** True when rendered duration is within one 30 fps frame of metadata. */
export function isDurationWithinFrameTolerance(
  renderedSeconds: number,
  metadataSeconds: number,
  frameSeconds: number = EXPORT_FRAME_SECONDS,
): boolean {
  return Math.abs(renderedSeconds - metadataSeconds) <= frameSeconds;
}
