/**
 * Export Studio planner (#551). Pure: turns a request (target × range × formats) into the job
 * graph the worker pool runs. Same request in, same jobs out — ids, paths and order are
 * deterministic, so a re-export lands in the same files.
 *
 * Each job is one offline render; every format of a job is encoded from that one render.
 */
import { wavBytesPerSample } from '../../utils/wavEncoder';
import {
  MAX_EXPORT_WORKERS,
  type ExportFormatSpec,
  type ExportJob,
  type ExportJobOutput,
  type ExportPlan,
  type ExportRequest,
} from './types';

/** Header + LIST + smpl allowance per file. */
const FILE_OVERHEAD_BYTES = 512;

/**
 * Assumed offline speed of one worker, × realtime, for the estimate shown before a render
 * starts (sinc interpolation at 48 kHz renders a busy module at ~50–100× on a desktop core).
 * The panel switches to a measured ETA once jobs report progress.
 */
export const ASSUMED_RENDER_SPEED = 50;

const MAX_NAME_LENGTH = 40;

export class ExportPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExportPlanError';
  }
}

/** A mask that mutes every channel except `channel`. */
export function soloMuteMask(numChannels: number, channel: number): boolean[] {
  return Array.from({ length: numChannels }, (_, i) => i !== channel);
}

/** Workers for `jobCount` jobs: min(hardwareConcurrency − 1, 6, jobs), at least one. */
export function exportWorkerCount(jobCount: number, hardwareConcurrency: number): number {
  const cores = Number.isFinite(hardwareConcurrency) && hardwareConcurrency > 0 ? Math.floor(hardwareConcurrency) : 2;
  return Math.max(1, Math.min(cores - 1, MAX_EXPORT_WORKERS, jobCount));
}

/** A file-name-safe version of a channel / module name ('' when nothing usable is left). */
export function sanitizeFileComponent(name: string): string {
  let out = '';
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 32 || code === 127 || '<>:"/\\|?*'.includes(ch) ? '_' : ch;
  }
  out = out.replace(/\s+/g, ' ').trim().replace(/^\.+/, '').replace(/[. ]+$/, '');
  return out.slice(0, MAX_NAME_LENGTH).trim();
}

/** Base name of a module file without its directory or extension. */
export function moduleBaseName(fileName: string): string {
  const slash = Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\'));
  const leaf = slash >= 0 ? fileName.slice(slash + 1) : fileName;
  return sanitizeFileComponent(leaf.replace(/\.[^.]+$/, '')) || 'export';
}

function extensionOf(format: ExportFormatSpec): string {
  switch (format.container) {
    case 'wav':
      return 'wav';
  }
}

function formatSuffix(format: ExportFormatSpec): string {
  switch (format.sampleFormat) {
    case 'pcm16':
      return '16bit';
    case 'pcm24':
      return '24bit';
    case 'float32':
      return '32f';
  }
}

function formatKey(format: ExportFormatSpec): string {
  return `${format.container}:${format.sampleFormat}`;
}

/** Bytes per stereo frame of a format (lossless PCM: exact). */
export function bytesPerFrame(format: ExportFormatSpec): number {
  return 2 * wavBytesPerSample(format.sampleFormat);
}

function outputsFor(stem: string, formats: readonly ExportFormatSpec[]): ExportJobOutput[] {
  const extCounts = new Map<string, number>();
  for (const f of formats) extCounts.set(extensionOf(f), (extCounts.get(extensionOf(f)) ?? 0) + 1);
  return formats.map((format) => {
    const ext = extensionOf(format);
    // Only disambiguate when two formats would share a name (16-bit + 32f WAV).
    const suffix = (extCounts.get(ext) ?? 0) > 1 ? `-${formatSuffix(format)}` : '';
    return { format, path: `${stem}${suffix}.${ext}` };
  });
}

/** Stem file stem: `stems/NN-<channel name>` (NN 1-based, zero-padded to the channel count). */
export function stemFileStem(channel: number, numChannels: number, channelName: string | undefined): string {
  const width = Math.max(2, String(numChannels).length);
  const number = String(channel + 1).padStart(width, '0');
  const name = sanitizeFileComponent(channelName ?? '') || `channel ${channel + 1}`;
  return `stems/${number}-${name}`;
}

