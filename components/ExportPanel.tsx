import { useEffect, useMemo, useState } from 'react';
import { cn } from '../utils/cn';
import type { ExportStudioState } from '../hooks/useExportStudio';
import type { PerformanceCaptureState } from '../hooks/usePerformanceCapture';
import type { PatternRendererBackend } from '../src/renderers/types';
import { probeCanvasCaptureSupport } from '../utils/performanceCapture';
import {
  EXPORT_SAMPLE_RATE,
  EXPORT_SAMPLE_RATE_OPTIONS,
  WAV_SAMPLE_FORMAT_OPTIONS,
  type ExportSampleRate,
  type WavSampleFormat,
} from '../utils/wavEncoder';
import { ExportPlanError, planExport } from '../audio/export/exportPlanner';
import type { ExportModuleInfo, ExportStudioSettings, ExportTarget } from '../audio/export/types';
import { ZIP_MAX_BYTES } from '../audio/export/types';
import { supportsDirectoryPicker } from '../audio/export/bundleSink';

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

function formatDuration(seconds: number): string {
  if (seconds < 1) return '<1 s';
  if (seconds < 90) return `${Math.round(seconds)} s`;
  return `${Math.round(seconds / 60)} min`;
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
  const [sampleFormats, setSampleFormats] = useState<WavSampleFormat[]>(['pcm16']);
  const [dither, setDither] = useState(true);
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

  const settings: ExportStudioSettings | null = moduleInfo
    ? {
        target,
        formats: WAV_SAMPLE_FORMAT_OPTIONS.filter((o) => sampleFormats.includes(o.format)).map((o) => ({
          container: 'wav' as const,
          sampleFormat: o.format,
          dither,
        })),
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
            range: { kind: 'full' },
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
  }, [target, sampleFormats, dither, exportRate, moduleInfo, includeMix, moduleFileName, channelMuteMask]);

  const { plan } = planned;
  const tooBigForZip = plan !== null && plan.bundle && settings?.packaging === 'zip' && plan.estimatedBytes >= ZIP_MAX_BYTES;
  const canExport = isModuleLoaded && !isExporting && !isRecording && settings !== null && plan !== null && !tooBigForZip;
  const eta = etaSeconds(offlineExport, now);

  const toggleFormat = (format: WavSampleFormat) => {
    setSampleFormats((prev) =>
      prev.includes(format) ? prev.filter((f) => f !== format) : [...prev, format],
    );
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
            {WAV_SAMPLE_FORMAT_OPTIONS.map(({ format, label }) => (
              <label key={format} className={cn('flex items-center gap-1 text-xs', labelText)}>
                <input
                  type="checkbox"
                  checked={sampleFormats.includes(format)}
                  disabled={isExporting}
                  onChange={() => toggleFormat(format)}
                />
                WAV {label}
              </label>
            ))}
          </div>
          <label className={cn('flex items-center gap-1 text-xs', labelText)}>
            <input
              type="checkbox"
              checked={dither}
              disabled={isExporting || !sampleFormats.some((f) => f !== 'float32')}
              onChange={(e) => setDither(e.target.checked)}
            />
            TPDF dither (16 / 24-bit)
          </label>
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
                  ? `${plan.jobs.reduce((n, j) => n + j.outputs.length, 0)} file(s) · ~${formatBytes(plan.estimatedBytes)} · ~${formatDuration(plan.estimatedSeconds)} on ${plan.workers} worker${plan.workers === 1 ? '' : 's'}`
                  : ''}
        </p>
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
            {eta !== null && ` · ~${formatDuration(eta)} left`}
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
