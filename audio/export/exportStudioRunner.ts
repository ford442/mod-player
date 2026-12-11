/**
 * Export Studio entry point (#551), loaded lazily by `hooks/useExportStudio.ts`: plans the
 * request, asks where the result goes (inside the click: the pickers need user activation),
 * then runs the session on the worker pool.
 */
import type { FxRackState } from '../fx/types';
import { downloadBlob } from '../../utils/downloadBlob';
import { createExportWorker } from '../../utils/exportWorker';
import { LIBOPENMPT_ASSET_VERSION, LIBOPENMPT_VERSION } from '../../utils/libopenmptAssets';
import { runningBuildSha } from '../../utils/buildUpdate';
import { isDurationWithinFrameTolerance } from '../../utils/wavEncoder';
import {
  createFolderSink,
  createSingleFileSink,
  createZipSink,
  pickByteTarget,
  supportsDirectoryPicker,
  type BundleSink,
} from './bundleSink';
import { planExport } from './exportPlanner';
import { runExportSession, type ExportJobStatus, type ExportSessionSummary } from './exportSession';
import type { ExportPlan, ExportRequest } from './types';

export type ExportPackaging = 'zip' | 'folder';

export interface RunExportStudioOptions {
  request: ExportRequest;
  fileData: Uint8Array;
  packaging?: ExportPackaging;
  skipSilentStems?: boolean;
  fx?: FxRackState | null;
  signal?: AbortSignal;
  /** Called once the plan exists (before anything renders). */
  onPlan?: (plan: ExportPlan) => void;
  onJobStatus?: (jobId: string, status: ExportJobStatus) => void;
  /** Default: `createExportWorker()` (a module worker per pool lane). */
  createWorker?: () => Worker;
}

async function openSink(plan: ExportPlan, packaging: ExportPackaging): Promise<BundleSink> {
  if (!plan.bundle) {
    const output = plan.jobs[0]?.outputs[0];
    if (!output) throw new Error('Nothing to export');
    const target = await pickByteTarget(
      output.path,
      { description: 'WAV audio', mime: 'audio/wav', extension: 'wav' },
      downloadBlob,
    );
    return createSingleFileSink(target);
  }
  if (packaging === 'folder' && supportsDirectoryPicker()) {
    const dir = await window.showDirectoryPicker({ mode: 'readwrite' });
    return createFolderSink(dir, plan.name);
  }
  const target = await pickByteTarget(
    `${plan.name}.zip`,
    { description: 'Zip archive', mime: 'application/zip', extension: 'zip' },
    downloadBlob,
  );
  return createZipSink(target);
}

export interface ExportStudioResult extends ExportSessionSummary {
  plan: ExportPlan;
  /** Whole-song exports: the render is within one 30 fps frame of libopenmpt's duration. */
  durationWithinTolerance: boolean;
}

export async function runExportStudio(options: RunExportStudioOptions): Promise<ExportStudioResult> {
  const plan = planExport(options.request, {
    hardwareConcurrency: typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 4,
  });
  options.onPlan?.(plan);
  const sink = await openSink(plan, options.packaging ?? 'zip');
  if (options.signal?.aborted) {
    await sink.abort();
    throw new DOMException('Export cancelled', 'AbortError');
  }
  const summary = await runExportSession({
    plan,
    request: options.request,
    fileData: options.fileData,
    sink,
    createWorker: options.createWorker ?? (() => createExportWorker()),
    fx: options.fx ?? null,
    renderFx: async (dry, fx, onProgress) => {
      const { renderFxOffline } = await import('../fx/offline/renderFxOffline');
      const { sharedIrLoader } = await import('../fx/room/irLoader');
      return renderFxOffline(dry, fx, { irLoader: sharedIrLoader(), onProgress });
    },
    skipSilentStems: options.skipSilentStems ?? true,
    ...(options.onJobStatus ? { onJobStatus: options.onJobStatus } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    libopenmptVersion: LIBOPENMPT_VERSION,
    libopenmptAssetKey: LIBOPENMPT_ASSET_VERSION,
    buildSha: typeof document !== 'undefined' ? runningBuildSha(document) : null,
  });
  const durationWithinTolerance =
    options.request.range.kind !== 'full' ||
    isDurationWithinFrameTolerance(summary.renderedDurationSeconds, summary.metadataDurationSeconds);
  return { ...summary, plan, durationWithinTolerance };
}
