/**
 * Export worker pool (#551). Runs a job list on up to N workers: each worker is created on
 * first use and kept for the run (it loads libopenmpt once and renders job after job), then
 * terminated. Cancellation (AbortSignal) and the first job error both terminate every worker at
 * once — a render is one synchronous wasm loop, so terminating is the only way to stop it, and
 * it frees the worker's heap immediately.
 *
 * `onResult` is awaited before the lane takes its next job: a worker never renders further than
 * one job ahead of what the bundle writer has consumed, which bounds memory to ~N results.
 */

export interface PoolWorker {
  terminate(): void;
}

export interface RunWorkerPoolOptions<J, R, W extends PoolWorker> {
  jobs: readonly J[];
  /** Concurrency; clamped to 1…jobs.length. */
  workers: number;
  createWorker: () => W;
  /** Run one job on a worker. Must settle; rejecting fails the whole run. */
  start: (worker: W, job: J, signal: AbortSignal) => Promise<R>;
  onResult?: (job: J, result: R) => void | Promise<void>;
  signal?: AbortSignal;
}

export class ExportCancelledError extends Error {
  constructor() {
    super('Export cancelled');
    this.name = 'AbortError';
  }
}

export function isExportCancelled(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export async function runWorkerPool<J, R, W extends PoolWorker>(options: RunWorkerPoolOptions<J, R, W>): Promise<void> {
  const { jobs } = options;
  if (jobs.length === 0) return;
  if (options.signal?.aborted) throw new ExportCancelledError();

  const controller = new AbortController();
  const live = new Set<W>();
  let failure: unknown = null;
  let next = 0;

  const terminateAll = () => {
    for (const worker of live) {
      try {
        worker.terminate();
      } catch {
        /* already gone */
      }
    }
    live.clear();
  };

  const fail = (err: unknown) => {
    if (failure === null) failure = err;
    if (!controller.signal.aborted) controller.abort();
    terminateAll();
  };

  const onOuterAbort = () => fail(new ExportCancelledError());
  options.signal?.addEventListener('abort', onOuterAbort, { once: true });

  const lane = async () => {
    let worker: W | null = null;
    while (!controller.signal.aborted) {
      const index = next++;
      if (index >= jobs.length) break;
      const job = jobs[index]!;
      if (!worker) {
        worker = options.createWorker();
        live.add(worker);
      }
      const result = await options.start(worker, job, controller.signal);
      if (controller.signal.aborted) break;
      await options.onResult?.(job, result);
    }
  };

  const laneCount = Math.max(1, Math.min(Math.floor(options.workers) || 1, jobs.length));
  try {
    await Promise.all(
      Array.from({ length: laneCount }, () =>
        lane().catch((err: unknown) => {
          fail(err);
        }),
      ),
    );
  } finally {
    options.signal?.removeEventListener('abort', onOuterAbort);
    terminateAll();
  }
  if (failure !== null) throw failure;
}
