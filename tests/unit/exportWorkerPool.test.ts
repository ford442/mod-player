/** Export Studio worker pool + job client (#551): concurrency, backpressure, cancel, failure. */
import { describe, expect, it, vi } from 'vitest';
import { probeModuleInWorker, startExportJob, type ExportWorkerLike } from '../../audio/export/exportJobClient';
import type { ExportJob } from '../../audio/export/types';
import { isExportCancelled, runWorkerPool } from '../../audio/export/workerPool';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FakeWorker {
  id: number;
  terminated: boolean;
  terminate(): void;
}

function workerFactory() {
  const created: FakeWorker[] = [];
  const create = () => {
    const w: FakeWorker = {
      id: created.length,
      terminated: false,
      terminate() {
        this.terminated = true;
      },
    };
    created.push(w);
    return w;
  };
  return { created, create };
}

describe('runWorkerPool', () => {
  it('runs every job once with at most `workers` in flight, reusing each worker', async () => {
    const { created, create } = workerFactory();
    let inFlight = 0;
    let peak = 0;
    const done: number[] = [];
    const usedBy = new Map<number, number>();
    await runWorkerPool({
      jobs: [0, 1, 2, 3, 4, 5, 6],
      workers: 3,
      createWorker: create,
      start: async (worker, job) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        usedBy.set(job, worker.id);
        await new Promise((r) => setTimeout(r, 1 + (job % 3)));
        inFlight--;
        return job * 10;
      },
      onResult: (job, result) => {
        expect(result).toBe(job * 10);
        done.push(job);
      },
    });
    expect(done.sort()).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(peak).toBe(3);
    expect(created).toHaveLength(3);
    expect(new Set(usedBy.values()).size).toBe(3);
    expect(created.every((w) => w.terminated)).toBe(true);
  });

  it('never creates more workers than jobs', async () => {
    const { created, create } = workerFactory();
    await runWorkerPool({ jobs: ['a'], workers: 6, createWorker: create, start: () => Promise.resolve(1) });
    expect(created).toHaveLength(1);
  });

  it('a lane waits for onResult before taking its next job (backpressure)', async () => {
    const { create } = workerFactory();
    const gate = deferred<void>();
    const started: number[] = [];
    const run = runWorkerPool({
      jobs: [0, 1],
      workers: 1,
      createWorker: create,
      start: (_w, job) => {
        started.push(job);
        return Promise.resolve(job);
      },
      onResult: (job) => (job === 0 ? gate.promise : undefined),
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(started).toEqual([0]);
    gate.resolve();
    await run;
    expect(started).toEqual([0, 1]);
  });

  it('cancel terminates every worker, rejects with AbortError and starts nothing more', async () => {
    const { created, create } = workerFactory();
    const controller = new AbortController();
    const started: number[] = [];
    const run = runWorkerPool({
      jobs: [0, 1, 2, 3, 4],
      workers: 2,
      createWorker: create,
      start: (_w, job, signal) => {
        started.push(job);
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('worker gone')));
        });
      },
      signal: controller.signal,
    });
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    const err = await run.catch((e: unknown) => e);
    expect(isExportCancelled(err)).toBe(true);
    expect(started).toEqual([0, 1]);
    expect(created.every((w) => w.terminated)).toBe(true);
  });

  it('the first job error fails the run and frees every worker', async () => {
    const { created, create } = workerFactory();
    const run = runWorkerPool({
      jobs: [0, 1, 2],
      workers: 3,
      createWorker: create,
      start: (_w, job, signal) =>
        job === 1
          ? Promise.reject(new Error('stem 2 failed'))
          : new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
    });
    await expect(run).rejects.toThrow('stem 2 failed');
    expect(created.every((w) => w.terminated)).toBe(true);
  });

  it('an already aborted signal starts nothing', async () => {
    const { created, create } = workerFactory();
    const controller = new AbortController();
    controller.abort();
    await expect(
      runWorkerPool({ jobs: [1], workers: 1, createWorker: create, start: () => Promise.resolve(1), signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(created).toHaveLength(0);
  });
});

type Listener = (event: { data?: unknown; message?: string }) => void;

function fakeExportWorker(reply: (message: Record<string, unknown>, emit: (data: unknown) => void) => void) {
  const listeners = new Map<string, Set<Listener>>();
  const posted: Record<string, unknown>[] = [];
  const emit = (data: unknown) => {
    for (const fn of listeners.get('message') ?? []) fn({ data });
  };
  const worker = {
    posted,
    listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
    addEventListener: (type: string, fn: Listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: Listener) => listeners.get(type)?.delete(fn),
    postMessage(message: Record<string, unknown>) {
      posted.push(message);
      queueMicrotask(() => reply(message, emit));
    },
    terminate: vi.fn(),
  };
  return worker as typeof worker & ExportWorkerLike;
}

const JOB: ExportJob = {
  id: 'stem-01',
  kind: 'stem',
  label: 'Ch 1',
  channel: 0,
  muteMask: [false, true],
  startSeconds: 0,
  sampleRate: 48000,
  outputs: [{ format: { container: 'wav', sampleFormat: 'pcm16', dither: true }, path: 'stems/01-x.wav' }],
  fx: false,
};

describe('export job client', () => {
  it('routes this job’s progress and resolves with its result', async () => {
    const result = { jobId: 'stem-01', files: [], frameCount: 1, peak: 0.5, metadataDurationSeconds: 1, renderedDurationSeconds: 1, elapsedMs: 1 };
    const worker = fakeExportWorker((_m, emit) => {
      emit({ type: 'job-progress', jobId: 'other', fraction: 0.9 });
      emit({ type: 'job-progress', jobId: 'stem-01', fraction: 0.5 });
      emit({ type: 'job-complete', result });
    });
    const progress: number[] = [];
    const outcome = await startExportJob(worker, JOB, {
      fileData: new Uint8Array([1, 2, 3]),
      tags: { title: 't' },
      onProgress: (_id, f) => progress.push(f),
    });
    expect(outcome).toEqual({ kind: 'encoded', result });
    expect(progress).toEqual([0.5]);
    expect(worker.posted[0]).toMatchObject({ type: 'render-job', job: JOB, tags: { title: 't' } });
    expect(worker.listenerCount()).toBe(0);
  });

  it('rejects on the job’s error, naming the job', async () => {
    const worker = fakeExportWorker((_m, emit) => emit({ type: 'job-error', jobId: 'stem-01', message: 'boom' }));
    await expect(startExportJob(worker, JOB, { fileData: new Uint8Array(1) })).rejects.toThrow('Ch 1: boom');
  });

  it('settles on abort (the pool terminates the worker, which never answers)', async () => {
    const worker = fakeExportWorker(() => {});
    const controller = new AbortController();
    const pending = startExportJob(worker, JOB, { fileData: new Uint8Array(1) }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(worker.listenerCount()).toBe(0);
  });

  it('probe posts a copy of the bytes and resolves with the module info', async () => {
    const info = { numChannels: 2, channelNames: ['a', 'b'], title: '', artist: '', tracker: '', type: 'xm', durationSeconds: 3 };
    const worker = fakeExportWorker((_m, emit) => emit({ type: 'probe-result', info }));
    const bytes = new Uint8Array([9, 9]);
    await expect(probeModuleInWorker(worker, bytes)).resolves.toEqual(info);
    expect(worker.posted[0]!.fileData).not.toBe(bytes);
  });
});
