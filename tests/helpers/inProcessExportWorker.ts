/** An in-process stand-in for workers/openmpt-export.worker.ts on the test's libopenmpt (#551). */
import type { ExportWorkerLike } from '../../audio/export/exportJobClient';
import { runExportJob } from '../../audio/export/runExportJob';
import type { ExportJob } from '../../audio/export/types';
import type { LibOpenMPT } from '../../types';

export type InProcessWorker = ExportWorkerLike & { terminated: boolean };

export function inProcessExportWorker(lib: LibOpenMPT): InProcessWorker {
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
        try {
          const result = runExportJob(lib, m.job, {
            fileData: m.fileData,
            ...(m.tags ? { tags: m.tags } : {}),
            onProgress: (fraction) => emit({ type: 'job-progress', jobId: m.job.id, fraction }),
          });
          emit({ type: 'job-complete', result });
        } catch (err) {
          emit({ type: 'job-error', jobId: m.job.id, message: err instanceof Error ? err.message : String(err) });
        }
      }, 0);
    },
    terminate() {
      this.terminated = true;
    },
  } as InProcessWorker;
}
