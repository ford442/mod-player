/**
 * Export Studio session (#551): runs a plan on the worker pool and streams each finished job
 * into the bundle sink, then writes the README and closes the bundle. Lazy (loaded by the
 * export hook on first export), framework-free.
 *
 * Every job renders and encodes in its worker; the main thread only moves Blobs into the sink.
 * The one exception is a mix through the FX rack (#453): workers have no OfflineAudioContext, so
 * that job's dry float comes back and the rack + encode run here, through `renderFxOffline`
 * (the same `buildFxGraph()` as live).
 */
import type { FxRackState } from '../fx/types';
import { FX_MODULE_IDS, isModuleActive } from '../fx/types';
import type { ExportJobPcm } from './runExportJob';
import { buildBundleReadme, type ReadmeJobSummary } from './bundleReadme';
import { createFormatEncoder, type ExportTags } from './formatEncoders';
import type { BundleSink } from './bundleSink';
import { startExportJob, type ExportJobOutcome, type ExportWorkerLike } from './exportJobClient';
import type { ExportJob, ExportJobFile, ExportPlan, ExportRequest } from './types';
import { runWorkerPool } from './workerPool';

export type ExportJobPhase = 'queued' | 'rendering' | 'fx' | 'writing' | 'done' | 'skipped';

export interface ExportJobStatus {
  phase: ExportJobPhase;
  /** 0…1 of the job (render, then FX / write). */
  fraction: number;
}

export interface FxRenderer {
  (dry: ExportJobPcm, fx: FxRackState, onProgress: (fraction: number) => void): Promise<{
    left: Float32Array;
    right: Float32Array;
    sampleRate: number;
    warnings: string[];
  }>;
}

export interface ExportSessionOptions {
  plan: ExportPlan;
  request: ExportRequest;
  fileData: Uint8Array;
  sink: BundleSink;
  createWorker: () => ExportWorkerLike;
  /** The rack for a job with `fx: true` (the mix). */
  fx?: FxRackState | null;
  renderFx?: FxRenderer;
  /** Leave stems that are digital silence over the range out of the bundle (noted in the README). */
  skipSilentStems?: boolean;
  onJobStatus?: (jobId: string, status: ExportJobStatus) => void;
  signal?: AbortSignal;
  libopenmptVersion: string;
  libopenmptAssetKey: string;
  buildSha?: string | null;
  software?: string;
}

export interface ExportSessionSummary {
  savedAs: string;
  files: number;
  skippedSilent: string[];
  warnings: string[];
  /** Largest |sample| of any job (> 1 clips in the integer formats). */
  peak: number;
  renderedDurationSeconds: number;
  metadataDurationSeconds: number;
}

export function fxRackSummary(fx: FxRackState | null | undefined): string | null {
  if (!fx) return null;
  const active = FX_MODULE_IDS.filter((id) => isModuleActive(fx, id));
  return active.length ? active.join(' → ') : null;
}

function jobTags(request: ExportRequest, job: ExportJob, software: string): ExportTags {
  const mod = request.module;
  return {
    title: job.kind === 'mix' ? mod.title : `${mod.title || request.fileName} — ${job.label}`,
    artist: mod.artist,
    software,
    comment: job.kind === 'stem' ? `Stem: ${job.label}` : 'Mix',
  };
}

function encodePcm(job: ExportJob, left: Float32Array, right: Float32Array, sampleRate: number, tags: ExportTags) {
  const files: ExportJobFile[] = [];
  let peak = 0;
  // The FX tail makes the file longer than the dry render; the loop stays the whole file.
  const loop = job.loopWholeFile ? { startFrame: 0, endFrame: Number.MAX_SAFE_INTEGER } : undefined;
  for (const output of job.outputs) {
    const encoder = createFormatEncoder(output.format, { sampleRate, tags, loop });
    encoder.push(left, right);
    const result = encoder.finish();
    peak = Math.max(peak, result.peak);
    files.push({ path: output.path, blob: result.blob });
  }
  return { files, peak };
}

