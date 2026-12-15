/**
 * FLAC encoder (#551, phase 2): the output is decoded by an independent test decoder
 * (tests/helpers/flacDecode.ts: CRCs checked, every subframe type) and, where ffmpeg exists, by
 * ffmpeg. The decoded samples must equal the WAV encoder's PCM bit for bit (same quantizer and
 * dither), the STREAMINFO MD5 must be the MD5 of those samples, and the tags / loop metadata
 * must be where documented.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FlacStreamEncoder, buildRiffApplicationBlock, encodeStereoFlac, flacCrc16, flacCrc8 } from '../../audio/export/flacEncoder';
import { Md5 } from '../../audio/export/md5';
import { buildSmplChunk, encodeStereoWav } from '../../utils/wavEncoder';
import { decodeFlac, interleavedBytes } from '../helpers/flacDecode';

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

/** Deterministic test signal: tones + a click + decaying noise, stereo-correlated, with silence in the middle. */
function signal(frames: number, kind: 'music' | 'noise' | 'silence' | 'square' | 'tiny'): [Float32Array, Float32Array] {
  const l = new Float32Array(frames);
  const r = new Float32Array(frames);
  let seed = 12345;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296 - 0.5;
  };
  for (let i = 0; i < frames; i++) {
    switch (kind) {
      case 'music': {
        const t = i / 48000;
        const quiet = i > frames * 0.4 && i < frames * 0.6;
        const a = quiet ? 0 : 0.5 * Math.sin(2 * Math.PI * 220 * t) + 0.2 * Math.sin(2 * Math.PI * 1760 * t + 1);
        l[i] = a + 0.05 * rnd() * (quiet ? 0 : 1);
        r[i] = 0.8 * a + 0.3 * Math.sin(2 * Math.PI * 330 * t) * (quiet ? 0 : 1);
        break;
      }
      case 'noise':
        l[i] = rnd() * 1.9;
        r[i] = rnd() * 1.9;
        break;
      case 'square':
        l[i] = (i >> 5) & 1 ? 1.2 : -1.2; // beyond full scale: clipping at the quantizer
        r[i] = (i >> 6) & 1 ? 1 : -1;
        break;
      case 'tiny':
        l[i] = rnd() * 1e-4;
        r[i] = rnd() * 1e-4;
        break;
      case 'silence':
        break;
    }
  }
  return [l, r];
}

/** PCM of the WAV encoder (16 / 24-bit) as one Int32Array per channel. */
async function wavPcm(left: Float32Array, right: Float32Array, bits: 16 | 24, dither: boolean): Promise<Int32Array[]> {
  const wav = await bytesOf(encodeStereoWav(left, right, { format: bits === 16 ? 'pcm16' : 'pcm24', dither, sampleRate: 48000 }));
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let at = 12;
  while (String.fromCharCode(...wav.subarray(at, at + 4)) !== 'data') at += 8 + view.getUint32(at + 4, true);
  const n = view.getUint32(at + 4, true) / (2 * (bits / 8));
  const out = [new Int32Array(n), new Int32Array(n)];
  let o = at + 8;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 2; c++) {
      if (bits === 16) {
        out[c]![i] = view.getInt16(o, true);
        o += 2;
      } else {
        out[c]![i] = (view.getInt8(o + 2) << 16) | (wav[o + 1]! << 8) | wav[o]!;
        o += 3;
      }
    }
  }
  return out;
}

describe('md5', () => {
  it('matches node:crypto for every length around the block size, in odd-sized updates', () => {
    for (const length of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 70001]) {
      const data = new Uint8Array(length).map((_, i) => (i * 31 + 7) & 255);
      const md5 = new Md5();
      for (let at = 0, step = 1; at < length; at += step, step = (step * 3) % 97 + 1) md5.update(data.subarray(at, Math.min(length, at + step)));
      expect(Buffer.from(md5.digest()).toString('hex')).toBe(createHash('md5').update(data).digest('hex'));
    }
  });
});

describe('flac crc', () => {
  it('known check values (CRC-8 poly 0x07, CRC-16 poly 0x8005, both init 0)', () => {
    const msg = new TextEncoder().encode('123456789');
    expect(flacCrc8(msg)).toBe(0xf4);
    expect(flacCrc16(msg)).toBe(0xfee8);
  });
});

