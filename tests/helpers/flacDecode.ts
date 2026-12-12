/**
 * Test-only FLAC decoder (#551): an implementation independent of the encoder, written from the
 * format spec (RFC 9639). Handles every subframe type (constant, verbatim, fixed, LPC), all
 * channel assignments, CRC-8 / CRC-16 checks and the metadata blocks, so it can read the
 * encoder's output *and* files from libFLAC / ffmpeg. Slow and allocation-happy on purpose.
 */

export interface DecodedFlac {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  totalSamples: number;
  md5: Uint8Array;
  /** One Int32Array per channel. */
  samples: Int32Array[];
  vendor: string;
  comments: Map<string, string[]>;
  /** APPLICATION blocks by 4-char id. */
  applications: Map<string, Uint8Array>;
  /** Metadata block types in file order (0 = STREAMINFO …). */
  blockTypes: number[];
  frames: number;
  minBlockSize: number;
  maxBlockSize: number;
  minFrameSize: number;
  maxFrameSize: number;
}

class Bits {
  pos = 0; // bit position
  constructor(readonly bytes: Uint8Array) {}
  bit(): number {
    const b = (this.bytes[this.pos >> 3]! >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return b;
  }
  uint(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + this.bit();
    return v;
  }
  int(n: number): number {
    const v = this.uint(n);
    return v >= 2 ** (n - 1) ? v - 2 ** n : v;
  }
  unary(): number {
    let q = 0;
    while (this.bit() === 0) q++;
    return q;
  }
  align(): void {
    this.pos = (this.pos + 7) & ~7;
  }
}

function crc8(bytes: Uint8Array): number {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
  }
  return crc;
}