export function planExport(request: ExportRequest, options: { hardwareConcurrency?: number } = {}): ExportPlan {
  const { module } = request;
  if (request.formats.length === 0) throw new ExportPlanError('Pick at least one format');

  // One render per job encodes every format; the same format twice would collide.
  const seen = new Set<string>();
  const formats = request.formats.filter((f) => {
    const key = formatKey(f);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const duration = Math.max(0, module.durationSeconds);
  let startSeconds = 0;
  let endSeconds: number | undefined;
  if (request.range.kind === 'seconds') {
    startSeconds = Math.min(Math.max(0, request.range.startSeconds), duration);
    endSeconds = Math.min(Math.max(startSeconds, request.range.endSeconds), duration);
    if (!(endSeconds > startSeconds)) throw new ExportPlanError('The export range is empty');
  }
  const rangeSeconds = (endSeconds ?? duration) - startSeconds;
  const framesPerJob = Math.ceil(rangeSeconds * request.sampleRate);

  const numChannels = module.numChannels;
  const liveMask = request.muteMask ?? [];
  const mixMask = liveMask.slice(0, numChannels).some(Boolean) ? liveMask.slice(0, numChannels) : undefined;
  const base = moduleBaseName(request.fileName);

  const common = {
    startSeconds,
    ...(endSeconds !== undefined ? { endSeconds } : {}),
    sampleRate: request.sampleRate,
  };

  const jobs: ExportJob[] = [];
  let bundle: boolean;
  let name: string;

  if (request.target === 'mix') {
    bundle = formats.length > 1;
    name = bundle ? `${base}-export` : `${base}.${extensionOf(formats[0]!)}`;
    jobs.push({
      id: 'mix',
      kind: 'mix',
      label: 'Mix',
      ...(mixMask ? { muteMask: mixMask } : {}),
      ...common,
      outputs: outputsFor(bundle ? 'mix' : base, formats),
      fx: request.fxOnMix === true,
    });
  } else {
    if (numChannels < 1) throw new ExportPlanError('The module has no channels');
    const stemChannels = Array.from({ length: numChannels }, (_, ch) => ch).filter((ch) => liveMask[ch] !== true);
    if (stemChannels.length === 0) throw new ExportPlanError('Every channel is muted: no stems to export');
    bundle = true;
    name = `${base}-stems`;
    if (request.includeMix !== false) {
      jobs.push({
        id: 'mix',
        kind: 'mix',
        label: 'Mix',
        ...(mixMask ? { muteMask: mixMask } : {}),
        ...common,
        outputs: outputsFor('mix', formats),
        fx: request.fxOnMix === true,
      });
    }
    const width = Math.max(2, String(numChannels).length);
    for (const ch of stemChannels) {
      const channelName = module.channelNames[ch]?.trim() ?? '';
      jobs.push({
        id: `stem-${String(ch + 1).padStart(width, '0')}`,
        kind: 'stem',
        label: channelName ? `Ch ${ch + 1} · ${channelName}` : `Ch ${ch + 1}`,
        channel: ch,
        muteMask: soloMuteMask(numChannels, ch),
        ...common,
        outputs: outputsFor(stemFileStem(ch, numChannels, channelName), formats),
        fx: false,
      });
    }
  }

  const estimatedBytes = jobs.reduce(
    (total, job) =>
      total + job.outputs.reduce((n, o) => n + FILE_OVERHEAD_BYTES + framesPerJob * bytesPerFrame(o.format), 0),
    0,
  );
  const workers = exportWorkerCount(jobs.length, options.hardwareConcurrency ?? 4);
  const waves = Math.ceil(jobs.length / workers);
  const estimatedSeconds = (waves * rangeSeconds) / ASSUMED_RENDER_SPEED;

  return { jobs, bundle, name, framesPerJob, estimatedBytes, estimatedSeconds, workers };
}