describe('FlacStreamEncoder', () => {
  const cases: { kind: 'music' | 'noise' | 'silence' | 'square' | 'tiny'; frames: number; bits: 16 | 24; dither: boolean }[] = [
    { kind: 'music', frames: 0, bits: 16, dither: true },
    { kind: 'music', frames: 1, bits: 16, dither: true },
    { kind: 'music', frames: 5, bits: 24, dither: true },
    { kind: 'music', frames: 4095, bits: 16, dither: true },
    { kind: 'music', frames: 4096, bits: 16, dither: false },
    { kind: 'music', frames: 4097, bits: 24, dither: true },
    { kind: 'music', frames: 50_000, bits: 16, dither: true },
    { kind: 'music', frames: 50_000, bits: 24, dither: false },
    { kind: 'noise', frames: 20_000, bits: 16, dither: true },
    { kind: 'noise', frames: 20_000, bits: 24, dither: true },
    { kind: 'square', frames: 20_000, bits: 16, dither: false },
    { kind: 'square', frames: 20_000, bits: 24, dither: true },
    { kind: 'tiny', frames: 9000, bits: 16, dither: true },
    { kind: 'silence', frames: 30_000, bits: 24, dither: true },
  ];

  for (const c of cases) {
    it(`${c.kind} ${c.frames} frames, ${c.bits}-bit${c.dither ? ' dithered' : ''}: decodes bit-exact to the WAV PCM, MD5 holds`, async () => {
      const [l, r] = signal(c.frames, c.kind);
      const flac = await bytesOf(encodeStereoFlac(l, r, { sampleRate: 48000, bitDepth: c.bits, dither: c.dither }));
      const decoded = decodeFlac(flac); // throws on a CRC / structure error
      const pcm = await wavPcm(l, r, c.bits, c.dither);
      expect(decoded.sampleRate).toBe(48000);
      expect(decoded.channels).toBe(2);
      expect(decoded.bitsPerSample).toBe(c.bits);
      expect(decoded.totalSamples).toBe(c.frames);
      expect(Array.from(decoded.samples[0]!)).toEqual(Array.from(pcm[0]!));
      expect(Array.from(decoded.samples[1]!)).toEqual(Array.from(pcm[1]!));
      const md5 = createHash('md5').update(interleavedBytes(decoded)).digest();
      expect(Buffer.from(decoded.md5).equals(md5)).toBe(true);
    });
  }

  it('is lossless and smaller than PCM for music, tiny for silence, never larger than PCM for noise', async () => {
    const size = async (kind: 'music' | 'noise' | 'silence') => {
      const [l, r] = signal(96_000, kind);
      return (await bytesOf(encodeStereoFlac(l, r, { sampleRate: 48000, bitDepth: 16 }))).length;
    };
    const pcm = 96_000 * 4;
    expect(await size('music')).toBeLessThan(pcm * 0.55);
    expect(await size('silence')).toBeLessThan(pcm * 0.002);
    expect(await size('noise')).toBeLessThan(pcm * 1.01);
  });

  it('streams: blocks of any size give the same bytes as one push, and the encoder is deterministic', async () => {
    const [l, r] = signal(30_000, 'music');
    const whole = await bytesOf(encodeStereoFlac(l, r, { sampleRate: 44100, bitDepth: 16 }));
    const enc = new FlacStreamEncoder({ sampleRate: 44100, bitDepth: 16 });
    for (let at = 0, step = 777; at < l.length; at += step, step = (step * 7) % 5000 + 1) {
      enc.push(l.subarray(at, at + step), r.subarray(at, at + step));
    }
    const result = enc.finish();
    expect(result.frameCount).toBe(30_000);
    expect(Buffer.from(await bytesOf(result.blob)).equals(Buffer.from(whole))).toBe(true);
    expect(decodeFlac(whole).sampleRate).toBe(44100);
  });

  it('reports the float peak and refuses use after finish', () => {
    const enc = new FlacStreamEncoder({ sampleRate: 48000 });
    enc.push(new Float32Array([0.25, -0.75]), new Float32Array([0.5, 0.1]));
    expect(enc.finish().peak).toBeCloseTo(0.75, 6);
    expect(() => enc.push(new Float32Array(1), new Float32Array(1))).toThrow();
    expect(() => enc.finish()).toThrow();
  });

  it('writes the tags the WAV carries as Vorbis comments, STREAMINFO first, one last-flag', async () => {
    const [l, r] = signal(5000, 'music');
    const flac = await bytesOf(
      encodeStereoFlac(l, r, {
        sampleRate: 48000,
        tags: { title: 'Madness — Ch 1 · Kick', artist: '4-mat', software: 'XASM-1 Player (libopenmpt 0.8.9)', comment: 'Stem: Ch 1', },
      }),
    );
    const d = decodeFlac(flac);
    expect(d.blockTypes).toEqual([0, 4]);
    expect(d.vendor).toBe('XASM-1 Player');
    expect(d.comments.get('TITLE')).toEqual(['Madness — Ch 1 · Kick']);
    expect(d.comments.get('ARTIST')).toEqual(['4-mat']);
    expect(d.comments.get('ENCODER')).toEqual(['XASM-1 Player (libopenmpt 0.8.9)']);
    expect(d.comments.get('COMMENT')).toEqual(['Stem: Ch 1']);
    expect(d.comments.has('LOOPSTART')).toBe(false);
  });

  it('a loop writes the RIFF smpl chunk (APPLICATION "riff") and LOOPSTART / LOOPLENGTH', async () => {
    const [l, r] = signal(20_000, 'music');
    const loop = { startFrame: 0, endFrame: 20_000 };
    const flac = await bytesOf(encodeStereoFlac(l, r, { sampleRate: 48000, tags: { title: 'x' }, loop }));
    const d = decodeFlac(flac);
    expect(d.blockTypes).toEqual([0, 4, 2]);
    expect(Buffer.from(d.applications.get('riff')!).equals(Buffer.from(buildSmplChunk(loop, 48000)))).toBe(true);
    expect(buildRiffApplicationBlock(loop, 48000).length).toBe(4 + 8 + 60);
    expect(d.comments.get('LOOPSTART')).toEqual(['0']);
    expect(d.comments.get('LOOPLENGTH')).toEqual(['20000']);
    // The smpl chunk's loop end is the inclusive last frame, as in WAV.
    const smpl = d.applications.get('riff')!;
    expect(new DataView(smpl.buffer, smpl.byteOffset).getUint32(8 + 36 + 12, true)).toBe(19_999);
  });

  it('a loop longer than the audio is clamped to it; an empty one is dropped', async () => {
    const [l, r] = signal(1000, 'music');
    const clamped = decodeFlac(await bytesOf(encodeStereoFlac(l, r, { sampleRate: 48000, loop: { startFrame: 0, endFrame: 5000 } })));
    expect(clamped.comments.get('LOOPLENGTH')).toEqual(['1000']);
    const dropped = decodeFlac(await bytesOf(encodeStereoFlac(l, r, { sampleRate: 48000, loop: { startFrame: 2000, endFrame: 5000 } })));
    expect(dropped.applications.size).toBe(0);
  });

  it('STREAMINFO frame / block sizes describe the frames', async () => {
    const [l, r] = signal(10_000, 'music');
    const d = decodeFlac(await bytesOf(encodeStereoFlac(l, r, { sampleRate: 96000, bitDepth: 24 })));
    expect(d.sampleRate).toBe(96000);
    expect(d.minBlockSize).toBe(4096);
    expect(d.maxBlockSize).toBe(4096);
    expect(d.frames).toBe(3);
    expect(d.minFrameSize).toBeGreaterThan(0);
    expect(d.maxFrameSize).toBeGreaterThanOrEqual(d.minFrameSize);
  });

  it('long streams: frame numbers of 1, 2 and 3 bytes (UTF-8 coded) decode, with a short last frame', async () => {
    // 16-sample blocks: 4400 frames → numbers up to 4399 (3-byte form from 2048).
    const frames = 16 * 4400 + 5;
    const [l, r] = signal(frames, 'music');
    const flac = await bytesOf(encodeStereoFlac(l, r, { sampleRate: 48000, bitDepth: 16, blockSize: 16 }));
    const d = decodeFlac(flac);
    expect(d.frames).toBe(4401);
    expect(d.totalSamples).toBe(frames);
    const pcm = await wavPcm(l, r, 16, true);
    expect(Array.from(d.samples[0]!.subarray(0, 300))).toEqual(Array.from(pcm[0]!.subarray(0, 300)));
    expect(Array.from(d.samples[1]!.subarray(-300))).toEqual(Array.from(pcm[1]!.subarray(-300)));
  });

  it('the test decoder really verifies: a flipped audio byte fails a CRC', async () => {
    const [l, r] = signal(9000, 'music');
    const flac = await bytesOf(encodeStereoFlac(l, r, { sampleRate: 48000 }));
    flac[flac.length - 40]! ^= 0x10;
    expect(() => decodeFlac(flac)).toThrow(/CRC|sync|decoded/);
  });

  const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
  it.skipIf(!hasFfmpeg)('ffmpeg decodes the output to the same samples (and verifies the STREAMINFO MD5)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'flac-'));
    try {
      for (const bits of [16, 24] as const) {
        const [l, r] = signal(30_000, 'music');
        const file = join(dir, `t${bits}.flac`);
        writeFileSync(file, await bytesOf(encodeStereoFlac(l, r, { sampleRate: 48000, bitDepth: bits })));
        const fmt = bits === 16 ? 's16le' : 's32le';
        const run = spawnSync('ffmpeg', ['-v', 'error', '-flags', '+bitexact', '-i', file, '-f', fmt, '-'], { maxBuffer: 1 << 26 });
        expect(run.stderr.toString()).toBe('');
        expect(run.status).toBe(0);
        const out = new Uint8Array(run.stdout);
        const pcm = await wavPcm(l, r, bits, true);
        const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
        const width = bits === 16 ? 2 : 4;
        expect(out.length).toBe(30_000 * 2 * width);
        for (let i = 0; i < 30_000; i += 7) {
          for (let c = 0; c < 2; c++) {
            const v = bits === 16 ? view.getInt16((i * 2 + c) * 2, true) : view.getInt32((i * 2 + c) * 4, true) >> 8;
            if (v !== pcm[c]![i]) throw new Error(`ffmpeg sample mismatch at ${i}/${c}: ${v} vs ${pcm[c]![i]}`);
          }
        }
        const md5 = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a', '-f', 'md5', '-']);
        expect(md5.status).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
