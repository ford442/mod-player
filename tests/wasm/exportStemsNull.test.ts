/**
 * #551: the dry channel stems of a module sum to its dry mix. Each stem is the module rendered
 * with every other channel muted through the ext interactive interface (the export's only mute
 * mechanism), on the committed real-WASM libopenmpt, exactly as the export worker does it.
 */
import { unzipSync, strFromU8 } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { synthXm } from '../../scripts/lib/synth-xm.mjs';
import type { ByteTarget } from '../../audio/export/bundleSink';
import { createZipSink } from '../../audio/export/bundleSink';
import type { ExportWorkerLike } from '../../audio/export/exportJobClient';
import { planExport, soloMuteMask } from '../../audio/export/exportPlanner';
import { runExportSession, type ExportJobStatus } from '../../audio/export/exportSession';
import { runExportJob } from '../../audio/export/runExportJob';
import type { ExportJob, ExportRequest } from '../../audio/export/types';
import type { LibOpenMPT } from '../../types';
import { probeExportModule } from '../../utils/exportModuleProbe';
import { openOfflineRender, renderModuleOffline } from '../../utils/offlineRender';
import { loadLibOpenMPTNode } from '../helpers/libopenmptNode';

/** An in-process stand-in for workers/openmpt-export.worker.ts on the test's libopenmpt. */
function inProcessWorker(lib: LibOpenMPT): ExportWorkerLike & { terminated: boolean } {
  const listeners = new Set<(event: MessageEvent) => void>();
  const emit = (data: unknown) => {
    for (const fn of listeners) fn({ data } as MessageEvent);
  };
  return {
    terminated: false,
    addEventListener: (type: string, fn: (event: never) => void) => {
      if (type === 'message') listeners.add(fn as (event: MessageEvent) => void);
    },
    removeEventListener: (type: string, fn: (event: never) => void) => {
      if (type === 'message') listeners.delete(fn as (event: MessageEvent) => void);
    },
    postMessage(message: unknown) {
      const m = message as { type: string; job: ExportJob; fileData: Uint8Array; tags?: { title?: string } };
      setTimeout(() => {
        if (m.type !== 'render-job') return;
        const result = runExportJob(lib, m.job, {
          fileData: m.fileData,
          ...(m.tags ? { tags: m.tags } : {}),
          onProgress: (fraction) => emit({ type: 'job-progress', jobId: m.job.id, fraction }),
        });
        emit({ type: 'job-complete', result });
      }, 0);
    },
    terminate() {
      this.terminated = true;
    },
  } as ExportWorkerLike & { terminated: boolean };
}

function floatWav(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 12;
  while (at + 8 <= bytes.length) {
    const id = String.fromCharCode(...bytes.subarray(at, at + 4));
    const size = view.getUint32(at + 4, true);
    if (id === 'fmt ') expect(view.getUint16(at + 8, true)).toBe(3);
    if (id === 'data') return new Float32Array(bytes.slice(at + 8, at + 8 + size).buffer);
    at += 8 + size + (size & 1);
  }
  throw new Error('no data chunk');
}

const CHANNELS = 8;
const SECONDS = 4;

