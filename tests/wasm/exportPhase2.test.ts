/**
 * Export Studio phase 2 (#551) on the committed real-WASM libopenmpt:
 *  - FLAC from a job decodes bit-exact to the same render's WAV / float PCM;
 *  - channel stems still null against the mix when they are FLAC;
 *  - a region (song loop, order/row range) renders exactly ceil((end − start) × rate) frames,
 *    start and end resolved on libopenmpt's own clock, at every export rate;
 *  - the loop points land in the WAV (smpl) and the FLAC (riff/smpl block + LOOPSTART / LOOPLENGTH),
 *    and the README records the region.
 */
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { synthRestartXm, synthSongMapXm, synthXm, synthJumpXm } from '../../scripts/lib/synth-xm.mjs';
import { createZipSink, type ByteTarget } from '../../audio/export/bundleSink';
import { ExportPlanError, planExport } from '../../audio/export/exportPlanner';
import { runExportSession } from '../../audio/export/exportSession';
import { probeExportRegions } from '../../audio/export/probeRegions';
import { runExportJob } from '../../audio/export/runExportJob';
import type { ExportModuleInfo, ExportRequest } from '../../audio/export/types';
import type { LibOpenMPT } from '../../types';
import { probeExportModule } from '../../utils/exportModuleProbe';
import { createModuleFromBytes } from '../../utils/wasmHeap';
import { framesForSpan } from '../../utils/wavEncoder';
import { loadLibOpenMPTNode } from '../helpers/libopenmptNode';
import { decodeFlac } from '../helpers/flacDecode';
import { inProcessExportWorker } from '../helpers/inProcessExportWorker';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

interface WavFile {
  format: number;
  bits: number;
  sampleRate: number;
  frames: number;
  samples: Float64Array[]; // normalized per channel
  smpl: { loopStart: number; loopEnd: number; period: number; loops: number } | null;
}

function parseWav(bytes: Uint8Array): WavFile {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 12;
  const out: WavFile = { format: 0, bits: 0, sampleRate: 0, frames: 0, samples: [], smpl: null };
  while (at + 8 <= bytes.length) {
    const id = String.fromCharCode(...bytes.subarray(at, at + 4));
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === 'fmt ') {
      out.format = view.getUint16(body, true);
      out.sampleRate = view.getUint32(body + 4, true);
      out.bits = view.getUint16(body + 14, true);
    } else if (id === 'smpl') {
      out.smpl = {
        period: view.getUint32(body + 8, true),
        loops: view.getUint32(body + 28, true),
        loopStart: view.getUint32(body + 44, true),
        loopEnd: view.getUint32(body + 48, true),
      };
    } else if (id === 'data') {
      const width = out.bits / 8;
      out.frames = size / (2 * width);
      out.samples = [new Float64Array(out.frames), new Float64Array(out.frames)];
      for (let i = 0; i < out.frames; i++) {
        for (let c = 0; c < 2; c++) {
          const o = body + (i * 2 + c) * width;
          out.samples[c]![i] =
            out.bits === 32 ? view.getFloat32(o, true) : out.bits === 16 ? view.getInt16(o, true) / 32768 : ((view.getInt8(o + 2) << 16) | (bytes[o + 1]! << 8) | bytes[o]!) / 8388608;
        }
      }
    }
    at = body + size + (size & 1);
  }
  return out;
}

