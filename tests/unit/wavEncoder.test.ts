/** WAV encoder (#551): bit depths, TPDF dither, smpl loops, LIST/INFO tags, RF64, streaming. */
import { describe, expect, it } from 'vitest';
import {
  buildInfoChunk,
  buildSmplChunk,
  buildWavHeader,
  encodeStereoWav,
  EXPORT_SAMPLE_RATE,
  isDurationWithinFrameTolerance,
  RIFF_MAX_BYTES,
  WavStreamEncoder,
  wavDurationSeconds,
  type WavEncodeOptions,
} from '../../utils/wavEncoder';

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

function ascii(bytes: Uint8Array, at: number, n = 4): string {
  return String.fromCharCode(...bytes.subarray(at, at + n));
}

interface Chunk {
  id: string;
  offset: number;
  size: number;
}

/** Walk the RIFF chunk list after the 12-byte header. */
function chunks(bytes: Uint8Array): Chunk[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Chunk[] = [];
  let at = 12;
  while (at + 8 <= bytes.length) {
    const id = ascii(bytes, at);
    const size = view.getUint32(at + 4, true);
    out.push({ id, offset: at + 8, size });
    at += 8 + size + (size & 1);
  }
  return out;
}

function chunk(bytes: Uint8Array, id: string): Chunk {
  const c = chunks(bytes).find((x) => x.id === id);
  if (!c) throw new Error(`no ${id} chunk`);
  return c;
}

function sine(frames: number, amp = 0.5): [Float32Array, Float32Array] {
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    left[i] = Math.sin((i / 64) * Math.PI * 2) * amp;
    right[i] = Math.cos((i / 64) * Math.PI * 2) * amp;
  }
  return [left, right];
}

async function encode(left: Float32Array, right: Float32Array, options: WavEncodeOptions) {
  return bytesOf(encodeStereoWav(left, right, options));
}

describe('wavEncoder: formats', () => {
  it('16-bit: canonical 44-byte header, PCM format tag, sizes', async () => {
    const [l, r] = sine(128);
    const blob = encodeStereoWav(l, r);
    expect(blob.type).toBe('audio/wav');
    expect(blob.size).toBe(44 + 128 * 4);
    const b = await bytesOf(blob);
    const v = new DataView(b.buffer);
    expect(ascii(b, 0)).toBe('RIFF');
    expect(v.getUint32(4, true)).toBe(b.length - 8);
    expect(ascii(b, 8)).toBe('WAVE');
    const fmt = chunk(b, 'fmt ');
    expect(fmt.size).toBe(16);
    expect(v.getUint16(fmt.offset, true)).toBe(1); // PCM
    expect(v.getUint16(fmt.offset + 2, true)).toBe(2);
    expect(v.getUint32(fmt.offset + 4, true)).toBe(EXPORT_SAMPLE_RATE);
    expect(v.getUint32(fmt.offset + 8, true)).toBe(EXPORT_SAMPLE_RATE * 4);
    expect(v.getUint16(fmt.offset + 12, true)).toBe(4);
    expect(v.getUint16(fmt.offset + 14, true)).toBe(16);
    expect(chunk(b, 'data').size).toBe(128 * 4);
  });

  it('24-bit: block align 6, little-endian byte-packed samples', async () => {
    const left = new Float32Array([0.5, -0.5, 1, -1]);
    const right = new Float32Array([0.25, 0, 2, -2]);
    const b = await encode(left, right, { format: 'pcm24', dither: false, sampleRate: 44100 });
    const v = new DataView(b.buffer);
    const fmt = chunk(b, 'fmt ');
    expect(v.getUint16(fmt.offset + 12, true)).toBe(6);
    expect(v.getUint16(fmt.offset + 14, true)).toBe(24);
    expect(v.getUint32(fmt.offset + 8, true)).toBe(44100 * 6);
    const data = chunk(b, 'data');
    expect(data.size).toBe(4 * 6);
    const s24 = (i: number) => {
      const at = data.offset + 3 * i;
      return ((b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16)) << 8) >> 8;
    };
    expect([s24(0), s24(1)]).toEqual([4194304, 2097152]);
    expect([s24(2), s24(3)]).toEqual([-4194304, 0]);
    // ±1.0 and beyond clip to the 24-bit range.
    expect([s24(4), s24(5), s24(6), s24(7)]).toEqual([8388607, 8388607, -8388608, -8388608]);
  });

  it('32-bit float: format tag 3 with cbSize, samples bit-exact (no dither)', async () => {
    const [l, r] = sine(1000, 1.5); // > 1.0 survives in float
    const b = await encode(l, r, { format: 'float32', dither: true });
    const v = new DataView(b.buffer);
    const fmt = chunk(b, 'fmt ');
    expect(fmt.size).toBe(18);
    expect(v.getUint16(fmt.offset, true)).toBe(3);
    expect(v.getUint16(fmt.offset + 14, true)).toBe(32);
    expect(v.getUint16(fmt.offset + 16, true)).toBe(0);
    const data = chunk(b, 'data');
    const out = new Float32Array(b.slice(data.offset, data.offset + data.size).buffer);
    for (let i = 0; i < 1000; i++) {
      expect(out[2 * i]).toBe(l[i]);
      expect(out[2 * i + 1]).toBe(r[i]);
    }
  });

  it('16-bit without dither: symmetric scale, rounds, clips', async () => {
    const left = new Float32Array([0.5, -0.5, 1, -1, 1e-6]);
    const right = new Float32Array([0, 0, 3, -3, -1e-6]);
    const b = await encode(left, right, { format: 'pcm16', dither: false });
    const data = chunk(b, 'data');
    const pcm = new Int16Array(b.slice(data.offset, data.offset + data.size).buffer);
    expect(Array.from(pcm)).toEqual([16384, 0, -16384, 0, 32767, 32767, -32768, -32768, 0, 0]);
  });
});

