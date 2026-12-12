/**
 * Export Studio (#551) contract, shared by the planner (main thread), the export worker and the
 * bundle writer. Pure types + constants: the worker imports this, so no DOM / React here.
 */
import type { ExportSampleRate, WavSampleFormat } from '../../utils/wavEncoder';

/** Bit depths the FLAC encoder writes (`audio/export/flacEncoder.ts`). */
export type FlacBitDepth = 16 | 24;

/** What gets rendered. Phase 1: the mix and per-channel stems. */
export type ExportTarget = 'mix' | 'channel-stems';

/** A pattern position: order-list index and row inside that order's pattern. */
export interface OrderRow {
  order: number;
  row: number;
}

/**
 * `song-loop`: where the song loops back to (its restart position, or the start) to its end.
 * `loop-region`: the A–B span of orders marked in the Song Map.
 * `order-row`: a range typed in as order / row positions.
 */
export type ExportRegionKind = 'song-loop' | 'loop-region' | 'order-row';

/**
 * A region of the song picked by position, not by time (#551, phase 2). The worker resolves the
 * positions on libopenmpt's own clock (`set_position_order_row` + `get_position_seconds`), so the
 * render starts on the exact row boundary; `start` / `end` here are what the README records and
 * what the planner's estimate uses (see `approximateRegionSeconds`).
 */
export interface ExportRegion {
  kind: ExportRegionKind;
  start: OrderRow;
  /** Exclusive: the render stops where this row would start. Absent = the end of the song. */
  end?: OrderRow;
  /**
   * Write the region as a loop: a `smpl` chunk in WAV, an APPLICATION `riff` `smpl` block plus
   * `LOOPSTART` / `LOOPLENGTH` comments in FLAC. The loop is the whole file.
   */
  loopPoints: boolean;
}

export type ExportRange =
  | { kind: 'full' }
  /** A seconds range; `end` is exclusive. */
  | { kind: 'seconds'; startSeconds: number; endSeconds: number; loopPoints?: boolean }
  /** An order/row range or the song's loop (the loop-back target to the end of the song). */
  | { kind: 'region'; region: ExportRegion };

/** One output format. */
export interface WavFormatSpec {
  container: 'wav';
  sampleFormat: WavSampleFormat;
  /** TPDF dither for the integer formats (ignored for float). */
  dither: boolean;
}

/** FLAC (#551, phase 2): lossless, 16 or 24-bit, Vorbis comments, optional loop metadata. */
export interface FlacFormatSpec {
  container: 'flac';
  bitDepth: FlacBitDepth;
  /** TPDF dither before quantizing (the same quantizer as the WAV path). */
  dither: boolean;
}

/** Opus / AAC (WebCodecs) join this union in a later phase. */
export type ExportFormatSpec = WavFormatSpec | FlacFormatSpec;

/** Module facts the export needs, read in the worker (`probe`). */
export interface ExportModuleInfo {
  numChannels: number;
  channelNames: string[];
  title: string;
  artist: string;
  tracker: string;
  type: string;
  durationSeconds: number;
  /**
   * The order list with each order's first-visit time (null when playback never reaches it), for
   * the region picker and the planner's estimates. Absent when the probe could not walk the song.
   */
  orders?: ExportOrderInfo[];
  /**
   * Where the song loops back to: its restart position, a jump back, or its first row when it
   * just runs off its end (then the loop is the whole song). Null when the walk could not tell
   * (a pathological song); absent when the probe did not run.
   */
  songLoop?: ExportSongLoop | null;
}

export interface ExportOrderInfo {
  pattern: number;
  rows: number;
  /** Seconds on libopenmpt's clock at the first visit of this order's row 0, or null. */
  startSeconds: number | null;
}

export interface ExportSongLoop {
  /** The row playback jumps back to when the song repeats. */
  start: OrderRow;
  /** Seconds at `start`, and at the end of the song. */
  startSeconds: number;
  endSeconds: number;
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
  /**
   * A region picked by position: the worker resolves it to exact seconds (and the job result
   * reports them); `startSeconds` / `endSeconds` above are the planner's estimate of the same.
   */
  region?: ExportRegion;
  /**
   * Write loop metadata marking the whole file as the loop (frames 0 … the frames actually
   * rendered): `smpl` in WAV, the `riff` block + LOOPSTART / LOOPLENGTH in FLAC.
   */
  loopWholeFile?: boolean;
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
  /** Sum of every output's expected size, headers included (FLAC: a typical-music ratio). */
  estimatedBytes: number;
  /** Largest the outputs can be (FLAC: never beyond its PCM + framing): what the 4 GiB zip guard uses. */
  maxBytes: number;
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
  /** The seconds the render actually covered (a region's positions, resolved). */
  startSeconds?: number;
  endSeconds?: number;
  /** Wall time the worker spent on the job. */
  elapsedMs: number;
}

/**
 * What the export panel asks for; the app adds the module bytes, the live mutes and the FX rack
 * to make an `ExportRequest`.
 */
export interface ExportStudioSettings {
  target: ExportTarget;
  /** Whole song (default), the song's loop, or an order/row range. */
  range: ExportRange;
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
