import { useEffect, useMemo, useState } from 'react';
import { cn } from '../utils/cn';
import type { ExportStudioState } from '../hooks/useExportStudio';
import { usePlayerEngine } from '../hooks/usePlayerEngine';
import type { PerformanceCaptureState } from '../hooks/usePerformanceCapture';
import type { PatternRendererBackend } from '../src/renderers/types';
import { probeCanvasCaptureSupport } from '../utils/performanceCapture';
import {
  EXPORT_SAMPLE_RATE,
  EXPORT_SAMPLE_RATE_OPTIONS,
  type ExportSampleRate,
} from '../utils/wavEncoder';
import { ExportPlanError, planExport } from '../audio/export/exportPlanner';
import { formatOrderRow } from '../audio/export/regions';
import type {
  ExportFormatSpec,
  ExportModuleInfo,
  ExportRange,
  ExportRegion,
  ExportStudioSettings,
  ExportTarget,
} from '../audio/export/types';
import { ZIP_MAX_BYTES } from '../audio/export/types';
import { supportsDirectoryPicker } from '../audio/export/bundleSink';
import type { SongStructure } from '../utils/songStructure';
import type { LoopRegion } from '../utils/songStructureLoop';

/** Output formats the panel offers; the `id` is what the checkboxes track. */
const FORMAT_OPTIONS = [
  { id: 'wav16', label: 'WAV 16-bit', spec: (dither: boolean): ExportFormatSpec => ({ container: 'wav', sampleFormat: 'pcm16', dither }) },
  { id: 'wav24', label: 'WAV 24-bit', spec: (dither: boolean): ExportFormatSpec => ({ container: 'wav', sampleFormat: 'pcm24', dither }) },
  { id: 'wav32f', label: 'WAV 32-bit float', spec: (): ExportFormatSpec => ({ container: 'wav', sampleFormat: 'float32', dither: false }) },
  { id: 'flac16', label: 'FLAC 16-bit', spec: (dither: boolean): ExportFormatSpec => ({ container: 'flac', bitDepth: 16, dither }) },
  { id: 'flac24', label: 'FLAC 24-bit', spec: (dither: boolean): ExportFormatSpec => ({ container: 'flac', bitDepth: 24, dither }) },
] as const;
type FormatId = (typeof FORMAT_OPTIONS)[number]['id'];

type RangeChoice = 'full' | 'song-loop' | 'loop-region' | 'order-row';
const RANGE_LABELS: Record<RangeChoice, string> = {
  full: 'Whole song',
  'song-loop': 'Song loop',
  'loop-region': 'Loop A–B',
  'order-row': 'Order / row',
};

/**
 * The Song Map's A–B loop as a region: from row 0 of its first order to row 0 of the next order
 * that plays after its last (the song's end when there is none).
 */
function loopRegionToRegion(structure: SongStructure | null, loop: LoopRegion | null, loopPoints: boolean): ExportRegion | null {
  if (!structure || !loop) return null;
  let next = loop.end + 1;
  while (next < structure.orders.length) {
    const o = structure.orders[next]!;
    if (o.reachable && !o.isSkip && !o.isEnd) break;
    next++;
  }
  return {
    kind: 'loop-region',
    start: { order: loop.start, row: 0 },
    ...(next < structure.orders.length ? { end: { order: next, row: 0 } } : {}),
    loopPoints,
  };
}

function clampInt(value: string, min: number, max: number): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
}

