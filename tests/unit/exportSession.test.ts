/** Export Studio session (#551): FX mix on the main thread, silent stems, README, failure cleanup. */
import { describe, expect, it } from 'vitest';
import type { BundleSink } from '../../audio/export/bundleSink';
import type { ExportWorkerLike } from '../../audio/export/exportJobClient';
import { planExport } from '../../audio/export/exportPlanner';
import { fxRackSummary, runExportSession } from '../../audio/export/exportSession';
import type { ExportJob, ExportRequest } from '../../audio/export/types';
import { FX_FACTORY_PRESETS } from '../../audio/fx/spec/presets';
import type { FxRackState } from '../../audio/fx/types';

const REQUEST: ExportRequest = {
  target: 'channel-stems',
  range: { kind: 'full' },
  formats: [{ container: 'wav', sampleFormat: 'float32', dither: false }],
  sampleRate: 48000,
  module: { numChannels: 3, channelNames: [], title: 'T', artist: 'A', tracker: '', type: 'xm', durationSeconds: 1 },
  fileName: 't.xm',
  fxOnMix: true,
};

/** Answers a render-job: FX jobs with dry PCM (0.25), stem 2 with silence, other stems with 0.5. */
function fakeWorker(failOn?: string): ExportWorkerLike {
  const listeners = new Set<(event: MessageEvent) => void>();
  const emit = (data: unknown) => {
    for (const fn of listeners) fn({ data } as MessageEvent);
  };
  return {
    addEventListener: (type: string, fn: (e: never) => void) => {
      if (type === 'message') listeners.add(fn as (e: MessageEvent) => void);
    },
    removeEventListener: (type: string, fn: (e: never) => void) => {
      if (type === 'message') listeners.delete(fn as (e: MessageEvent) => void);
    },
    postMessage(message: unknown) {
      const { job } = message as { job: ExportJob };
      queueMicrotask(() => {
        if (job.id === failOn) {
          emit({ type: 'job-error', jobId: job.id, message: 'boom' });
          return;
        }
        const base = { jobId: job.id, frameCount: 4, metadataDurationSeconds: 1, renderedDurationSeconds: 1, elapsedMs: 1 };
        if (job.fx) {
          emit({ type: 'job-pcm', pcm: { ...base, left: new Float32Array(4).fill(0.25), right: new Float32Array(4).fill(0.25), sampleRate: 48000 } });
          return;
        }
        const peak = job.channel === 1 ? 0 : 0.5;
        emit({ type: 'job-complete', result: { ...base, peak, files: job.outputs.map((o) => ({ path: o.path, blob: new Blob(['wav']) })) } });
      });
    },
    terminate() {},
  } as ExportWorkerLike;
}

function memorySink() {
  const files = new Map<string, Blob>();
  const state = { finished: false, aborted: false };
  const sink: BundleSink = {
    addFile: async (path, blob) => {
      files.set(path, blob);
    },
    finish: async () => {
      state.finished = true;
      return 'mem.zip';
    },
    abort: async () => {
      state.aborted = true;
    },
  };
  return { sink, files, state };
}

const FX: FxRackState = FX_FACTORY_PRESETS[0]!.state;

describe('runExportSession', () => {
  it('runs the mix through the FX renderer and encodes it here; skips silent stems; writes the README', async () => {
    const plan = planExport(REQUEST, { hardwareConcurrency: 4 });
    const { sink, files, state } = memorySink();
    let fxCalls = 0;
    const summary = await runExportSession({
      plan,
      request: REQUEST,
      fileData: new Uint8Array(8),
      sink,
      createWorker: () => fakeWorker(),
      fx: FX,
      renderFx: async (dry, _fx, onProgress) => {
        fxCalls++;
        onProgress(1);
        return { left: dry.left.map((v) => v * 2), right: dry.right.map((v) => v * 2), sampleRate: dry.sampleRate, warnings: ['room IR missing'] };
      },
      skipSilentStems: true,
      libopenmptVersion: '0.8.9',
      libopenmptAssetKey: 'k',
    });
    expect(fxCalls).toBe(1);
    expect(state.finished).toBe(true);
    expect([...files.keys()].sort()).toEqual(['README.txt', 'mix.wav', 'stems/01-channel 1.wav', 'stems/03-channel 3.wav']);
    // The mix is encoded on the main thread from the FX output: 32-bit float 0.5.
    const mix = new Uint8Array(await files.get('mix.wav')!.arrayBuffer());
    const samples = new Float32Array(mix.slice(mix.length - 32).buffer);
    expect(Array.from(samples)).toEqual(Array(8).fill(0.5));
    expect(summary).toMatchObject({ savedAs: 'mem.zip', files: 4, skippedSilent: ['Ch 2'], warnings: ['room IR missing'] });
    const readme = await files.get('README.txt')!.text();
    expect(readme).toContain(`FX rack:       on the mix — ${fxRackSummary(FX) ?? 'on'}`);
    expect(readme).toContain('(skipped)  Ch 2: digital silence');
  });

  it('a failed job aborts the sink and rejects with the job’s error', async () => {
    const plan = planExport(REQUEST, { hardwareConcurrency: 4 });
    const { sink, state } = memorySink();
    await expect(
      runExportSession({
        plan,
        request: { ...REQUEST, fxOnMix: false },
        fileData: new Uint8Array(8),
        sink,
        createWorker: () => fakeWorker('stem-03'),
        libopenmptVersion: '0.8.9',
        libopenmptAssetKey: 'k',
      }),
    ).rejects.toThrow('Ch 3: boom');
    expect(state.aborted).toBe(true);
    expect(state.finished).toBe(false);
  });
});