function crc16(bytes: Uint8Array): number {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

const FIXED: number[][] = [[], [1], [2, -1], [3, -3, 1], [4, -6, 4, -1]];

function readResidual(r: Bits, blockSize: number, order: number, out: number[]): void {
  const method = r.uint(2);
  if (method > 1) throw new Error(`bad residual coding method ${method}`);
  const partitionOrder = r.uint(4);
  const partitions = 1 << partitionOrder;
  const paramBits = method === 0 ? 4 : 5;
  const escape = method === 0 ? 15 : 31;
  for (let p = 0; p < partitions; p++) {
    const param = r.uint(paramBits);
    const count = p === 0 ? (blockSize >> partitionOrder) - order : blockSize >> partitionOrder;
    if (param === escape) {
      const bits = r.uint(5);
      for (let i = 0; i < count; i++) out.push(bits === 0 ? 0 : r.int(bits));
      continue;
    }
    for (let i = 0; i < count; i++) {
      const q = r.unary();
      const low = param === 0 ? 0 : r.uint(param);
      const u = q * 2 ** param + low;
      out.push(u % 2 === 0 ? u / 2 : -(u + 1) / 2);
    }
  }
}

function readSubframe(r: Bits, blockSize: number, bps: number): number[] {
  if (r.bit() !== 0) throw new Error('subframe padding bit set');
  const type = r.uint(6);
  let wasted = 0;
  if (r.bit()) {
    wasted = 1;
    while (r.bit() === 0) wasted++;
  }
  const bits = bps - wasted;
  const out: number[] = [];
  if (type === 0) {
    const v = r.int(bits);
    for (let i = 0; i < blockSize; i++) out.push(v);
  } else if (type === 1) {
    for (let i = 0; i < blockSize; i++) out.push(r.int(bits));
  } else if (type >= 8 && type <= 12) {
    const order = type - 8;
    for (let i = 0; i < order; i++) out.push(r.int(bits));
    const res: number[] = [];
    readResidual(r, blockSize, order, res);
    const coef = FIXED[order]!;
    for (let i = 0; i < res.length; i++) {
      let pred = 0;
      for (let j = 0; j < order; j++) pred += coef[j]! * out[out.length - 1 - j]!;
      out.push(pred + res[i]!);
    }
  } else if (type >= 32) {
    const order = type - 31;
    for (let i = 0; i < order; i++) out.push(r.int(bits));
    const precision = r.uint(4) + 1;
    const shift = r.int(5);
    const coefs: number[] = [];
    for (let i = 0; i < order; i++) coefs.push(r.int(precision));
    const res: number[] = [];
    readResidual(r, blockSize, order, res);
    for (let i = 0; i < res.length; i++) {
      let pred = 0;
      for (let j = 0; j < order; j++) pred += coefs[j]! * out[out.length - 1 - j]!;
      out.push(Math.floor(pred / 2 ** shift) + res[i]!);
    }
  } else {
    throw new Error(`reserved subframe type ${type}`);
  }
  if (wasted) for (let i = 0; i < out.length; i++) out[i] = out[i]! * 2 ** wasted;
  return out;
}

const BLOCK_SIZES = [0, 192, 576, 1152, 2304, 4608, 0, 0, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768];
const RATES = [0, 88200, 176400, 192000, 8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000];
const DEPTHS = [0, 8, 12, 0, 16, 20, 24, 32];

export function decodeFlac(bytes: Uint8Array): DecodedFlac {
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'fLaC') throw new Error('missing fLaC marker');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const out: DecodedFlac = {
    sampleRate: 0,
    channels: 0,
    bitsPerSample: 0,
    totalSamples: 0,
    md5: new Uint8Array(16),
    samples: [],
    vendor: '',
    comments: new Map(),
    applications: new Map(),
    blockTypes: [],
    frames: 0,
    minBlockSize: 0,
    maxBlockSize: 0,
    minFrameSize: 0,
    maxFrameSize: 0,
  };
  for (let last = false; !last; ) {
    const head = bytes[at]!;
    last = (head & 0x80) !== 0;
    const type = head & 0x7f;
    const length = (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!;
    const body = bytes.subarray(at + 4, at + 4 + length);
    out.blockTypes.push(type);
    if (type === 0) {
      const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
      out.minBlockSize = v.getUint16(0);
      out.maxBlockSize = v.getUint16(2);
      out.minFrameSize = (body[4]! << 16) | (body[5]! << 8) | body[6]!;
      out.maxFrameSize = (body[7]! << 16) | (body[8]! << 8) | body[9]!;
      const packed = v.getUint32(10);
      out.sampleRate = packed >>> 12;
      out.channels = ((packed >>> 9) & 7) + 1;
      out.bitsPerSample = ((packed >>> 4) & 31) + 1;
      out.totalSamples = (packed & 15) * 2 ** 32 + v.getUint32(14);
      out.md5 = body.slice(18, 34);
    } else if (type === 4) {
      const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
      const td = new TextDecoder();
      let p = 0;
      const vl = v.getUint32(p, true);
      out.vendor = td.decode(body.subarray(p + 4, p + 4 + vl));
      p += 4 + vl;
      const n = v.getUint32(p, true);
      p += 4;
      for (let i = 0; i < n; i++) {
        const l = v.getUint32(p, true);
        const text = td.decode(body.subarray(p + 4, p + 4 + l));
        p += 4 + l;
        const eq = text.indexOf('=');
        const key = text.slice(0, eq).toUpperCase();
        out.comments.set(key, [...(out.comments.get(key) ?? []), text.slice(eq + 1)]);
      }
    } else if (type === 2) {
      out.applications.set(String.fromCharCode(...body.subarray(0, 4)), body.slice(4));
    }
    at += 4 + length;
  }

  out.samples = Array.from({ length: out.channels }, () => new Int32Array(out.totalSamples));
  let produced = 0;
  while (at < bytes.length) {
    const frameStart = at;
    const r = new Bits(bytes);
    r.pos = at * 8;
    if (r.uint(14) !== 0b11111111111110) throw new Error(`bad frame sync at byte ${at}`);
    r.bit();
    const strategy = r.bit();
    const bsCode = r.uint(4);
    const rateCode = r.uint(4);
    const chCode = r.uint(4);
    const depthCode = r.uint(3);
    r.bit();
    // UTF-8-coded frame / sample number
    const first = r.uint(8);
    let extra = 0;
    if (first >= 0x80) while (first & (0x80 >> (extra + 1)) && extra < 6) extra++;
    let num = extra === 0 ? first : first & (0x7f >> (extra + 1));
    for (let i = 0; i < extra; i++) num = num * 64 + (r.uint(8) & 0x3f);
    let blockSize = BLOCK_SIZES[bsCode]!;
    if (bsCode === 6) blockSize = r.uint(8) + 1;
    if (bsCode === 7) blockSize = r.uint(16) + 1;
    if (rateCode === 12) r.uint(8);
    if (rateCode === 13 || rateCode === 14) r.uint(16);
    const hdrEnd = r.pos >> 3;
    const headerCrc = r.uint(8);
    if (crc8(bytes.subarray(frameStart, hdrEnd)) !== headerCrc) throw new Error(`header CRC-8 mismatch, frame ${out.frames}`);
    if (strategy === 0 && num !== out.frames) throw new Error(`frame number ${num} != ${out.frames}`);
    if (rateCode !== 0 && RATES[rateCode] !== out.sampleRate) throw new Error('frame rate differs from STREAMINFO');
    const bps = depthCode === 0 ? out.bitsPerSample : DEPTHS[depthCode]!;
    if (bps !== out.bitsPerSample) throw new Error('frame depth differs from STREAMINFO');

    const channels: number[][] = [];
    if (chCode < 8) {
      for (let c = 0; c <= chCode; c++) channels.push(readSubframe(r, blockSize, bps));
    } else if (chCode === 8) {
      const l = readSubframe(r, blockSize, bps);
      const s = readSubframe(r, blockSize, bps + 1);
      channels.push(l, l.map((v, i) => v - s[i]!));
    } else if (chCode === 9) {
      const s = readSubframe(r, blockSize, bps + 1);
      const rr = readSubframe(r, blockSize, bps);
      channels.push(s.map((v, i) => v + rr[i]!), rr);
    } else if (chCode === 10) {
      const m = readSubframe(r, blockSize, bps);
      const s = readSubframe(r, blockSize, bps + 1);
      const L: number[] = [];
      const R: number[] = [];
      for (let i = 0; i < blockSize; i++) {
        const mid = m[i]! * 2 + (s[i]! & 1);
        L.push((mid + s[i]!) / 2);
        R.push((mid - s[i]!) / 2);
      }
      channels.push(L, R);
    } else {
      throw new Error(`reserved channel assignment ${chCode}`);
    }
    r.align();
    const frameEnd = r.pos >> 3;
    const footer = r.uint(16);
    if (crc16(bytes.subarray(frameStart, frameEnd)) !== footer) throw new Error(`frame CRC-16 mismatch, frame ${out.frames}`);
    for (let c = 0; c < out.channels; c++) out.samples[c]!.set(channels[c]!, produced);
    produced += blockSize;
    at = frameEnd + 2;
    out.frames++;
    void view;
  }
  if (produced !== out.totalSamples) throw new Error(`decoded ${produced} samples, STREAMINFO says ${out.totalSamples}`);
  return out;
}

/** Interleaved little-endian bytes of the decoded samples, as the STREAMINFO MD5 covers them. */
export function interleavedBytes(decoded: DecodedFlac): Uint8Array {
  const per = decoded.bitsPerSample / 8;
  const out = new Uint8Array(decoded.totalSamples * decoded.channels * per);
  let o = 0;
  for (let i = 0; i < decoded.totalSamples; i++) {
    for (let c = 0; c < decoded.channels; c++) {
      const v = decoded.samples[c]![i]!;
      for (let b = 0; b < per; b++) out[o++] = (v >> (8 * b)) & 255;
    }
  }
  return out;
}
