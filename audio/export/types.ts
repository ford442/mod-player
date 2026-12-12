/**
 * Export Studio (#551) contract, shared by the planner (main thread), the export worker and the
 * bundle writer. Pure types + constants: the worker imports this, so no DOM / React here.
 */
import type { ExportSampleRate, WavSampleFormat } from '../../utils/wavEncoder';

/** What gets rendered. Phase 1: the mix and per-channel stems. */
export type ExportTarget = 'mix' | 'channel-stems';

export type ExportRange =
  | { kind: 'full' }
  /** A seconds range (e.g. the loop region); `end` is exclusive. */
  | { kind: 'seconds'; startSeconds: number; endSeconds: number };

/** One output format. Phase 1 has WAV only; FLAC / Opus / AAC join this union in phase 2. */
export interface WavFormatSpec {
  container: 'wav';
  sampleFormat: WavSampleFormat;
  /** TPDF dither for the integer formats (ignored for float). */
  dither: boolean;
}

export type ExportFormatSpec = WavFormatSpec;

/** Module facts the export needs, read in the worker (`probe`). */
export interface ExportModuleInfo {
  numChannels: number;
  channelNames: string[];
  title: string;
  artist: string;
  tracker: string;
  type: string;
  durationSeconds: number;
}

export interface ExportRequest {
  target: ExportTarget;
  range: ExportRange;
  /** At least one; each job encodes every format from one render. */
  formats: ExportFormatSpec[];
  sampleRate: ExportSampleRate;
  module: ExportModuleInfo;
  /** Module file name, for output names (`<base>.wav`, `<base>-stems.zip`). */
  fileName: string;
  /**
   * The live channel mutes. The mix obeys them; with stems, a muted channel gets no stem (the
   * mask doubles as the stem selection).
   */
  muteMask?: boolean[];
  /** Stems: also render the mix into the bundle. Default true. */
  includeMix?: boolean;
  /** Render the mix through the FX rack (#453). Stems are always dry in phase 1. */
  fxOnMix?: boolean;
}

export interface ExportJobOutput {
  format: ExportFormatSpec;
  /** Path inside the bundle, or the download name for a single-file export. */
  path: string;
}

export interface ExportJob {
  /** Stable, deterministic id: `mix`, `stem-01`… */
  id: string;
  kind: 'mix' | 'stem';
  label: string;
  /** Stems: the soloed channel (0-based). */
  channel?: number;
  /** Channels to mute for this render (absent = none). */
  muteMask?: boolean[];
  startSeconds: number;
  /** Exclusive; undefined = to the end of the song. */
  endSeconds?: number;
  sampleRate: ExportSampleRate;
  outputs: ExportJobOutput[];
  /** Mix through the FX rack: the worker returns dry PCM and the main thread processes it. */
  fx: boolean;
}

export interface ExportPlan {
  jobs: ExportJob[];
  /** True when the result is a multi-file bundle (zip / folder), false for one file. */
  bundle: boolean;
  /** `<base>-stems` (bundle) or the single output's file name. */
  name: string;
  /** Frames each job renders (the range at the export rate). */
  framesPerJob: number;
  /** Sum of every output's size, headers included. */
  estimatedBytes: number;
  /** Rough wall time with `workers` workers, before the first job reports a real speed. */
  estimatedSeconds: number;
  workers: number;
}

/** One finished output of a job, as the worker returns it. */
export interface ExportJobFile {
  path: string;
  blob: Blob;
}

export interface ExportJobResult {
  jobId: string;
  files: ExportJobFile[];
  frameCount: number;
  /** Largest |sample| of the float render (0 = digital silence). */
  peak: number;
  metadataDurationSeconds: number;
  renderedDurationSeconds: number;
  /** Wall time the worker spent on the job. */
  elapsedMs: number;
}

/**
 * What the export panel asks for; the app adds the module bytes, the live mutes and the FX rack
 * to make an `ExportRequest`.
 */
export interface ExportStudioSettings {
  target: ExportTarget;
  formats: ExportFormatSpec[];
  sampleRate: ExportSampleRate;
  module: ExportModuleInfo;
  includeMix: boolean;
  skipSilentStems: boolean;
  /** Multi-file results: one zip, or files into a picked folder (no 4 GiB limit). */
  packaging: 'zip' | 'folder';
}

/** Upper bound on export workers (#551). */
export const MAX_EXPORT_WORKERS = 6;

/** fflate writes no ZIP64: an entry and the whole archive must stay below 4 GiB. */
export const ZIP_MAX_BYTES = 0xffff_ffff;
