/**
 * Main-thread side of the Export Studio worker messages (#551): send one job, route its
 * progress, settle on its result. Settles on abort too (the pool terminates the worker, which
 * would otherwise never answer).
 */
import type {
  ExportStudioWorkerResult,
  ExportWorkerJobRequest,
  ExportWorkerProbeRequest,
} from '../../workers/openmpt-export.worker';
import type { WavInfoTags } from '../../utils/wavEncoder';
import type { ExportJobPcm } from './runExportJob';
import type { ExportJob, ExportJobResult, ExportModuleInfo } from './types';
import { ExportCancelledError } from './workerPool';

/** The slice of `Worker` the client uses (a fake in tests). */
export interface ExportWorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  addEventListener(type: 'error', listener: (event: ErrorEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'error', listener: (event: ErrorEvent) => void): void;
  terminate(): void;
}

export type ExportJobOutcome =
  | { kind: 'encoded'; result: ExportJobResult }
  | { kind: 'pcm'; pcm: ExportJobPcm };

function listen<T>(
  worker: ExportWorkerLike,
  signal: AbortSignal | undefined,
  onMessage: (data: ExportStudioWorkerResult, resolve: (value: T) => void, reject: (err: Error) => void) => void,
  send: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      worker.removeEventListener('message', messageListener);
      worker.removeEventListener('error', errorListener);
      signal?.removeEventListener('abort', abortListener);
    };
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const messageListener = (event: MessageEvent) => {
      onMessage(
        event.data as ExportStudioWorkerResult,
        (value) => done(() => resolve(value)),
        (err) => done(() => reject(err)),
      );
    };
    const errorListener = (event: ErrorEvent) => {
      done(() => reject(new Error(event.message || 'Export worker error')));
    };
    const abortListener = () => done(() => reject(new ExportCancelledError()));
    if (signal?.aborted) {
      reject(new ExportCancelledError());
      return;
    }
    worker.addEventListener('message', messageListener);
    worker.addEventListener('error', errorListener);
    signal?.addEventListener('abort', abortListener, { once: true });
    try {
      send();
    } catch (err) {
      done(() => reject(err instanceof Error ? err : new Error('Failed to post export message')));
    }
  });
}

export function probeModuleInWorker(
  worker: ExportWorkerLike,
  fileData: Uint8Array,
  signal?: AbortSignal,
): Promise<ExportModuleInfo> {
  return listen<ExportModuleInfo>(
    worker,
    signal,
    (data, resolve, reject) => {
      if (data.type === 'probe-result') resolve(data.info);
      else if (data.type === 'error') reject(new Error(data.message));
    },
    () => worker.postMessage({ type: 'probe', fileData: fileData.slice() } satisfies ExportWorkerProbeRequest),
  );
}

export interface StartExportJobOptions {
  fileData: Uint8Array;
  tags?: WavInfoTags;
  onProgress?: (jobId: string, fraction: number) => void;
}

export function startExportJob(
  worker: ExportWorkerLike,
  job: ExportJob,
  options: StartExportJobOptions,
  signal?: AbortSignal,
): Promise<ExportJobOutcome> {
  return listen<ExportJobOutcome>(
    worker,
    signal,
    (data, resolve, reject) => {
      switch (data.type) {
        case 'job-progress':
          if (data.jobId === job.id) options.onProgress?.(job.id, data.fraction);
          break;
        case 'job-complete':
          if (data.result.jobId === job.id) resolve({ kind: 'encoded', result: data.result });
          break;
        case 'job-pcm':
          if (data.pcm.jobId === job.id) resolve({ kind: 'pcm', pcm: data.pcm });
          break;
        case 'job-error':
          if (data.jobId === job.id) reject(new Error(`${job.label}: ${data.message}`));
          break;
        case 'error':
          reject(new Error(data.message));
          break;
        default:
          break;
      }
    },
    () => {
      // A copy per job (structured clone): the module bytes are small and every worker needs them.
      const message: ExportWorkerJobRequest = {
        type: 'render-job',
        job,
        fileData: options.fileData,
        ...(options.tags ? { tags: options.tags } : {}),
      };
      worker.postMessage(message);
    },
  );
}