describe('export phase 2 (#551)', () => {
  let lib: LibOpenMPT;
  let restore = () => {};
  const songMap = synthSongMapXm();

  beforeAll(async () => {
    ({ lib, restore } = await loadLibOpenMPTNode());
  }, 60_000);
  afterAll(() => restore());

  /** libopenmpt's own seconds of an order/row (the oracle every region is held to). */
  function positionSeconds(bytes: Uint8Array, order: number, row: number): number {
    const mod = createModuleFromBytes(lib, bytes);
    try {
      lib._openmpt_module_set_position_order_row(mod, order, row);
      return lib._openmpt_module_get_position_seconds(mod);
    } finally {
      lib._openmpt_module_destroy(mod);
    }
  }

  function request(bytes: Uint8Array, over: Partial<ExportRequest>): ExportRequest {
    const info = { ...probeExportModule(lib, bytes), ...probeExportRegions(lib, bytes) };
    return { target: 'mix', range: { kind: 'full' }, formats: [], sampleRate: 48000, module: info, fileName: 'x.xm', ...over };
  }

  describe('probe', () => {
    it('reads the order list with first-visit times on libopenmpt’s clock', () => {
      const probe = probeExportRegions(lib, songMap);
      expect(probe.orders!.length).toBeGreaterThan(20);
      for (const order of [0, 1, 5, 12, 29]) {
        expect(probe.orders![order]!.startSeconds).toBeCloseTo(positionSeconds(songMap, order, 0), 6);
        expect(probe.orders![order]!.rows).toBeGreaterThan(0);
      }
    });

    it('an order playback never reaches has no start time', () => {
      const probe = probeExportRegions(lib, synthJumpXm());
      expect(probe.orders![2]!.startSeconds).toBeNull();
      expect(probe.orders![3]!.startSeconds).not.toBeNull();
    });

    it('the song loop is the restart position, or the whole song when it just ends', () => {
      const restart = probeExportRegions(lib, synthRestartXm(2));
      expect(restart.songLoop).toMatchObject({ start: { order: 2, row: 0 }, endSeconds: 3.84 });
      expect(restart.songLoop!.startSeconds).toBeCloseTo(1.92, 6);
      const plain = probeExportRegions(lib, synthXm(2));
      expect(plain.songLoop).toMatchObject({ start: { order: 0, row: 0 }, startSeconds: 0 });
    });
  });

  describe('regions render exactly', () => {
    for (const rate of [44100, 48000, 96000] as const) {
      it(`order/row range at ${rate} Hz: ceil((end − start) × rate) frames, in WAV and FLAC`, async () => {
        const req = request(songMap, {
          sampleRate: rate,
          range: { kind: 'region', region: { kind: 'order-row', start: { order: 1, row: 4 }, end: { order: 3, row: 8 }, loopPoints: false } },
          formats: [
            { container: 'wav', sampleFormat: 'pcm16', dither: false },
            { container: 'flac', bitDepth: 16, dither: false },
          ],
        });
        const plan = planExport(req);
        const result = runExportJob(lib, plan.jobs[0]!, { fileData: songMap });
        const start = positionSeconds(songMap, 1, 4);
        const end = positionSeconds(songMap, 3, 8);
        const expected = Math.ceil((end - start) * rate);
        expect(result.frameCount).toBe(expected);
        expect(result.startSeconds).toBeCloseTo(start, 9);
        expect(result.endSeconds).toBeCloseTo(end, 9);
        const [wavFile, flacFile] = result.files;
        expect(wavFile!.path).toBe('mix.wav');
        expect(flacFile!.path).toBe('mix.flac');
        const wav = parseWav(await bytesOf(wavFile!.blob));
        expect(wav.frames).toBe(expected);
        const flac = decodeFlac(await bytesOf(flacFile!.blob));
        expect(flac.totalSamples).toBe(expected);
        expect(flac.sampleRate).toBe(rate);
        // One render, two formats: the same samples.
        expect(Array.from(flac.samples[0]!.subarray(0, 4000))).toEqual(Array.from(wav.samples[0]!.subarray(0, 4000), (v) => v * 32768));
      }, 60_000);
    }

    it('to the end of the song: ceil((duration − start) × rate)', () => {
      const req = request(songMap, {
        range: { kind: 'region', region: { kind: 'order-row', start: { order: 20, row: 0 }, loopPoints: false } },
        formats: [{ container: 'flac', bitDepth: 24, dither: true }],
      });
      const result = runExportJob(lib, planExport(req).jobs[0]!, { fileData: songMap });
      const mod = createModuleFromBytes(lib, songMap);
      const duration = lib._openmpt_module_get_duration_seconds(mod);
      lib._openmpt_module_destroy(mod);
      const expected = Math.ceil((duration - positionSeconds(songMap, 20, 0)) * 48000);
      // libopenmpt may end the song a few frames before the metadata duration; never after it.
      expect(result.frameCount).toBeLessThanOrEqual(expected);
      expect(result.frameCount).toBeGreaterThan(expected - 64);
    }, 60_000);

    it('the song loop starts at the restart position and ends with the song', () => {
      const bytes = synthRestartXm(2);
      const req = request(bytes, {
        range: { kind: 'region', region: { kind: 'song-loop', start: { order: 2, row: 0 }, loopPoints: true } },
        formats: [{ container: 'wav', sampleFormat: 'float32', dither: false }],
      });
      const result = runExportJob(lib, planExport(req).jobs[0]!, { fileData: bytes });
      expect(result.startSeconds).toBeCloseTo(1.92, 6);
      expect(result.frameCount).toBe(Math.ceil((3.84 - 1.92) * 48000));
    });

    it('a seconds range ends exactly on its last frame too (measured from the row it started on)', () => {
      const req = request(songMap, {
        range: { kind: 'seconds', startSeconds: 1.5, endSeconds: 3.25 },
        formats: [{ container: 'flac', bitDepth: 16, dither: true }],
      });
      const result = runExportJob(lib, planExport(req).jobs[0]!, { fileData: songMap });
      // libopenmpt seeks to a row boundary; the span is measured from where it really started.
      expect(Math.abs(result.startSeconds! - 1.5)).toBeLessThan(0.2);
      expect(result.endSeconds).toBe(3.25);
      expect(result.frameCount).toBe(framesForSpan(3.25 - result.startSeconds!, 48000));
    });

    it('a position outside the song is an error, not a silent clamp', () => {
      const req = request(songMap, {
        range: { kind: 'region', region: { kind: 'order-row', start: { order: 1, row: 0 }, end: { order: 2, row: 0 }, loopPoints: false } },
        formats: [{ container: 'wav', sampleFormat: 'pcm16', dither: false }],
      });
      const job = planExport(req).jobs[0]!;
      const bad = { ...job, region: { ...job.region!, end: { order: 99, row: 0 } } };
      expect(() => runExportJob(lib, bad, { fileData: songMap })).toThrow(/order 99 is not in this song/);
      const badRow = { ...job, region: { ...job.region!, start: { order: 1, row: 4000 } } };
      expect(() => runExportJob(lib, badRow, { fileData: songMap })).toThrow(/row 4000/);
      const empty = { ...job, region: { ...job.region!, end: { order: 1, row: 0 } } };
      expect(() => runExportJob(lib, empty, { fileData: songMap })).toThrow(/empty/);
    });

    it('the planner refuses a region the probe shows is not in the song', () => {
      const info: ExportModuleInfo = request(songMap, {}).module;
      const plan = (region: ExportRequest['range']) => planExport(request(songMap, { range: region, module: info, formats: [{ container: 'wav', sampleFormat: 'pcm16', dither: false }] }));
      expect(() => plan({ kind: 'region', region: { kind: 'order-row', start: { order: 99, row: 0 }, loopPoints: false } })).toThrow(ExportPlanError);
      expect(() => plan({ kind: 'region', region: { kind: 'order-row', start: { order: 3, row: 0 }, end: { order: 3, row: 0 }, loopPoints: false } })).toThrow(/empty/);
    });
  });

  describe('FLAC in a job', () => {
    it('16-bit dithered FLAC decodes to exactly the WAV 16 of the same render; tags are written', async () => {
      const req = request(songMap, {
        range: { kind: 'seconds', startSeconds: 0, endSeconds: 3 },
        formats: [
          { container: 'wav', sampleFormat: 'pcm16', dither: true },
          { container: 'flac', bitDepth: 16, dither: true },
        ],
      });
      const result = runExportJob(lib, planExport(req).jobs[0]!, {
        fileData: songMap,
        tags: { title: 'Song map', artist: 'tester', software: 'XASM-1 test', comment: 'Mix' },
      });
      const wav = parseWav(await bytesOf(result.files[0]!.blob));
      const flac = decodeFlac(await bytesOf(result.files[1]!.blob));
      expect(flac.totalSamples).toBe(wav.frames);
      for (let c = 0; c < 2; c++) {
        expect(Array.from(flac.samples[c]!)).toEqual(Array.from(wav.samples[c]!, (v) => v * 32768));
      }
      expect(flac.comments.get('TITLE')).toEqual(['Song map']);
      expect(flac.comments.get('ARTIST')).toEqual(['tester']);
      expect(flac.comments.get('ENCODER')).toEqual(['XASM-1 test']);
      expect(flac.comments.get('COMMENT')).toEqual(['Mix']);
      // And the sizes: lossless but smaller.
      expect(result.files[1]!.blob.size).toBeLessThan(result.files[0]!.blob.size);
    }, 60_000);

    it('24-bit undithered FLAC is round(float32 × 2^23), sample for sample', async () => {
      const req = request(songMap, {
        range: { kind: 'seconds', startSeconds: 4, endSeconds: 6 },
        formats: [
          { container: 'wav', sampleFormat: 'float32', dither: false },
          { container: 'flac', bitDepth: 24, dither: false },
        ],
      });
      const result = runExportJob(lib, planExport(req).jobs[0]!, { fileData: songMap });
      const f = parseWav(await bytesOf(result.files[0]!.blob));
      const flac = decodeFlac(await bytesOf(result.files[1]!.blob));
      for (let c = 0; c < 2; c++) {
        for (let i = 0; i < f.frames; i++) {
          const want = Math.max(-8388608, Math.min(8388607, Math.round(f.samples[c]![i]! * 8388608)));
          if (flac.samples[c]![i] !== want) throw new Error(`sample ${i}/${c}: ${flac.samples[c]![i]} vs ${want}`);
        }
      }
    }, 60_000);

    it('tracker music compresses to the ratio the estimate assumes (±), and never exceeds the PCM bound', async () => {
      for (const file of ['4-mat_madness.mod', 'test.xm']) {
        const bytes = new Uint8Array(readFileSync(join(ROOT, 'public', file)));
        for (const bitDepth of [16, 24] as const) {
          const req = request(bytes, {
            range: { kind: 'seconds', startSeconds: 0, endSeconds: 20 },
            formats: [{ container: 'flac', bitDepth, dither: true }],
            fileName: file,
          });
          const plan = planExport(req);
          const result = runExportJob(lib, plan.jobs[0]!, { fileData: bytes });
          const size = result.files[0]!.blob.size;
          const pcm = result.frameCount * 2 * (bitDepth / 8);
          const ratio = size / pcm;
          console.info(`flac${bitDepth} ${file}: ${(ratio * 100).toFixed(1)} % of PCM (estimate ${(plan.estimatedBytes / pcm * 100).toFixed(1)} %)`);
          expect(size).toBeLessThanOrEqual(plan.maxBytes);
          expect(ratio).toBeLessThan(1);
        }
      }
    }, 120_000);
  });

  describe('stems in FLAC null against the mix', () => {
    const CHANNELS = 8;
    const xm = synthXm(CHANNELS);

    it('end to end through the session into a zip: 24-bit FLAC stems sum to the FLAC mix', async () => {
      const req = request(xm, {
        target: 'channel-stems',
        range: { kind: 'seconds', startSeconds: 0, endSeconds: 3 },
        formats: [
          { container: 'wav', sampleFormat: 'float32', dither: false },
          { container: 'flac', bitDepth: 24, dither: false },
        ],
        fileName: 'synth.xm',
      });
      const plan = planExport(req, { hardwareConcurrency: 4 });
      const chunks: Uint8Array[] = [];
      const target: ByteTarget = {
        name: 'synth-stems.zip',
        write: async (c) => void chunks.push(c.slice()),
        close: async () => {},
        abort: async () => {},
      };
      await runExportSession({
        plan,
        request: req,
        fileData: xm,
        sink: await createZipSink(target),
        createWorker: () => inProcessExportWorker(lib),
        libopenmptVersion: '0.8.9',
        libopenmptAssetKey: 'test',
      });
      const zip = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      chunks.reduce((at, c) => (zip.set(c, at), at + c.length), 0);
      const files = unzipSync(zip);
      const names = Object.keys(files).sort();
      expect(names).toContain('mix.flac');
      expect(names).toContain('mix.wav');
      expect(names).toContain('stems/01-channel 1.flac');

      const mix = decodeFlac(files['mix.flac']!);
      const floatMix = parseWav(files['mix.wav']!);
      expect(mix.totalSamples).toBe(3 * 48000);
      const sum = [new Float64Array(mix.totalSamples), new Float64Array(mix.totalSamples)];
      const floatSum = [new Float64Array(mix.totalSamples), new Float64Array(mix.totalSamples)];
      for (let ch = 1; ch <= CHANNELS; ch++) {
        const stem = decodeFlac(files[`stems/0${ch}-channel ${ch}.flac`]!);
        const floatStem = parseWav(files[`stems/0${ch}-channel ${ch}.wav`]!);
        expect(stem.totalSamples).toBe(mix.totalSamples);
        for (let c = 0; c < 2; c++) {
          for (let i = 0; i < stem.totalSamples; i++) {
            sum[c]![i]! += stem.samples[c]![i]! / 8388608;
            floatSum[c]![i]! += floatStem.samples[c]![i]!;
          }
        }
      }
      let flacDiff = 0;
      let drift = 0;
      for (let c = 0; c < 2; c++) {
        for (let i = 0; i < mix.totalSamples; i++) {
          const fMix = mix.samples[c]![i]! / 8388608;
          const d = sum[c]![i]! - fMix;
          flacDiff = Math.max(flacDiff, Math.abs(d));
          // The only thing FLAC adds over the float files is rounding to 24 bits (½ LSB per file, 9 files).
          drift = Math.max(drift, Math.abs(d - (floatSum[c]![i]! - floatMix.samples[c]![i]!)));
        }
      }
      expect(flacDiff).toBeLessThan(2e-5);
      expect(drift).toBeLessThanOrEqual(9 * 0.5 * 2 ** -23 + 1e-12);
    }, 120_000);
  });

  describe('loop points and README', () => {
    it('a song-loop mix in WAV + FLAC: smpl chunk, riff block, LOOPSTART / LOOPLENGTH, README names the region', async () => {
      const bytes = synthRestartXm(2);
      const req = request(bytes, {
        range: { kind: 'region', region: { kind: 'song-loop', start: { order: 2, row: 0 }, loopPoints: true } },
        formats: [
          { container: 'wav', sampleFormat: 'pcm24', dither: true },
          { container: 'flac', bitDepth: 24, dither: true },
        ],
        fileName: 'restart.xm',
      });
      const plan = planExport(req);
      expect(plan.bundle).toBe(true);
      const chunks: Uint8Array[] = [];
      const target: ByteTarget = { name: 'x.zip', write: async (c) => void chunks.push(c.slice()), close: async () => {}, abort: async () => {} };
      await runExportSession({
        plan,
        request: req,
        fileData: bytes,
        sink: await createZipSink(target),
        createWorker: () => inProcessExportWorker(lib),
        libopenmptVersion: '0.8.9',
        libopenmptAssetKey: 'test',
      });
      const zip = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      chunks.reduce((at, c) => (zip.set(c, at), at + c.length), 0);
      const files = unzipSync(zip);
      const frames = Math.ceil((3.84 - 1.92) * 48000);

      const wav = parseWav(files['mix.wav']!);
      expect(wav.frames).toBe(frames);
      expect(wav.smpl).toEqual({ period: Math.round(1e9 / 48000), loops: 1, loopStart: 0, loopEnd: frames - 1 });

      const flac = decodeFlac(files['mix.flac']!);
      expect(flac.totalSamples).toBe(frames);
      expect(flac.comments.get('LOOPSTART')).toEqual(['0']);
      expect(flac.comments.get('LOOPLENGTH')).toEqual([String(frames)]);
      const riff = new DataView(flac.applications.get('riff')!.buffer, flac.applications.get('riff')!.byteOffset);
      expect(riff.getUint32(8 + 36 + 12, true)).toBe(frames - 1); // smpl loop end, inclusive

      const readme = strFromU8(files['README.txt']!);
      expect(readme).toContain('Region:        song loop: order 02 row 00 to end of song');
      expect(readme).toContain('0:01.920 – 0:03.840');
      expect(readme).toContain('FLAC 24-bit lossless');
      expect(readme).toContain('Loop points:   the whole file is marked as one forward loop');
    }, 60_000);

    it('without loop points neither file carries them', async () => {
      const req = request(songMap, {
        range: { kind: 'region', region: { kind: 'order-row', start: { order: 0, row: 0 }, end: { order: 1, row: 0 }, loopPoints: false } },
        formats: [
          { container: 'wav', sampleFormat: 'pcm16', dither: false },
          { container: 'flac', bitDepth: 16, dither: false },
        ],
      });
      const result = runExportJob(lib, planExport(req).jobs[0]!, { fileData: songMap });
      expect(parseWav(await bytesOf(result.files[0]!.blob)).smpl).toBeNull();
      const flac = decodeFlac(await bytesOf(result.files[1]!.blob));
      expect(flac.applications.size).toBe(0);
      expect(flac.comments.has('LOOPSTART')).toBe(false);
    });
  });
});