interface ExportPanelProps {
  isModuleLoaded: boolean;
  isDarkMode: boolean;
  moduleFileName: string;
  moduleDurationSeconds: number;
  numChannels: number;
  channelMuteMask: boolean[];
  onToggleChannelMute: (channel: number) => void;
  onExport: (settings: ExportStudioSettings) => void;
  onCancelExport: () => void;
  onProbeExportModule: () => Promise<ExportModuleInfo | null>;
  onStartCapture: () => void;
  onStopCapture: () => void;
  offlineExport: ExportStudioState;
  isExporting: boolean;
  captureState: PerformanceCaptureState;
  isRecording: boolean;
  rendererBackend: PatternRendererBackend | null | undefined;
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} kB`;
}

/** A rough duration, `~`-prefixed unless it is already a bound (`<1 s`). */
function formatDuration(seconds: number): string {
  if (seconds < 1) return '<1 s';
  if (seconds < 90) return `~${Math.round(seconds)} s`;
  return `~${Math.round(seconds / 60)} min`;
}

/** Remaining time from the progress so far (null until there is something to extrapolate). */
function etaSeconds(state: ExportStudioState, now: number): number | null {
  if (state.stage !== 'rendering' || state.startedAt === null || state.progress < 3) return null;
  const elapsed = (now - state.startedAt) / 1000;
  return (elapsed * (100 - state.progress)) / state.progress;
}

const PHASE_LABEL: Record<ExportStudioState['jobs'][number]['phase'], string> = {
  queued: 'queued',
  rendering: 'render',
  fx: 'FX',
  writing: 'write',
  done: 'done',
  skipped: 'silent',
  error: 'error',
};

export function ExportPanel({
  isModuleLoaded,
  isDarkMode,
  moduleFileName,
  moduleDurationSeconds,
  numChannels,
  channelMuteMask,
  onToggleChannelMute,
  onExport,
  onCancelExport,
  onProbeExportModule,
  onStartCapture,
  onStopCapture,
  offlineExport,
  isExporting,
  captureState,
  isRecording,
  rendererBackend,
}: ExportPanelProps) {
  const captureSupport = useMemo(
    () => probeCanvasCaptureSupport(rendererBackend),
    [rendererBackend],
  );

  const mutedCount = channelMuteMask.filter(Boolean).length;
  const [exportRate, setExportRate] = useState<ExportSampleRate>(EXPORT_SAMPLE_RATE);
  const [target, setTarget] = useState<ExportTarget>('mix');
  const [formatIds, setFormatIds] = useState<FormatId[]>(['wav16']);
  const [dither, setDither] = useState(true);
  const [rangeChoice, setRangeChoice] = useState<RangeChoice>('full');
  const [markLoop, setMarkLoop] = useState(true);
  const [startOrder, setStartOrder] = useState(0);
  const [startRow, setStartRow] = useState(0);
  const [toSongEnd, setToSongEnd] = useState(true);
  const [endOrder, setEndOrder] = useState(1);
  const [endRow, setEndRow] = useState(0);
  // The A–B loop the Song Map marks (engine state; the panel needs no playhead data).
  const playerLoopRegion = usePlayerEngine((snap) => snap.loopRegion);
  const songStructure = usePlayerEngine((snap) => snap.songStructure);
  const [includeMix, setIncludeMix] = useState(true);
  const [skipSilentStems, setSkipSilentStems] = useState(true);
  const [packaging, setPackaging] = useState<'zip' | 'folder'>('zip');
  const canPickFolder = useMemo(() => supportsDirectoryPicker(), []);
  const [probed, setProbed] = useState<{ key: string; info: ExportModuleInfo | null; error: string | null } | null>(null);
  const [now, setNow] = useState(() => performance.now());

  // Channel names + metadata come from the module itself (a short worker probe per module).
  const probeKey = isModuleLoaded ? `${moduleFileName}:${numChannels}:${moduleDurationSeconds}` : '';
  useEffect(() => {
    if (!probeKey) return;
    let cancelled = false;
    onProbeExportModule().then(
      (info) => {
        if (!cancelled) setProbed({ key: probeKey, info, error: null });
      },
      (err: unknown) => {
        if (!cancelled) setProbed({ key: probeKey, info: null, error: err instanceof Error ? err.message : 'probe failed' });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [probeKey, onProbeExportModule]);

  useEffect(() => {
    if (offlineExport.stage !== 'rendering') return;
    const id = window.setInterval(() => setNow(performance.now()), 1000);
    return () => window.clearInterval(id);
  }, [offlineExport.stage]);

  const moduleInfo: ExportModuleInfo | null = useMemo(() => {
    if (!isModuleLoaded) return null;
    if (probed?.key === probeKey && probed.info) return probed.info;
    if (probed?.key === probeKey && probed.error) {
      // The probe failed: still export, with what the player already knows.
      return {
        numChannels,
        channelNames: [],
        title: '',
        artist: '',
        tracker: '',
        type: '',
        durationSeconds: moduleDurationSeconds,
      };
    }
    return null;
  }, [isModuleLoaded, probed, probeKey, numChannels, moduleDurationSeconds]);

  const orderCount = moduleInfo?.orders?.length ?? 0;
  const rowsOf = (order: number) => moduleInfo?.orders?.[order]?.rows ?? 256;
  const loopFromMap = useMemo(
    () => loopRegionToRegion(songStructure, playerLoopRegion, markLoop),
    [songStructure, playerLoopRegion, markLoop],
  );

  // A choice the current module (or the Song Map) can no longer offer falls back to the whole song.
  const choice: RangeChoice =
    (rangeChoice === 'song-loop' && !moduleInfo?.songLoop) ||
    (rangeChoice === 'loop-region' && !loopFromMap) ||
    (rangeChoice === 'order-row' && orderCount === 0)
      ? 'full'
      : rangeChoice;

  const range: ExportRange = useMemo(() => {
    switch (choice) {
      case 'song-loop':
        return moduleInfo?.songLoop
          ? { kind: 'region', region: { kind: 'song-loop', start: moduleInfo.songLoop.start, loopPoints: markLoop } }
          : { kind: 'full' };
      case 'loop-region':
        return loopFromMap ? { kind: 'region', region: loopFromMap } : { kind: 'full' };
      case 'order-row':
        return {
          kind: 'region',
          region: {
            kind: 'order-row',
            start: { order: startOrder, row: startRow },
            ...(toSongEnd ? {} : { end: { order: endOrder, row: endRow } }),
            loopPoints: markLoop,
          },
        };
      default:
        return { kind: 'full' };
    }
  }, [choice, moduleInfo, loopFromMap, markLoop, startOrder, startRow, toSongEnd, endOrder, endRow]);

  const settings: ExportStudioSettings | null = moduleInfo
    ? {
        target,
        range,
        formats: FORMAT_OPTIONS.filter((o) => formatIds.includes(o.id)).map((o) => o.spec(dither)),
        sampleRate: exportRate,
        module: moduleInfo,
        includeMix,
        skipSilentStems,
        packaging: canPickFolder ? packaging : 'zip',
      }
    : null;

  const planned = useMemo(() => {
    if (!settings) return { plan: null, error: null };
    try {
      return {
        plan: planExport(
          {
            target: settings.target,
            range: settings.range,
            formats: settings.formats,
            sampleRate: settings.sampleRate,
            module: settings.module,
            fileName: moduleFileName || 'export.mod',
            muteMask: channelMuteMask,
            includeMix: settings.includeMix,
          },
          { hardwareConcurrency: navigator.hardwareConcurrency },
        ),
        error: null,
      };
    } catch (err) {
      return { plan: null, error: err instanceof ExportPlanError ? err.message : 'Cannot plan this export' };
    }
    // settings is rebuilt every render; its inputs are the dependencies.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, formatIds, dither, exportRate, range, moduleInfo, includeMix, moduleFileName, channelMuteMask]);

  const { plan } = planned;
  // FLAC's size is an estimate; the zip guard uses what it can at most be (a zip has no ZIP64 fallback).
  const tooBigForZip = plan !== null && plan.bundle && settings?.packaging === 'zip' && plan.maxBytes >= ZIP_MAX_BYTES;
  const usesFlac = formatIds.some((id) => id.startsWith('flac'));
  const rangeIsRegion = choice !== 'full';
  const hasIntegerFormat = formatIds.some((id) => id !== 'wav32f');
  const songLoopAvailable = Boolean(moduleInfo?.songLoop);
  const loopRegionAvailable = loopFromMap !== null;
  const canExport = isModuleLoaded && !isExporting && !isRecording && settings !== null && plan !== null && !tooBigForZip;
  const eta = etaSeconds(offlineExport, now);

  const toggleFormat = (id: FormatId) => {
    setFormatIds((prev) => (prev.includes(id) ? prev.filter((f) => f !== id) : [...prev, id]));
  };

  const mutedText = isDarkMode ? 'text-gray-400' : 'text-gray-600';
  const labelText = isDarkMode ? 'text-gray-300' : 'text-gray-700';
  const selectClass = cn(
    'rounded border px-2 py-1 font-mono',
    isDarkMode ? 'bg-gray-800 border-white/10 text-gray-200' : 'bg-white border-gray-300 text-gray-800',
  );
  const segment = (active: boolean) =>
    cn(
      'flex-1 px-2 py-1 rounded text-xs font-medium border transition-colors disabled:opacity-50',
      active
        ? isDarkMode
          ? 'bg-cyan-800 border-cyan-500 text-white'
          : 'bg-cyan-600 border-cyan-600 text-white'
        : isDarkMode
          ? 'bg-gray-800 border-gray-600 text-gray-300 hover:bg-gray-700'
          : 'bg-gray-100 border-gray-300 text-gray-700 hover:bg-gray-200',
    );

  const exportLabel =
    target === 'mix'
      ? plan && plan.jobs[0]?.outputs.length === 1
        ? 'Export mix'
        : 'Export mix (zip)'
      : `Export ${plan ? plan.jobs.filter((j) => j.kind === 'stem').length : ''} stems`.replace('  ', ' ');

  return (
    <section
      className={cn(
        'rounded-xl border p-4 space-y-4 text-sm',
        isDarkMode ? 'bg-gray-900 border-white/10' : 'bg-white border-gray-200',
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className={cn('font-semibold', isDarkMode ? 'text-cyan-300' : 'text-cyan-700')}>
          Export Studio
        </h3>
        {isModuleLoaded && moduleDurationSeconds > 0 && (
          <span className={cn('text-xs font-mono', isDarkMode ? 'text-gray-400' : 'text-gray-500')}>
            {formatTime(moduleDurationSeconds)}
          </span>
        )}
      </div>

      <div className="space-y-3">
        <p className={cn('text-xs', mutedText)}>
          Offline render in a pool of workers (faster than realtime). Stems: one file per channel, every other
          channel muted — they sum back to the dry mix.
        </p>

        <div className="flex gap-1" role="radiogroup" aria-label="Export target">
          {(['mix', 'channel-stems'] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="radio"
              aria-checked={target === t}
              disabled={isExporting}
              onClick={() => setTarget(t)}
              className={segment(target === t)}
            >
              {t === 'mix' ? 'Mix' : 'Stems by channel'}
            </button>
          ))}
        </div>

        <fieldset className="space-y-1">
          <legend className={cn('text-xs font-medium', labelText)}>Formats</legend>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {FORMAT_OPTIONS.map(({ id, label }) => (
              <label key={id} className={cn('flex items-center gap-1 text-xs', labelText)}>
                <input
                  type="checkbox"
                  checked={formatIds.includes(id)}
                  disabled={isExporting}
                  onChange={() => toggleFormat(id)}
                />
                {label}
              </label>
            ))}
          </div>
          <label className={cn('flex items-center gap-1 text-xs', labelText)}>
            <input
              type="checkbox"
              checked={dither}
              disabled={isExporting || !hasIntegerFormat}
              onChange={(e) => setDither(e.target.checked)}
            />
            TPDF dither (16 / 24-bit)
          </label>
          {usesFlac && (
            <p className={cn('text-[11px]', mutedText)}>
              FLAC is lossless: it decodes to the same samples as the WAV of the same depth, in roughly half the
              space. Title, artist and encoder go in as Vorbis comments.
            </p>
          )}
        </fieldset>

        <fieldset className="space-y-1">
          <legend className={cn('text-xs font-medium', labelText)}>Range</legend>
          <div className="flex gap-1" role="radiogroup" aria-label="Export range">
            {(Object.keys(RANGE_LABELS) as RangeChoice[]).map((option) => {
              const disabled =
                isExporting ||
                (option === 'song-loop' && !songLoopAvailable) ||
                (option === 'loop-region' && !loopRegionAvailable) ||
                (option === 'order-row' && orderCount === 0);
              return (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={choice === option}
                  disabled={disabled}
                  title={
                    option === 'loop-region' && !loopRegionAvailable
                      ? 'Mark a loop in the Song Map first (Shift+click an order)'
                      : option === 'song-loop'
                        ? 'From where the song loops back to (its restart position, or the start) to its end'
                        : undefined
                  }
                  onClick={() => setRangeChoice(option)}
                  className={segment(choice === option)}
                >
                  {RANGE_LABELS[option]}
                </button>
              );
            })}
          </div>
          {choice === 'order-row' && (
            <div className={cn('space-y-1 text-xs', labelText)}>
              <div className="flex items-center gap-2">
                <span className="w-10">From</span>
                <label className="flex items-center gap-1">
                  order
                  <input
                    type="number"
                    min={0}
                    max={Math.max(0, orderCount - 1)}
                    value={startOrder}
                    disabled={isExporting}
                    aria-label="Start order"
                    onChange={(e) => {
                      const o = clampInt(e.target.value, 0, Math.max(0, orderCount - 1));
                      setStartOrder(o);
                      setStartRow((r) => Math.min(r, rowsOf(o) - 1));
                    }}
                    className={cn(selectClass, 'w-16')}
                  />
                </label>
                <label className="flex items-center gap-1">
                  row
                  <input
                    type="number"
                    min={0}
                    max={rowsOf(startOrder) - 1}
                    value={startRow}
                    disabled={isExporting}
                    aria-label="Start row"
                    onChange={(e) => setStartRow(clampInt(e.target.value, 0, rowsOf(startOrder) - 1))}
                    className={cn(selectClass, 'w-16')}
                  />
                </label>
              </div>
              <div className="flex items-center gap-2">
                <span className="w-10">To</span>
                <label className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={toSongEnd}
                    disabled={isExporting}
                    onChange={(e) => setToSongEnd(e.target.checked)}
                  />
                  end of song
                </label>
                {!toSongEnd && (
                  <>
                    <label className="flex items-center gap-1">
                      order
                      <input
                        type="number"
                        min={0}
                        max={Math.max(0, orderCount - 1)}
                        value={endOrder}
                        disabled={isExporting}
                        aria-label="End order"
                        onChange={(e) => {
                          const o = clampInt(e.target.value, 0, Math.max(0, orderCount - 1));
                          setEndOrder(o);
                          setEndRow((r) => Math.min(r, rowsOf(o) - 1));
                        }}
                        className={cn(selectClass, 'w-16')}
                      />
                    </label>
                    <label className="flex items-center gap-1">
                      row
                      <input
                        type="number"
                        min={0}
                        max={rowsOf(endOrder) - 1}
                        value={endRow}
                        disabled={isExporting}
                        aria-label="End row"
                        onChange={(e) => setEndRow(clampInt(e.target.value, 0, rowsOf(endOrder) - 1))}
                        className={cn(selectClass, 'w-16')}
                      />
                    </label>
                  </>
                )}
              </div>
              <p className={cn('text-[11px]', mutedText)}>The end is exclusive: the render stops where that row would start.</p>
            </div>
          )}
          {rangeIsRegion && (
            <>
              <label className={cn('flex items-center gap-1 text-xs', labelText)}>
                <input type="checkbox" checked={markLoop} disabled={isExporting} onChange={(e) => setMarkLoop(e.target.checked)} />
                Mark the region as a loop (WAV <code>smpl</code> chunk; FLAC loop tags)
              </label>
              <p className={cn('text-[11px]', mutedText)}>
                The render starts on the exact row and ends on the exact last frame. Notes still ringing at the start are
                not carried in, so a loop with long tails may click at its seam.
              </p>
            </>
          )}
        </fieldset>

        <label className={cn('flex items-center justify-between gap-2 text-xs', labelText)}>
          <span>Sample rate</span>
          <select
            value={exportRate}
            disabled={isExporting}
            onChange={(e) => setExportRate(Number(e.target.value) as ExportSampleRate)}
            className={selectClass}
          >
            {EXPORT_SAMPLE_RATE_OPTIONS.map(({ rate, label }) => (
              <option key={rate} value={rate}>{label}</option>
            ))}
          </select>
        </label>

        {target === 'channel-stems' && (
          <div className="space-y-1">
            <label className={cn('flex items-center gap-1 text-xs', labelText)}>
              <input type="checkbox" checked={includeMix} disabled={isExporting} onChange={(e) => setIncludeMix(e.target.checked)} />
              Include the mix
            </label>
            <label className={cn('flex items-center gap-1 text-xs', labelText)}>
              <input
                type="checkbox"
                checked={skipSilentStems}
                disabled={isExporting}
                onChange={(e) => setSkipSilentStems(e.target.checked)}
              />
              Leave out silent channels
            </label>
            {canPickFolder && (
              <label className={cn('flex items-center justify-between gap-2 text-xs', labelText)}>
                <span>Save as</span>
                <select
                  value={packaging}
                  disabled={isExporting}
                  onChange={(e) => setPackaging(e.target.value === 'folder' ? 'folder' : 'zip')}
                  className={selectClass}
                >
                  <option value="zip">One .zip</option>
                  <option value="folder">Files in a folder</option>
                </select>
              </label>
            )}
          </div>
        )}

        <p className={cn('text-[11px] font-mono', mutedText)} data-testid="export-estimate">
          {!isModuleLoaded
            ? 'No module loaded'
            : !moduleInfo
              ? 'Reading module…'
              : planned.error
                ? planned.error
                : plan
                  ? `${plan.jobs.reduce((n, j) => n + j.outputs.length, 0)} file(s) · ~${formatBytes(plan.estimatedBytes)}${usesFlac ? ' (FLAC varies with the music)' : ''} · ${formatDuration(plan.estimatedSeconds)} on ${plan.workers} worker${plan.workers === 1 ? '' : 's'}`
                  : ''}
        </p>
        {plan && rangeIsRegion && plan.jobs[0] && (
          <p className={cn('text-[11px] font-mono', mutedText)} data-testid="export-region">
            {plan.jobs[0].region ? `${formatOrderRow(plan.jobs[0].region.start)} → ${plan.jobs[0].region.end ? formatOrderRow(plan.jobs[0].region.end) : 'end of song'} · ` : ''}
            ~{formatTime(plan.jobs[0].startSeconds)}–{formatTime(plan.jobs[0].endSeconds ?? moduleDurationSeconds)} · {(plan.framesPerJob / settings!.sampleRate).toFixed(2)} s
          </p>
        )}
        {tooBigForZip && (
          <p className="text-xs text-amber-400 font-mono">
            Over 4 GB: too big for one zip{canPickFolder ? ' — save as files in a folder' : ' — pick fewer formats or a lower rate'}.
          </p>
        )}

        <div className="flex gap-2">
          <button
            type="button"
            disabled={!canExport}
            onClick={() => {
              if (settings) onExport(settings);
            }}
            className={cn(
              'flex-1 px-3 py-2 rounded-lg font-medium transition-colors disabled:opacity-50',
              isDarkMode
                ? 'bg-cyan-700 hover:bg-cyan-600 text-white'
                : 'bg-cyan-600 hover:bg-cyan-500 text-white',
            )}
          >
            {isExporting ? `Exporting… ${offlineExport.progress}%` : exportLabel}
          </button>
          {isExporting && (
            <button
              type="button"
              onClick={onCancelExport}
              className={cn(
                'px-3 py-2 rounded-lg font-medium transition-colors',
                isDarkMode ? 'bg-gray-700 hover:bg-gray-600 text-white' : 'bg-gray-200 hover:bg-gray-300 text-gray-800',
              )}
            >
              Cancel
            </button>
          )}
        </div>
        {offlineExport.message && (
          <p
            className={cn(
              'text-xs font-mono',
              offlineExport.stage === 'error'
                ? 'text-red-400'
                : isDarkMode
                  ? 'text-gray-400'
                  : 'text-gray-600',
            )}
          >
            {offlineExport.message}
            {eta !== null && ` · ${formatDuration(eta)} left`}
          </p>
        )}
        {offlineExport.jobs.length > 1 && (
          <ul className="max-h-48 overflow-y-auto space-y-1 pr-1" aria-label="Export jobs">
            {offlineExport.jobs.map((job) => (
              <li key={job.id} className="flex items-center gap-2 text-[11px] font-mono">
                <span className={cn('w-28 truncate', labelText)} title={job.label}>{job.label}</span>
                <span className={cn('flex-1 h-1.5 rounded overflow-hidden', isDarkMode ? 'bg-gray-800' : 'bg-gray-200')}>
                  <span
                    className={cn(
                      'block h-full transition-[width]',
                      job.phase === 'error' ? 'bg-red-500' : job.phase === 'skipped' ? 'bg-gray-500' : 'bg-cyan-500',
                    )}
                    style={{ width: `${Math.round(job.fraction * 100)}%` }}
                  />
                </span>
                <span className={cn('w-10 text-right', mutedText)}>{PHASE_LABEL[job.phase]}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {numChannels > 0 && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className={cn('text-xs font-medium', isDarkMode ? 'text-gray-300' : 'text-gray-700')}>
              Channel mute mask
            </span>
            <span className="text-[10px] font-mono text-gray-500">
              {mutedCount > 0 ? `${mutedCount} muted` : 'all on'}
            </span>
          </div>
          <p className={cn('text-[11px]', mutedText)}>Muted channels are left out of the mix and get no stem.</p>
          <div className="flex flex-wrap gap-1">
            {Array.from({ length: numChannels }, (_, i) => {
              const muted = channelMuteMask[i] === true;
              return (
                <button
                  key={i}
                  type="button"
                  onClick={() => onToggleChannelMute(i)}
                  className={cn(
                    'w-8 h-8 rounded text-xs font-mono border transition-colors',
                    muted
                      ? 'bg-red-900/60 border-red-500 text-red-200'
                      : isDarkMode
                        ? 'bg-gray-800 border-gray-600 text-gray-200 hover:bg-gray-700'
                        : 'bg-gray-100 border-gray-300 text-gray-700 hover:bg-gray-200',
                  )}
                  title={`${muted ? 'Unmute' : 'Mute'} channel ${i + 1}${moduleInfo?.channelNames[i] ? ` (${moduleInfo.channelNames[i]})` : ''}`}
                >
                  {i + 1}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="border-t border-white/10 pt-4 space-y-2">
        <p className={cn('text-xs', isDarkMode ? 'text-gray-400' : 'text-gray-600')}>
          Performance capture records the visualizer canvas + live audio mix via MediaRecorder.
        </p>
        {!captureSupport.captureStream && (
          <p className="text-xs text-amber-400 font-mono">
            {captureSupport.notes[0] ?? 'Canvas capture unavailable'}
          </p>
        )}
        <div className="flex gap-2">
          <button
            type="button"
            disabled={!isModuleLoaded || isExporting || isRecording || !captureSupport.captureStream}
            onClick={onStartCapture}
            className={cn(
              'flex-1 px-3 py-2 rounded-lg font-medium transition-colors disabled:opacity-50',
              isDarkMode
                ? 'bg-emerald-800 hover:bg-emerald-700 text-white'
                : 'bg-emerald-600 hover:bg-emerald-500 text-white',
            )}
          >
            Record clip
          </button>
          <button
            type="button"
            disabled={!isRecording}
            onClick={onStopCapture}
            className={cn(
              'px-3 py-2 rounded-lg font-medium transition-colors disabled:opacity-50',
              isDarkMode
                ? 'bg-gray-700 hover:bg-gray-600 text-white'
                : 'bg-gray-200 hover:bg-gray-300 text-gray-800',
            )}
          >
            Stop
          </button>
        </div>
        {isRecording && (
          <p className="text-xs font-mono text-red-400">
            ● REC {formatTime(captureState.elapsedSeconds)}
          </p>
        )}
        {captureState.message && !isRecording && captureState.stage !== 'idle' && (
          <p className="text-xs font-mono text-gray-400">{captureState.message}</p>
        )}
        <p className="text-[10px] text-gray-500 font-mono truncate" title={moduleFileName}>
          {moduleFileName || 'No module'}
        </p>
      </div>
    </section>
  );
}
