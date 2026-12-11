/**
 * Export Studio state for React (#551). Thin and eager: the planner, pool, sinks, zip writer and
 * FX path load on the first export (`audio/export/exportStudioRunner`, a lazy chunk). Job
 * progress arrives many times a second from up to six workers, so it is batched into one state
 * update per PROGRESS_FLUSH_MS.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExportJobPhase } from '../audio/export/exportSession';
import type { ExportPackaging } from '../audio/export/exportStudioRunner';
import type { ExportModuleInfo, ExportRequest } from '../audio/export/types';
import type { FxRackState } from '../audio/fx/types';
import { createExportWorker } from '../utils/exportWorker';

export type ExportStudioStage = 'idle' | 'preparing' | 'rendering' | 'done' | 'error' | 'cancelled';

export interface ExportJobView {
  id: string;
  label: string;
  phase: ExportJobPhase | 'error';
  /** 0…1 */
  fraction: number;
}

export interface ExportStudioState {
  stage: ExportStudioStage;
  /** 0…100 over every job. */
  progress: number;
  message: string;
  jobs: ExportJobView[];
  workers: number;
  /** performance.now() at the start of rendering (for the ETA). */
  startedAt: number | null;
  lastDurationDeltaSeconds: number | null;
}

export interface ExportStudioRunOptions {
  request: ExportRequest;
  fileData: Uint8Array;
  packaging?: ExportPackaging;
  skipSilentStems?: boolean;
  fx?: FxRackState | null;
}

const PROGRESS_FLUSH_MS = 100;

const INITIAL_STATE: ExportStudioState = {
  stage: 'idle',
  progress: 0,
  message: '',
  jobs: [],
  workers: 0,
  startedAt: null,
  lastDurationDeltaSeconds: null,
};

function overall(jobs: readonly ExportJobView[]): number {
  if (jobs.length === 0) return 0;
  return Math.round((100 * jobs.reduce((n, j) => n + j.fraction, 0)) / jobs.length);
}

function isAbort(err: unknown): boolean {
  return (err instanceof Error || err instanceof DOMException) && err.name === 'AbortError';
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} kB`;
}

export function useExportStudio() {
  const [state, setState] = useState<ExportStudioState>(INITIAL_STATE);
  const abortRef = useRef<AbortController | null>(null);
  const jobsRef = useRef<ExportJobView[]>([]);
  const flushTimer = useRef<number | null>(null);
  const probeCache = useRef<{ data: Uint8Array; info: Promise<ExportModuleInfo> } | null>(null);

  const flush = useCallback(() => {
    flushTimer.current = null;
    const jobs = jobsRef.current.slice();
    setState((prev) => (prev.stage === 'rendering' ? { ...prev, jobs, progress: overall(jobs) } : prev));
  }, []);

  const scheduleFlush = useCallback(() => {
    flushTimer.current ??= window.setTimeout(flush, PROGRESS_FLUSH_MS);
  }, [flush]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      if (flushTimer.current !== null) window.clearTimeout(flushTimer.current);
    },
    [],
  );

  /** Channel names / metadata for the panel, read in a short-lived worker; cached per module. */
  const probe = useCallback((fileData: Uint8Array): Promise<ExportModuleInfo> => {
    const cached = probeCache.current;
    if (cached && cached.data.byteLength === fileData.byteLength && cached.data.every((b, i) => b === fileData[i])) {
      return cached.info;
    }
    const info = (async () => {
      const { probeModuleInWorker } = await import('../audio/export/exportJobClient');
      const worker = createExportWorker();
      try {
        return await probeModuleInWorker(worker, fileData);
      } finally {
        worker.terminate();
      }
    })();
    probeCache.current = { data: fileData, info };
    info.catch(() => {
      if (probeCache.current?.info === info) probeCache.current = null;
    });
    return info;
  }, []);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const runExport = useCallback(
    async (options: ExportStudioRunOptions): Promise<boolean> => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      jobsRef.current = [];
      setState({ ...INITIAL_STATE, stage: 'preparing', message: 'Preparing export…' });

      try {
        const { runExportStudio } = await import('../audio/export/exportStudioRunner');
        const summary = await runExportStudio({
          request: options.request,
          fileData: options.fileData,
          ...(options.packaging ? { packaging: options.packaging } : {}),
          ...(options.skipSilentStems !== undefined ? { skipSilentStems: options.skipSilentStems } : {}),
          fx: options.fx ?? null,
          signal: controller.signal,
          onPlan: (plan) => {
            jobsRef.current = plan.jobs.map((job) => ({ id: job.id, label: job.label, phase: 'queued', fraction: 0 }));
            setState({
              ...INITIAL_STATE,
              stage: 'rendering',
              message: `Rendering ${plan.jobs.length} job${plan.jobs.length === 1 ? '' : 's'} on ${plan.workers} worker${plan.workers === 1 ? '' : 's'} (~${formatBytes(plan.estimatedBytes)})…`,
              jobs: jobsRef.current.slice(),
              workers: plan.workers,
              startedAt: performance.now(),
            });
          },
          onJobStatus: (jobId, status) => {
            const job = jobsRef.current.find((j) => j.id === jobId);
            if (!job) return;
            job.phase = status.phase;
            job.fraction = status.fraction;
            scheduleFlush();
          },
        });
        if (abortRef.current !== controller) return false;
        const delta = Math.abs(summary.renderedDurationSeconds - summary.metadataDurationSeconds);
        const parity = summary.durationWithinTolerance;
        const notes = [
          summary.skippedSilent.length ? `${summary.skippedSilent.length} silent stem(s) skipped` : '',
          summary.peak > 1 ? 'peaks above 0 dBFS (integer files clip — try 32-bit float)' : '',
          !parity ? `Δ ${delta.toFixed(3)}s vs metadata` : '',
          ...summary.warnings,
        ].filter(Boolean);
        jobsRef.current = jobsRef.current.map((j) => (j.phase === 'skipped' ? j : { ...j, phase: 'done', fraction: 1 }));
        setState((prev) => ({
          ...prev,
          stage: 'done',
          progress: 100,
          jobs: jobsRef.current.slice(),
          message: `Saved ${summary.savedAs} — ${summary.files} file${summary.files === 1 ? '' : 's'}, ${summary.renderedDurationSeconds.toFixed(1)}s${notes.length ? ` · ${notes.join(' · ')}` : ''}`,
          lastDurationDeltaSeconds: delta,
        }));
        return true;
      } catch (err) {
        if (abortRef.current !== controller) return false;
        const cancelled = isAbort(err);
        setState((prev) => ({
          ...prev,
          stage: cancelled ? 'cancelled' : 'error',
          jobs: jobsRef.current.map((j) =>
            j.phase === 'done' || j.phase === 'skipped' ? j : { ...j, phase: cancelled ? j.phase : 'error' },
          ),
          message: cancelled ? 'Export cancelled' : err instanceof Error ? err.message : 'Export failed',
        }));
        return false;
      } finally {
        if (flushTimer.current !== null) {
          window.clearTimeout(flushTimer.current);
          flushTimer.current = null;
        }
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [scheduleFlush],
  );

  const reset = useCallback(() => setState(INITIAL_STATE), []);

  return {
    state,
    runExport,
    cancel,
    probe,
    reset,
    isExporting: state.stage === 'preparing' || state.stage === 'rendering',
  };
}
