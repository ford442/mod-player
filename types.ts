// Core type definitions for MOD Player

import type { InstrumentTable } from './types/instruments';

export interface PatternCell {
  type: 'note' | 'instrument' | 'effect' | 'empty';
  text: string;
  note?: number | undefined;
  inst?: number | undefined;
  volCmd?: number | undefined;
  volVal?: number | undefined;
  effCmd?: number | undefined;
  effVal?: number | undefined;
  // Note duration fields (computed by calculateNoteDurations in gpuPacking.ts)
  noteDuration?: number | undefined;
  isSustained?: boolean | undefined;
  isTrigger?: boolean | undefined;
}

export interface PatternRow {
  cells: PatternCell[];
}

export interface PatternMatrix {
  order: number;
  patternIndex: number;
  numRows: number;
  numChannels: number;
  rows: PatternCell[][];
  /**
   * Content revision: 0 / absent for a matrix as parsed, bumped by every edit
   * (`PlayerEngine.replacePatternMatrix`). GPU caches key on it, since an edit keeps the
   * pattern index and dimensions.
   */
  revision?: number;
}

export interface ChannelShadowState {
  volume: number;
  pan: number;
  freq: number;
  trigger: number;
  noteAge: number;
  activeEffect: number;
  effectValue: number;
  isMuted: number;
}

export interface ModuleInfo {
  title: string;
  order: number;
  row: number;
  bpm: number;
  numChannels: number;
}

export interface ModuleMetadata {
  title: string;
  artist: string;
  tracker: string;
  numChannels: number;
  numOrders: number;
  numPatterns: number;
  numInstruments: number;
  instruments: string[];
  numSamples: number;
  samples: string[];
  format: string;
  durationSeconds: number;
  currentBpm: number;
}

export interface LibOpenMPT {
  _malloc: (size: number) => number;
  _free: (ptr: number) => void;
  _openmpt_module_create_from_memory2: (
    bufferPtr: number,
    bufferSize: number,
    logFunc: number,
    errorFunc: number,
    errorCodePtr: number,
    errorMsgPtr: number,
    ctls: number,
    reserved1: number,
    reserved2: number
  ) => number;
  _openmpt_module_destroy: (modPtr: number) => void;
  _openmpt_module_get_metadata: (modPtr: number, keyPtr: number) => number;
  _openmpt_free_string: (strPtr: number) => void;
  _openmpt_module_get_pattern_num_rows: (modPtr: number, patternIndex: number) => number;
  _openmpt_module_get_num_channels: (modPtr: number) => number;
  _openmpt_module_get_pattern_row_channel_command: (
    modPtr: number,
    patternIndex: number,
    row: number,
    channel: number,
    command: number
  ) => number;
  _openmpt_module_get_current_order: (modPtr: number) => number;
  _openmpt_module_get_current_row: (modPtr: number) => number;
  _openmpt_module_get_position_seconds: (modPtr: number) => number;
  _openmpt_module_get_duration_seconds: (modPtr: number) => number;
  _openmpt_module_get_num_orders: (modPtr: number) => number;
  _openmpt_module_get_order_pattern: (modPtr: number, order: number) => number;
  _openmpt_module_get_current_estimated_bpm: (modPtr: number) => number;
  _openmpt_module_get_current_speed: (modPtr: number) => number;
  /** Tracker tempo as a double (libopenmpt ≥ 0.7); the song map's tempo lane reads it. */
  _openmpt_module_get_current_tempo2?: (modPtr: number) => number;
  _openmpt_module_get_num_patterns?: (modPtr: number) => number;
  _openmpt_module_get_current_channel_vu_mono: (modPtr: number, channel: number) => number;
  _openmpt_module_get_num_instruments: (modPtr: number) => number;
  _openmpt_module_get_instrument_name: (modPtr: number, index: number) => number;
  _openmpt_module_get_num_samples: (modPtr: number) => number;
  _openmpt_module_get_sample_name: (modPtr: number, index: number) => number;
  /** Channel names (Export Studio stem names, #551). */
  _openmpt_module_get_channel_name?: (modPtr: number, index: number) => number;
  _openmpt_module_set_position_order_row: (
    modPtr: number,
    order: number,
    row: number
  ) => void;
  _openmpt_module_read_float_stereo: (
    modPtr: number,
    sampleRate: number,
    count: number,
    leftPtr: number,
    rightPtr: number
  ) => number;
  _openmpt_module_set_render_param: (
    modPtr: number,
    param: number,
    value: number
  ) => void;
  _openmpt_module_set_position_seconds: (modPtr: number, seconds: number) => void;
  _openmpt_module_set_repeat_count: (modPtr: number, count: number) => void;
  UTF8ToString: (ptr: number) => string;
  stringToUTF8: (str: string) => number;
  HEAPU8: Uint8Array;
  HEAPF32: Float32Array;
}