describe('export stems null against the mix (#551)', () => {
  let lib: LibOpenMPT;
  let restore = () => {};
  const xm = synthXm(CHANNELS);

  beforeAll(async () => {
    ({ lib, restore } = await loadLibOpenMPTNode());
  }, 60_000);

  afterAll(() => restore());

  it('sum of the dry channel stems equals the dry mix within float epsilon', () => {
    const mix = renderModuleOffline(lib, { fileData: xm, loop: false, endSeconds: SECONDS });
    expect(mix.frameCount).toBeGreaterThan(SECONDS * mix.sampleRate * 0.99);
    const sumL = new Float64Array(mix.frameCount);
    const sumR = new Float64Array(mix.frameCount);
    for (let ch = 0; ch < CHANNELS; ch++) {
      const stem = renderModuleOffline(lib, {
        fileData: xm,
        loop: false,
        endSeconds: SECONDS,
        muteMask: soloMuteMask(CHANNELS, ch),
      });
      expect(stem.frameCount).toBe(mix.frameCount);
      let peak = 0;
      for (let i = 0; i < stem.frameCount; i++) {
        sumL[i]! += stem.left[i]!;
        sumR[i]! += stem.right[i]!;
        peak = Math.max(peak, Math.abs(stem.left[i]!));
      }
      // Every voice of the synth XM is audible, so no stem can pass as silence.
      expect(peak).toBeGreaterThan(1e-3);
    }
    let mixPeak = 0;
    let maxDiff = 0;
    for (let i = 0; i < mix.frameCount; i++) {
      mixPeak = Math.max(mixPeak, Math.abs(mix.left[i]!));
      maxDiff = Math.max(maxDiff, Math.abs(sumL[i]! - mix.left[i]!), Math.abs(sumR[i]! - mix.right[i]!));
    }
    expect(mixPeak).toBeGreaterThan(0.05);
    expect(maxDiff).toBeLessThan(2e-5);
  }, 120_000);

  it('end to end: probe → plan → pool → zip; the float stems in the zip null against its mix', async () => {
    const info = probeExportModule(lib, xm);
    expect(info.numChannels).toBe(CHANNELS);
    expect(info.channelNames).toHaveLength(CHANNELS);
    const request: ExportRequest = {
      target: 'channel-stems',
      range: { kind: 'seconds', startSeconds: 0, endSeconds: 3 },
      formats: [
        { container: 'wav', sampleFormat: 'float32', dither: false },
        { container: 'wav', sampleFormat: 'pcm16', dither: true },
      ],
      sampleRate: 48000,
      module: info,
      fileName: 'synth.xm',
      muteMask: [false, false, false, false, false, false, false, true],
    };
    const plan = planExport(request, { hardwareConcurrency: 4 });
    expect(plan.workers).toBe(3);
    const chunks: Uint8Array[] = [];
    const target: ByteTarget = {
      name: 'synth-stems.zip',
      write: async (c) => {
        chunks.push(c.slice());
      },
      close: async () => {},
      abort: async () => {},
    };
    const workers: ReturnType<typeof inProcessWorker>[] = [];
    const statuses = new Map<string, ExportJobStatus[]>();
    const summary = await runExportSession({
      plan,
      request,
      fileData: xm,
      sink: await createZipSink(target),
      createWorker: () => {
        const w = inProcessWorker(lib);
        workers.push(w);
        return w;
      },
      onJobStatus: (id, st) => statuses.set(id, [...(statuses.get(id) ?? []), st]),
      libopenmptVersion: '0.8.9',
      libopenmptAssetKey: 'test',
    });
    expect(workers).toHaveLength(3);
    expect(workers.every((w) => w.terminated)).toBe(true);
    // 1 mix + 7 stems (channel 8 muted), 2 formats each, + README.
    expect(summary.files).toBe(8 * 2 + 1);
    for (const job of plan.jobs) expect(statuses.get(job.id)?.at(-1)?.phase).toBe('done');

    const zipBytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    chunks.reduce((at, c) => (zipBytes.set(c, at), at + c.length), 0);
    const files = unzipSync(zipBytes);
    expect(Object.keys(files).sort()).toEqual(
      [
        'README.txt',
        'mix-16bit.wav',
        'mix-32f.wav',
        ...Array.from({ length: 7 }, (_, i) => [`stems/0${i + 1}-channel ${i + 1}-16bit.wav`, `stems/0${i + 1}-channel ${i + 1}-32f.wav`]).flat(),
      ].sort(),
    );
    const mix = floatWav(files['mix-32f.wav']!);
    expect(mix.length).toBe(2 * 3 * 48000);
    const sum = new Float64Array(mix.length);
    for (let ch = 1; ch <= 7; ch++) {
      const stem = floatWav(files[`stems/0${ch}-channel ${ch}-32f.wav`]!);
      expect(stem.length).toBe(mix.length);
      for (let i = 0; i < stem.length; i++) sum[i]! += stem[i]!;
    }
    let maxDiff = 0;
    for (let i = 0; i < mix.length; i++) maxDiff = Math.max(maxDiff, Math.abs(sum[i]! - mix[i]!));
    expect(maxDiff).toBeLessThan(2e-5);

    const readme = strFromU8(files['README.txt']!);
    expect(readme).toContain('Muted:         channels 8');
    expect(readme).toContain('Range:         0:00.000 – 0:03.000');
  }, 120_000);

  it('the streaming session hands out the same samples as the whole-range render', () => {
    const whole = renderModuleOffline(lib, { fileData: xm, loop: false, endSeconds: 2 });
    const session = openOfflineRender(lib, { fileData: xm, loop: false, endSeconds: 2 });
    const left = new Float32Array(whole.frameCount);
    let at = 0;
    try {
      for (let block = session.read(); block; block = session.read()) {
        expect(block.frames).toBeLessThanOrEqual(session.sampleRate);
        left.set(block.left, at);
        at += block.frames;
      }
    } finally {
      session.close();
    }
    expect(at).toBe(whole.frameCount);
    expect(left).toEqual(whole.left);
  }, 60_000);
});