describe('wavEncoder: TPDF dither', () => {
  const frames = 1 << 16;

  function pcm16(b: Uint8Array): Int16Array {
    const data = chunk(b, 'data');
    return new Int16Array(b.slice(data.offset, data.offset + data.size).buffer);
  }

  it('is zero-mean, bounded by ±1 LSB and triangular', async () => {
    // A constant sitting exactly on a code: dither error = output − code.
    const level = 1000 / 32768;
    const left = new Float32Array(frames).fill(level);
    const b = await encode(left, left.slice(), { format: 'pcm16', dither: true });
    const pcm = pcm16(b);
    let sum = 0;
    let worst = 0;
    const counts = new Map<number, number>();
    for (let i = 0; i < pcm.length; i++) {
      const err = pcm[i]! - 1000;
      worst = Math.max(worst, Math.abs(err));
      sum += err;
      counts.set(err, (counts.get(err) ?? 0) + 1);
    }
    expect(worst).toBeLessThanOrEqual(1);
    expect(Math.abs(sum / pcm.length)).toBeLessThan(0.01);
    // TPDF in (−1, 1) rounded: P(0) = 3/4, P(±1) = 1/8 each.
    expect((counts.get(0) ?? 0) / pcm.length).toBeCloseTo(0.75, 1);
    expect((counts.get(1) ?? 0) / pcm.length).toBeCloseTo(0.125, 1);
    expect((counts.get(-1) ?? 0) / pcm.length).toBeCloseTo(0.125, 1);
  });

  it('decorrelates a sub-LSB signal: the average recovers the level truncation loses', async () => {
    const level = 0.3 / 32768; // 0.3 LSB: rounds to 0 without dither
    const left = new Float32Array(frames).fill(level);
    const plain = pcm16(await encode(left, left, { format: 'pcm16', dither: false }));
    const dithered = pcm16(await encode(left, left, { format: 'pcm16', dither: true }));
    expect(plain.every((s) => s === 0)).toBe(true);
    const mean = dithered.reduce((n, s) => n + s, 0) / dithered.length;
    expect(mean).toBeCloseTo(0.3, 1);
  });

  it('is deterministic: the same input encodes to the same bytes', async () => {
    const [l, r] = sine(4096, 0.1);
    const a = await encode(l, r, { format: 'pcm24', dither: true });
    const b = await encode(l, r, { format: 'pcm24', dither: true });
    expect(b).toEqual(a);
    const c = await encode(l, r, { format: 'pcm24', dither: true, ditherSeed: 7 });
    expect(c).not.toEqual(a);
  });

  it('leaves exact digital silence undithered', async () => {
    const silent = new Float32Array(4096);
    const pcm = pcm16(await encode(silent, silent, { format: 'pcm16', dither: true }));
    expect(pcm.every((s) => s === 0)).toBe(true);
  });

  it('streaming in blocks writes the same file as one push', async () => {
    const [l, r] = sine(10_000, 0.7);
    const whole = await encode(l, r, { format: 'pcm16', dither: true });
    const enc = new WavStreamEncoder({ format: 'pcm16', dither: true });
    for (let at = 0; at < 10_000; at += 777) {
      const end = Math.min(10_000, at + 777);
      enc.push(l.subarray(at, end), r.subarray(at, end));
    }
    const result = enc.finish();
    expect(result.frameCount).toBe(10_000);
    expect(result.peak).toBeCloseTo(0.7, 3);
    expect(await bytesOf(result.blob)).toEqual(whole);
  });
});