// Web Worker parse protocol. One warm worker serves every parse of a page session, so each request
// carries an id and every reply (progress, parsed, error) echoes it. A reply with no id is a
// worker-level failure that concerns every request in flight.
export interface WorkerParseRequest {
  type: 'parse';
  /** Set by the parser client (utils/parserWorker.ts); echoed on every reply to this request. */
  id?: number;
  fileData: Uint8Array;
  fileName: string;
  /**
   * Set by the parser client when parser logging is on (`?debug=parser`). The worker cannot read
   * the page URL or localStorage, so the main thread has to tell it.
   */
  debug?: boolean;
}

export interface WorkerParseMetadata {
  title: string;
  numOrders: number;
  numChannels: number;
  initialBpm: number;
  durationSeconds: number;
  totalPatternRows: number;
  numInstruments: number;
  instruments: string[];
  numSamples: number;
  samples: string[];
  /** libopenmpt metadata key `type` (e.g. "mod", "xm"). */
  format: string;
  comments: string;
}

export interface WorkerParseResponse {
  type: 'parsed';
  id?: number;
  patternMatrices: PatternMatrix[];
  metadata: WorkerParseMetadata;
  instrumentTable?: InstrumentTable;
}

export interface WorkerParseError {
  type: 'error';
  id?: number;
  message: string;
}

export interface WorkerParseProgress {
  type: 'progress';
  id?: number;
  stage: 'fetch' | 'wasm' | 'patterns' | 'instruments';
}

export type WorkerParseMessage = WorkerParseRequest;
export type WorkerParseResult = WorkerParseResponse | WorkerParseError | WorkerParseProgress;

export interface PlaybackState {
  playheadRow: number;
  currentOrder: number;
  timeSec: number;
  beatPhase: number;
  kickTrigger: number;
  grooveAmount: number;
  lastUpdateTimestamp: number;
}

export interface MediaItem {
  id: string;
  kind: 'video' | 'image' | 'gif';
  url: string;
  fileName: string;
  mimeType: string;
  loop?: boolean;
  muted?: boolean;
  fit?: 'cover' | 'contain' | 'fill' | 'none';
  isObjectUrl?: boolean;
}

export interface PlayheadDebugSnapshot {
  sampleRow: number;
  predictedRow: number;
  smoothedRow: number;
  dtSec: number;
  rowsPerSec: number;
  /** smoothedRow − sampleRow */
  predictionLagRows: number;
  driftMs: number;
  mode: string;
  /** Peak |lag| observed this session (debug only). */
  maxAbsLagRows?: number;
  /** Measured worklet position postMessage rate (Hz). */
  positionReportHz?: number;
  /** Clock behind the heard time: `getOutputTimestamp()` or the latency formula (#492). */
  heardTimeSource?: import('./utils/playheadPrediction').HeardTimeSource;
  /** `currentTime − heardTime`: the output delay the playhead compensates (ms). */
  outputDelayMs?: number;
}

/**
 * Rolling AudioWorklet `process()` timing snapshot (?audioDiag=1).
 *
 * Each quantum is 128 frames (~2.7 ms at the locked 48 kHz); `budgetMs` is that deadline.
 * `wrap*` fields cover only the quanta where the row counter went backwards —
 * a pattern wrap or order change — which is where hitches are reported.
 */