export async function runExportSession(options: ExportSessionOptions): Promise<ExportSessionSummary> {
  const { plan, request, sink } = options;
  const software = options.software ?? `XASM-1 Player (libopenmpt ${options.libopenmptVersion})`;
  const summaries = new Map<string, ReadmeJobSummary>();
  const warnings: string[] = [];
  const skippedSilent: string[] = [];
  let files = 0;
  let peak = 0;
  let renderedDurationSeconds = 0;
  let metadataDurationSeconds = 0;
  const status = (job: ExportJob, phase: ExportJobPhase, fraction: number) =>
    options.onJobStatus?.(job.id, { phase, fraction });

  for (const job of plan.jobs) status(job, 'queued', 0);

  const handleResult = async (job: ExportJob, outcome: ExportJobOutcome) => {
    let jobFiles: ExportJobFile[];
    let jobPeak: number;
    let frameCount: number;
    let span: { startSeconds: number; endSeconds: number } | undefined;
    if (outcome.kind === 'pcm') {
      const { pcm } = outcome;
      frameCount = pcm.frameCount;
      span = { startSeconds: pcm.startSeconds, endSeconds: pcm.endSeconds };
      renderedDurationSeconds = Math.max(renderedDurationSeconds, pcm.renderedDurationSeconds);
      metadataDurationSeconds = pcm.metadataDurationSeconds;
      let left: Float32Array = pcm.left;
      let right: Float32Array = pcm.right;
      let sampleRate = pcm.sampleRate;
      if (options.fx && options.renderFx) {
        status(job, 'fx', 0.6);
        const processed = await options.renderFx(pcm, options.fx, (f) => status(job, 'fx', 0.6 + f * 0.3));
        ({ left, right, sampleRate } = processed);
        warnings.push(...processed.warnings);
      }
      ({ files: jobFiles, peak: jobPeak } = encodePcm(job, left, right, sampleRate, jobTags(request, job, software)));
    } else {
      const { result } = outcome;
      jobFiles = result.files;
      jobPeak = result.peak;
      frameCount = result.frameCount;
      if (result.startSeconds !== undefined && result.endSeconds !== undefined) {
        span = { startSeconds: result.startSeconds, endSeconds: result.endSeconds };
      }
      renderedDurationSeconds = Math.max(renderedDurationSeconds, result.renderedDurationSeconds);
      metadataDurationSeconds = result.metadataDurationSeconds;
    }
    peak = Math.max(peak, jobPeak);

    if (job.kind === 'stem' && jobPeak === 0 && options.skipSilentStems) {
      skippedSilent.push(job.label);
      summaries.set(job.id, { job, paths: [], peak: 0, frameCount, skippedSilent: true, ...(span ? { span } : {}) });
      status(job, 'skipped', 1);
      return;
    }
    status(job, 'writing', 0.95);
    for (const file of jobFiles) {
      await sink.addFile(file.path, file.blob);
      files++;
    }
    summaries.set(job.id, {
      job,
      paths: jobFiles.map((f) => f.path),
      peak: jobPeak,
      frameCount,
      skippedSilent: false,
      ...(span ? { span } : {}),
    });
    status(job, 'done', 1);
  };

  try {
    await runWorkerPool({
      jobs: plan.jobs,
      workers: plan.workers,
      createWorker: options.createWorker,
      start: (worker, job, signal) => {
        status(job, 'rendering', 0);
        // Rendering is the first ~90 % of a job (FX + write are the rest).
        const scale = job.fx ? 0.6 : 0.9;
        return startExportJob(
          worker,
          job,
          {
            fileData: options.fileData,
            tags: jobTags(request, job, software),
            onProgress: (_id, fraction) => status(job, 'rendering', fraction * scale),
          },
          signal,
        );
      },
      onResult: handleResult,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (plan.bundle) {
      const readme = buildBundleReadme({
        request,
        plan,
        // Plan order, not completion order: the README is deterministic.
        jobs: plan.jobs.flatMap((job) => summaries.get(job.id) ?? []),
        libopenmptVersion: options.libopenmptVersion,
        libopenmptAssetKey: options.libopenmptAssetKey,
        buildSha: options.buildSha ?? null,
        fxSummary: request.fxOnMix ? fxRackSummary(options.fx) : null,
      });
      await sink.addFile('README.txt', new Blob([readme], { type: 'text/plain' }));
      files++;
    }
    const savedAs = await sink.finish();
    return {
      savedAs,
      files,
      skippedSilent,
      warnings: [...new Set(warnings)],
      peak,
      renderedDurationSeconds,
      metadataDurationSeconds,
    };
  } catch (err) {
    await sink.abort();
    throw err;
  }
}
