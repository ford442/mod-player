import exportWorkerUrl from '../workers/openmpt-export.worker.ts?worker&url';
import { recordFault } from './faultReport';

/**
 * The export worker (#551): one per Export Studio pool lane, plus a short-lived one for the
 * module probe. The message protocol is in workers/openmpt-export.worker.ts; the main-thread
 * client is audio/export/exportJobClient.ts.
 */
export function getExportWorkerUrl(): string {
  return exportWorkerUrl;
}

export function createExportWorker(onFatalError?: (message: string) => void): Worker {
  const worker = new Worker(exportWorkerUrl, { type: 'module' });
  worker.addEventListener('error', (event) => {
    const message =
      typeof event === 'string'
        ? event
        : event instanceof ErrorEvent
          ? event.message
          : 'Export worker script error';
    console.error('[Export] worker script error:', message);
    recordFault({ kind: 'worker-error', source: 'export-worker', message });
    onFatalError?.(message);
  });
  worker.addEventListener('messageerror', () => {
    console.error('[Export] worker messageerror');
    onFatalError?.('Export worker message deserialization failed');
  });
  return worker;
}
