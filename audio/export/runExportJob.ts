/**
 * One Export Studio job (#551), as the export worker runs it: an offline render streamed one
 * block (≈ 1 s) at a time into every output's encoder. Only encoded bytes are kept; the float
 * render never exists whole. Pure of DOM: runs in the worker and in vitest on the real wasm.
 */
import type { LibOpenMPT } from '../../types';
import { openOfflineRender, type OfflineRenderSession } from '../../utils/offlineRender';
import { WavStreamEncoder, type WavInfoTags } from '../../utils/wavEncoder';
import type { ExportJob, ExportJobResult } from './types';

export interface RunExportJobOptions {
  fileData: Uint8Array;
  tags?: WavInfoTags;
  /** 0…1, called after each block. */
  onProgress?: (fraction: number) => void;
  /** Wall clock, for the job's elapsed time (performance.now by default). */
  now?: () => number;
}

function openJobRender(lib: LibOpenMPT, job: ExportJob, fileData: Uint8Array): OfflineRenderSession {
  return openOfflineRender(lib, {
    fileData,
    loop: false,
    sampleRate: job.sampleRate,
    startSeconds: job.startSeconds,
    ...(job.endSeconds !== undefined ? { endSeconds: job.endSeconds } : {}),
    ...(job.muteMask ? { muteMask: job.muteMask } : {}),
  });
}

function expectedFrames(session: OfflineRenderSession): number {
  if (session.targetFrames > 0) return session.targetFrames;
  return Math.max(1, Math.ceil(Math.max(0, session.endSeconds - session.startSeconds) * session.sampleRate));
}

export function runExportJob(lib: LibOpenMPT, job: ExportJob, options: RunExportJobOptions): ExportJobResult {
  const now = options.now ?? (() => performance.now());
  const started = now();
  const session = openJobRender(lib, job, options.fileData);
  try {
    const encoders = job.outputs.map((output) => {
      switch (output.format.container) {
        case 'wav':
          return new WavStreamEncoder({
            sampleRate: session.sampleRate,
            format: output.format.sampleFormat,
            dither: output.format.dither,
            ...(options.tags ? { info: options.tags } : {}),
          });
      }
    });
    const total = expectedFrames(session);
    for (let block = session.read(); block; block = session.read()) {
      for (const encoder of encoders) encoder.push(block.left, block.right, block.frames);
      options.onProgress?.(Math.min(1, session.framesRendered / total));
    }
    let peak = 0;
    const files = encoders.map((encoder, i) => {
      const result = encoder.finish();
      peak = Math.max(peak, result.peak);
      return { path: job.outputs[i]!.path, blob: result.blob };
    });
    const frameCount = session.framesRendered;
    return {
      jobId: job.id,
      files,
      frameCount,
      peak,
      metadataDurationSeconds: session.metadataDurationSeconds,
      renderedDurationSeconds: frameCount / session.sampleRate,
      elapsedMs: now() - started,
    };
  } finally {
    session.close();
  }
}

export interface ExportJobPcm {
  jobId: string;
  left: Float32Array<ArrayBuffer>;
  right: Float32Array<ArrayBuffer>;
  sampleRate: number;
  frameCount: number;
  metadataDurationSeconds: number;
  renderedDurationSeconds: number;
  elapsedMs: number;
}

/**
 * A job that goes through the FX rack (the mix, #453): the dry float render comes back whole,
 * because only the main thread has an OfflineAudioContext.
 */
export function renderExportJobPcm(
  lib: LibOpenMPT,
  job: ExportJob,
  options: Omit<RunExportJobOptions, 'tags'>,
): ExportJobPcm {
  const now = options.now ?? (() => performance.now());
  const started = now();
  const session = openJobRender(lib, job, options.fileData);
  try {
    const total = expectedFrames(session);
    const lefts: Float32Array[] = [];
    const rights: Float32Array[] = [];
    for (let block = session.read(); block; block = session.read()) {
      lefts.push(block.left.slice());
      rights.push(block.right.slice());
      options.onProgress?.(Math.min(1, session.framesRendered / total));
    }
    const frameCount = session.framesRendered;
    const left = new Float32Array(frameCount);
    const right = new Float32Array(frameCount);
    let at = 0;
    for (let i = 0; i < lefts.length; i++) {
      left.set(lefts[i]!, at);
      right.set(rights[i]!, at);
      at += lefts[i]!.length;
    }
    return {
      jobId: job.id,
      left,
      right,
      sampleRate: session.sampleRate,
      frameCount,
      metadataDurationSeconds: session.metadataDurationSeconds,
      renderedDurationSeconds: frameCount / session.sampleRate,
      elapsedMs: now() - started,
    };
  } finally {
    session.close();
  }
}