export interface AudioDiagSnapshot {
  /** Wall-clock deadline for one quantum (ms). */
  budgetMs: number;
  /** Quanta covered by the most recent report window (~16 ms). */
  quanta: number;
  avgProcessMs: number;
  maxProcessMs: number;
  /** Quanta in the window that exceeded budgetMs. */
  overruns: number;
  /** Cumulative totals since diagnostics were enabled. */
  totalQuanta: number;
  totalOverruns: number;
  /** Worst process() duration observed on a pattern-boundary quantum. */
  wrapMaxProcessMs: number;
  wraps: number;
  wrapOverruns: number;
  order: number;
  row: number;
  /** Worst process() duration observed in any window since enable. */
  sessionMaxProcessMs: number;
  /** Location of the worst quantum in the most recent window. */
  lastSlowMs?: number;
  lastSlowOrder?: number;
  lastSlowRow?: number;
  pcmEnabled?: boolean;
  audioLite?: boolean;
  /**
   * First wrap windows' process() max (ms). Compare wrap-0 vs wrap-N for
   * mixer/GetLength growth. Capped (16).
   */
  wrapProcessMs?: number[];
  /** Worst scheduling gap since enable (callback arrived late), ms. */
  maxCallbackGapMs?: number;
  heapBytes?: number;
  heapMoves?: number;
  playingChannels?: number;
  /** Session-worst wall-clock gap between two process() calls (ms) — a blocked audio thread (#513). */
  maxWallGapMs?: number;
  /** Session-worst audio-thread time spent bringing in a module (ms): create + destroy in-worklet, the swap otherwise. */
  loadBlockMs?: number;
  /** Latest report: loads are created on the create worker (#513). */
  createThread?: boolean;
  /** performance.now() of the last report received on the main thread. */
  updatedAt: number;
}

/**
 * Main-thread / GPU cost at pattern (order) changes (?patternDiag=1 or ?audioDiag=1).
 * Complements AudioDiagSnapshot, which only times the worklet quantum.
 */
export type PatternDiagSnapshot = import('./utils/patternBoundaryDiag').PatternDiagSnapshot;

export interface SyncDebugInfo {
  mode: string;
  bufferMs: number;
  driftMs: number;
  row: number;
  starvationCount: number;

  // AUDIO-001 Enhanced diagnostics
  audioContextState: string;
  sampleRate: number;
  baseLatency: number;
  outputLatency: number;
  workletSupported: boolean;
  wasmSupported: boolean;
  driftAccumulator: number;
  lastCorrectedTime: number;
  lastWorkletUpdate: number;
  seekPending: boolean;
  bufferHealth?: number;
  /** Clock behind the playhead's heard time (worklet engines): output timestamp or latency formula. */
  heardTimeSource?: import('./utils/playheadPrediction').HeardTimeSource;

  // Playhead prediction (when debug enabled)
  sampleRow?: number;
  predictedRow?: number;
  smoothedRow?: number;
  dtSec?: number;
  rowsPerSec?: number;
  predictionLagRows?: number;
}

