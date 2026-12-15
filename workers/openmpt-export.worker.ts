import { probeExportRegions } from '../audio/export/probeRegions';
import { renderExportJobPcm, runExportJob, type ExportJobPcm } from '../audio/export/runExportJob';
import type { ExportJob, ExportJobResult, ExportModuleInfo } from '../audio/export/types';
import { probeExportModule } from '../utils/exportModuleProbe';
import type { LibOpenMPT } from '../types';
import { loadLibOpenMPTInWorker } from '../utils/libopenmptWorkerLoad';
import type { ExportTags } from '../audio/export/formatEncoders';

/** The one error shape every request can answer with. */
export interface ExportWorkerError {
  type: 'error';
  message: string;
}

// ── Export Studio (#551): probe + one job per message ────────────────────────────────────────

/** Read channel count / names / metadata for the planner. */
export interface ExportWorkerProbeRequest {
  type: 'probe';
  fileData: Uint8Array;
}

export interface ExportWorkerProbeResult {
  type: 'probe-result';
  info: ExportModuleInfo;
}

/** Render one planned job; every output encodes from the one render, in this worker. */
export interface ExportWorkerJobRequest {
  type: 'render-job';
  job: ExportJob;
  fileData: Uint8Array;
  tags?: ExportTags;
}

export interface ExportWorkerJobProgress {
  type: 'job-progress';
  jobId: string;
  /** 0…1 of the render. */
  fraction: number;
}

export interface ExportWorkerJobComplete {
  type: 'job-complete';
  result: ExportJobResult;
}

/** An FX job's dry float render (the main thread runs the rack and encodes). */
export interface ExportWorkerJobPcm {
  type: 'job-pcm';
  pcm: ExportJobPcm;
}

export interface ExportWorkerJobError {
  type: 'job-error';
  jobId: string;
  message: string;
}

export type ExportStudioWorkerResult =
  | ExportWorkerProbeResult
  | ExportWorkerJobProgress
  | ExportWorkerJobComplete
  | ExportWorkerJobPcm
  | ExportWorkerJobError
  | ExportWorkerError;

type IncomingMessage = ExportWorkerProbeRequest | ExportWorkerJobRequest;

/** One libopenmpt per worker, shared by every job the pool hands it. */
let libPromise: Promise<LibOpenMPT> | null = null;
function getLib(): Promise<LibOpenMPT> {
  libPromise ??= loadLibOpenMPTInWorker().catch((err: unknown) => {
    libPromise = null;
    throw err;
  });
  return libPromise;
}

async function handleProbe(message: ExportWorkerProbeRequest): Promise<void> {
  const lib = await getLib();
  const info = probeExportModule(lib, message.fileData);
  // The region picker's order list + loop point: an extra, so a module the walk cannot read still exports.
  let regions: ReturnType<typeof probeExportRegions> = {};
  try {
    regions = probeExportRegions(lib, message.fileData);
  } catch {
    regions = {};
  }
  const response: ExportWorkerProbeResult = { type: 'probe-result', info: { ...info, ...regions } };
  self.postMessage(response);
}

async function handleJob(message: ExportWorkerJobRequest): Promise<void> {
  const { job } = message;
  try {
    const lib = await getLib();
    const onProgress = (fraction: number) => {
      self.postMessage({ type: 'job-progress', jobId: job.id, fraction } satisfies ExportWorkerJobProgress);
    };
    if (job.fx) {
      const pcm = renderExportJobPcm(lib, job, { fileData: message.fileData, onProgress });
      self.postMessage({ type: 'job-pcm', pcm } satisfies ExportWorkerJobPcm, {
        transfer: [pcm.left.buffer, pcm.right.buffer],
      });
      return;
    }
    const result = runExportJob(lib, job, {
      fileData: message.fileData,
      onProgress,
      ...(message.tags ? { tags: message.tags } : {}),
    });
    // Blobs clone by reference: the encoded bytes are not copied back.
    self.postMessage({ type: 'job-complete', result } satisfies ExportWorkerJobComplete);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Export job failed';
    self.postMessage({ type: 'job-error', jobId: job.id, message: msg } satisfies ExportWorkerJobError);
  }
}

function postError(message: string): void {
  const response: ExportWorkerError = { type: 'error', message };
  self.postMessage(response);
}

async function handleMessage(message: IncomingMessage): Promise<void> {
  if (message.type === 'probe') {
    try {
      await handleProbe(message);
    } catch (err) {
      postError(err instanceof Error ? err.message : 'Module probe failed');
    }
    return;
  }
  if (message.type === 'render-job') {
    await handleJob(message);
    return;
  }
  postError(`Unknown export worker message: ${(message as { type?: string }).type ?? '?'}`);
}

self.onmessage = (e: MessageEvent<IncomingMessage>) => {
  void handleMessage(e.data).catch((err) => {
    postError(err instanceof Error ? err.message : 'Export worker failure');
  });
};

self.onerror = (event: Event | string) => {
  const message = typeof event === 'string' ? event : 'Export worker script error';
  postError(message);
};

self.onmessageerror = () => {
  postError('Export worker message deserialization failed');
};