describe('wavEncoder: smpl loop + LIST/INFO', () => {
  it('writes one forward loop with an inclusive end, before data', async () => {
    const [l, r] = sine(48_000);
    const b = await encode(l, r, { loop: { startFrame: 1200, endFrame: 46_800 } });
    const v = new DataView(b.buffer);
    const ids = chunks(b).map((c) => c.id);
    expect(ids).toEqual(['fmt ', 'smpl', 'data']);
    const smpl = chunk(b, 'smpl');
    expect(smpl.size).toBe(60);
    expect(v.getUint32(smpl.offset + 8, true)).toBe(Math.round(1e9 / EXPORT_SAMPLE_RATE));
    expect(v.getUint32(smpl.offset + 12, true)).toBe(60); // unity note
    expect(v.getUint32(smpl.offset + 28, true)).toBe(1); // one loop
    const loop = smpl.offset + 36;
    expect(v.getUint32(loop + 4, true)).toBe(0); // forward
    expect(v.getUint32(loop + 8, true)).toBe(1200);
    expect(v.getUint32(loop + 12, true)).toBe(46_799);
    expect(v.getUint32(loop + 20, true)).toBe(0); // infinite
    expect(v.getUint32(4, true)).toBe(b.length - 8);
  });

  it('clamps the loop end to the rendered length, and drops an empty loop', async () => {
    const [l, r] = sine(1000);
    const clamped = await encode(l, r, { loop: { startFrame: 10, endFrame: 5000 } });
    const v = new DataView(clamped.buffer);
    expect(v.getUint32(chunk(clamped, 'smpl').offset + 36 + 12, true)).toBe(999);
    const dropped = await encode(l, r, { loop: { startFrame: 2000, endFrame: 5000 } });
    expect(chunks(dropped).map((c) => c.id)).not.toContain('smpl');
    expect(() => buildSmplChunk({ startFrame: 5, endFrame: 5 }, 48000)).toThrow();
  });

  it('LIST/INFO carries the tags NUL-terminated and word-aligned, skipping empty ones', async () => {
    const [l, r] = sine(64);
    const b = await encode(l, r, {
      info: { title: 'Madness', artist: '4-mat', software: 'XASM-1 Player', comment: '' },
    });
    const list = chunk(b, 'LIST');
    expect(ascii(b, list.offset)).toBe('INFO');
    const v = new DataView(b.buffer);
    const tags: Record<string, string> = {};
    let at = list.offset + 4;
    while (at < list.offset + list.size) {
      const id = ascii(b, at);
      const size = v.getUint32(at + 4, true);
      const text = new TextDecoder().decode(b.subarray(at + 8, at + 8 + size));
      expect(text.endsWith('\0')).toBe(true);
      tags[id] = text.slice(0, -1);
      at += 8 + size + (size & 1);
    }
    expect(tags).toEqual({ INAM: 'Madness', IART: '4-mat', ISFT: 'XASM-1 Player' });
    expect(list.size % 2).toBe(0);
    expect(buildInfoChunk({ title: '  ' })).toBeNull();
  });
});

describe('wavEncoder: RF64', () => {
  it('stays RIFF below 4 GiB', () => {
    const h = buildWavHeader({ sampleRate: 48000, format: 'pcm16', dataBytes: 1000 });
    expect(ascii(h, 0)).toBe('RIFF');
    expect(h.length).toBe(44);
  });

  it('switches to RF64 + ds64 when the RIFF size would overflow 32 bits', () => {
    const dataBytes = 5 * 1024 ** 3; // 5 GiB of 32-bit float
    const h = buildWavHeader({ sampleRate: 96000, format: 'float32', dataBytes });
    const v = new DataView(h.buffer);
    expect(ascii(h, 0)).toBe('RF64');
    expect(v.getUint32(4, true)).toBe(RIFF_MAX_BYTES);
    expect(ascii(h, 8)).toBe('WAVE');
    expect(ascii(h, 12)).toBe('ds64');
    expect(v.getUint32(16, true)).toBe(28);
    const riffSize = Number(v.getBigUint64(20, true));
    expect(Number(v.getBigUint64(28, true))).toBe(dataBytes);
    expect(Number(v.getBigUint64(36, true))).toBe(dataBytes / 8);
    // RIFF size = everything after the size field: the header after byte 8 plus the PCM.
    expect(riffSize).toBe(h.length - 8 + dataBytes);
    expect(ascii(h, h.length - 8)).toBe('data');
    expect(v.getUint32(h.length - 4, true)).toBe(RIFF_MAX_BYTES);
  });

  it('switches exactly at the boundary', () => {
    const base = buildWavHeader({ sampleRate: 48000, format: 'pcm16', dataBytes: 0 }).length - 8;
    const fits = RIFF_MAX_BYTES - base;
    const atLimit = buildWavHeader({ sampleRate: 48000, format: 'pcm16', dataBytes: fits - (fits & 1) });
    expect(ascii(atLimit, 0)).toBe('RIFF');
    const over = buildWavHeader({ sampleRate: 48000, format: 'pcm16', dataBytes: fits + 2 });
    expect(ascii(over, 0)).toBe('RF64');
  });
});

describe('wavEncoder: helpers', () => {
  it('computes duration from frame count', () => {
    const seconds = wavDurationSeconds(EXPORT_SAMPLE_RATE, EXPORT_SAMPLE_RATE);
    expect(seconds).toBeCloseTo(1, 6);
  });

  it('passes within one 30fps frame of metadata duration', () => {
    expect(isDurationWithinFrameTolerance(120.0, 120.0 + 1 / 60)).toBe(true);
    expect(isDurationWithinFrameTolerance(120.0, 120.0 + 1 / 20)).toBe(false);
  });
});