// Window extensions
declare global {
  interface Window {
    /** Set by the libopenmpt glue `<script>` index.html loads (vite-plugins/libopenmptHtml.ts) — absent if it failed. */
    libopenmptReady?: Promise<LibOpenMPT>;
    libopenmpt: LibOpenMPT;
    _libopenmptReject?: (reason: Error) => void;
    webkitAudioContext?: typeof AudioContext;
    /** Force pattern renderer backend: `webgpu` | `webgl2` | `html` */
    DEBUG_RENDERER?: 'webgpu' | 'webgl2' | 'html';
    /** Agent/CI handle — set by the active pattern renderer */
    currentPatternRenderer: import('./src/renderers/types').CurrentPatternRenderer | null;
    /** Live playhead prediction snapshot (when debug enabled) */
    __PLAYHEAD_DEBUG__?: PlayheadDebugSnapshot;
    /** Worklet process() timing snapshot (when ?audioDiag=1) */
    __AUDIO_DIAG__?: AudioDiagSnapshot;
    /** Main-thread/GPU pattern-boundary timings (when ?patternDiag=1 or ?audioDiag=1) */
    __PATTERN_DIAG__?: PatternDiagSnapshot;
    /** The page's PlayerEngine, in dev builds only (#492) — for the console and headless debugging. */
    __PLAYER_ENGINE__?: import('./audio/engine/PlayerEngine').PlayerEngine;
    /** Error-boundary test hook (#564, utils/renderFaultInjection.ts): throw on render in boundary `id`, or `null` to clear. */
    __injectRenderFault?: (id: string | null) => void;
    /** Headless Chrome / Playwright automation hooks (dev + CI) */
    __TEST_HOOKS__?: {
      /** FX rack (#453): drive the store like the panel / MIDI would. */
      fx?: {
        setEnabled: (module: import('./audio/fx/types').FxModuleId | 'rack', enabled: boolean) => void;
        setParam: (module: import('./audio/fx/types').FxModuleId, key: string, value: number | boolean | string) => void;
        getState: () => {
          rackStatus: string;
          moduleStatus: Record<string, { status: string; detail?: string }>;
          effective: import('./audio/fx/types').FxRackState;
        };
      };
      seekToRow: (row: number) => void;
      stopPlayback: () => void;
      startPlayback: () => void;
      pausePlayback: () => void;
      getIsPlaying: () => boolean;
      getTransportState: () => 'stopped' | 'playing' | 'paused';
      getAudioContextState: () => string;
      getAudioContextSampleRate: () => number;
      /**
       * AudioContext.playbackStats where the browser has it (Chrome): underruns of the one context.
       * Null elsewhere. Used by scripts/create-thread-acceptance.mjs (#513).
       */
      getAudioPlaybackStats: () => { underrunEvents: number; underrunDuration: number; totalDuration: number } | null;
      setPlayheadFraction: (value: number) => void;
      isModuleLoaded: () => boolean;
      getPatternRenderer: () => import('./src/renderers/types').CurrentPatternRenderer | null;
      loadModuleFromUrl: (url: string) => Promise<void>;
      getTriggerTailStats: () => { triggers: number; sustains: number; rows: number; channels: number } | null;
      getRowNotes: (row: number) => {
        row: number;
        channels: number;
        cells: Array<{
          ch: number;
          note: number;
          inst: number;
          isTrigger: boolean;
          isSustained: boolean;
          duration: number;
          rowOffset: number;
          isNoteOff: boolean;
        }>;
      } | null;
      getPackedCell: (row: number, ch: number) => {
        row: number;
        ch: number;
        packedA: number;
        packedB: number;
        note: number;
        duration: number;
        triggerFlag: boolean;
        rowOffset: number;
        isNoteOff: boolean;
        isTrigger: boolean;
      } | null;
      getPlaybackRow: () => number;
      getPlaybackRowFraction: () => number;
      getPlaybackOrder: () => number;
      getSongStructure: () => import('./utils/songStructure').SongStructure | null;
      getActiveRenderer: () => string | null;
      getAudioEngine: () => string;
      getLiteMode: () => boolean;
      getShaderFile: () => string | null;
      selectShader: (shader: string) => void;
      getCircularOverlayPaging: () => {
        ok: boolean;
        reason?: string;
        skipped?: boolean;
        playhead?: number;
        numRows?: number;
        pageStart?: number;
        overlayActive?: boolean;
        pagingDiffersAtPlayhead?: boolean;
        mismatches?: Array<{
          stepIndex: number;
          expectedRow: number;
          staleRow: number;
          expectedNote: number;
          staleNote: number;
        }>;
      };
      getPlayheadDebug: () => PlayheadDebugSnapshot | null;
      getMasterGainValue: () => number | null;
      getMasterPanValue: () => number | null;
      setMasterVolume: (value: number) => void;
      setMasterPan: (value: number) => void;
      /** Output device (#492): what the engine snapshot says the context renders to. */
      getOutputDevice: () => {
        supported: boolean;
        deviceId: string;
        label: string;
        switching: boolean;
        error: string | null;
      };
      setOutputDevice: (deviceId: string, label?: string) => Promise<boolean>;
      listOutputDevices: () => Promise<import('./utils/audioOutputDevices').AudioOutputList>;
      /** A stable number per AudioContext object (0 = none) — an identity check across device switches. */
      getAudioContextSerial: () => number;
      /** Contexts the factory has constructed this page session (pitfall 12: stays 1). */
      getAudioContextConstructions: () => number;
      /** RMS of the master analyser's current time-domain window, or null before the master chain exists. */
      getMasterRms: () => number | null;
      /** Which clock the playhead's heard time comes from right now, and the output delay it implies. */
      getHeardTime: () => { source: import('./utils/playheadPrediction').HeardTimeSource; outputDelayMs: number } | null;
      /** #492: how position reports reach the main thread (shared ring vs messages), with counts. */
      getPositionPathStats: () => { transport: 'ring' | 'message'; samples: number; dropped: number };
      /** #492: a warmed-up position-path loop for allocation measurement (`run(n)` → reports applied). */
      runPositionPathBenchmark: (
        path: 'ring' | 'message',
        iterations: number,
      ) => Promise<{ applied: number; run: (n: number) => number }>;
    };
  }
}
