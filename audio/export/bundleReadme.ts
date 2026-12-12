/**
 * `README.txt` of an Export Studio bundle (#551): what the module is and every setting the
 * render used, so the bundle documents how to reproduce itself. Pure and deterministic — no
 * dates, so a re-export writes the same README.
 */
import { INTERPOLATION_SINC_LP } from '../../utils/openmptRenderParams';
import { describeRegion } from './regions';
import type { ExportFormatSpec, ExportJob, ExportPlan, ExportRequest } from './types';

export interface ReadmeJobSummary {
  job: ExportJob;
  /** Files written (empty when the stem was skipped as silent). */
  paths: string[];
  peak: number;
  frameCount: number;
  skippedSilent: boolean;
  /** The span the render covered, as libopenmpt resolved it (a region's positions). */
  span?: { startSeconds: number; endSeconds: number };
}

export interface ReadmeInput {
  request: ExportRequest;
  plan: ExportPlan;
  jobs: ReadmeJobSummary[];
  libopenmptVersion: string;
  /** libopenmpt glue+wasm content hash (the `?v=` key). */
  libopenmptAssetKey: string;
  /** Running app build (`<meta name="xasm-build">`), when known. */
  buildSha?: string | null;
  /** Human summary of the FX rack the mix went through, when it did. */
  fxSummary?: string | null;
}

export function describeFormat(format: ExportFormatSpec): string {
  if (format.container === 'flac') {
    return `FLAC ${format.bitDepth}-bit lossless${format.dither ? ', TPDF dither' : ', no dither'}`;
  }
  switch (format.sampleFormat) {
    case 'pcm16':
      return `WAV 16-bit PCM${format.dither ? ', TPDF dither' : ', no dither'}`;
    case 'pcm24':
      return `WAV 24-bit PCM${format.dither ? ', TPDF dither' : ', no dither'}`;
    case 'float32':
      return 'WAV 32-bit float';
  }
}

function formatSeconds(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  return `${m}:${s.toFixed(3).padStart(6, '0')}`;
}

function peakDb(peak: number): string {
  if (peak <= 0) return 'silent';
  const db = 20 * Math.log10(peak);
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)} dBFS${peak > 1 ? ' (CLIPS in integer formats)' : ''}`;
}

export function buildBundleReadme(input: ReadmeInput): string {
  const { request, plan } = input;
  const mod = request.module;
  const lines: string[] = [];
  const title = mod.title || request.fileName;
  lines.push(title, '='.repeat(Math.min(72, Math.max(3, title.length))), '');
  lines.push(`Module:        ${request.fileName}`);
  if (mod.artist) lines.push(`Artist:        ${mod.artist}`);
  if (mod.tracker) lines.push(`Tracker:       ${mod.tracker}`);
  if (mod.type) lines.push(`Format:        ${mod.type}`);
  lines.push(`Channels:      ${mod.numChannels}`);
  lines.push(`Duration:      ${formatSeconds(mod.durationSeconds)}`);
  lines.push('');

  lines.push('Render settings', '---------------');
  lines.push(`Renderer:      libopenmpt ${input.libopenmptVersion} (wasm ?v=${input.libopenmptAssetKey})`);
  if (input.buildSha) lines.push(`Player build:  ${input.buildSha}`);
  lines.push(`Sample rate:   ${request.sampleRate} Hz, stereo`);
  lines.push(`Interpolation: Sinc + low-pass (interpolation filter length ${INTERPOLATION_SINC_LP})`);
  lines.push('Stereo sep.:   libopenmpt default (100 %)');
  lines.push('Vol. ramping:  libopenmpt default');
  lines.push('Repeat:        song plays once (repeat count 0)');
  const first = plan.jobs[0];
  const region = first?.region;
  // What libopenmpt resolved (identical for every job of the plan), else the plan's own estimate.
  const resolved = input.jobs.find((j) => j.span)?.span;
  const span = (job: ExportJob) =>
    resolved ?? { startSeconds: job.startSeconds, endSeconds: job.endSeconds ?? mod.durationSeconds };
  if (region && first) {
    const s = span(first);
    lines.push(`Region:        ${describeRegion(region)}`);
    lines.push(`               ${formatSeconds(s.startSeconds)} – ${formatSeconds(s.endSeconds)} on the song's clock`);
    lines.push(
      first.loopWholeFile
        ? 'Loop points:   the whole file is marked as one forward loop (WAV smpl chunk; FLAC riff/smpl block + LOOPSTART / LOOPLENGTH tags)'
        : 'Loop points:   none',
    );
    lines.push('               Notes still ringing at the region start are not carried in: the loop is the region as rendered, it does not wrap its own tail');
  } else if (request.range.kind === 'full' || !first) {
    lines.push('Range:         whole song');
  } else {
    const s = span(first);
    lines.push(`Range:         ${formatSeconds(s.startSeconds)} – ${formatSeconds(s.endSeconds)}`);
    if (first.loopWholeFile) lines.push('Loop points:   the whole file is marked as one forward loop');
  }
  lines.push(`Formats:       ${request.formats.map(describeFormat).join('; ')}`);
  if (request.formats.some((f) => (f.container === 'flac' || f.sampleFormat !== 'float32') && f.dither)) {
    lines.push('Dither:        TPDF ±1 LSB, fixed seed (re-exports are bit-identical); exact silence is left undithered');
  }
  const muted = (request.muteMask ?? []).flatMap((m, i) => (m ? [i + 1] : []));
  lines.push(`Muted:         ${muted.length ? `channels ${muted.join(', ')}` : 'none'}`);
  lines.push(`FX rack:       ${request.fxOnMix ? `on the mix — ${input.fxSummary ?? 'on'}` : 'off'}; stems are dry`);
  lines.push('');

  lines.push('Files', '-----');
  for (const summary of input.jobs) {
    const what = summary.job.kind === 'mix' ? 'mix' : summary.job.label;
    if (summary.skippedSilent) {
      lines.push(`(skipped)  ${what}: digital silence over the range`);
      continue;
    }
    for (const path of summary.paths) lines.push(`${path}  — ${what}, peak ${peakDb(summary.peak)}`);
  }
  lines.push('');

  if (request.target === 'channel-stems') {
    lines.push(
      'Each stem is the module rendered with every other channel muted (libopenmpt interactive',
      'mute, so effects and timing are those of the full song). Dry stems sum to the dry mix to',
      'within float rounding; dithered integer files add their own ±1 LSB noise each.',
      '',
    );
  }
  lines.push('Exported with XASM-1 Player.', '');
  return lines.join('\n');
}
