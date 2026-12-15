import type { LibOpenMPT } from '../types';
import { EXPORT_SAMPLE_RATE, framesForSpan } from './wavEncoder';
import { copyToHeap, mallocOrThrow } from './wasmHeap';
import {
  applyChannelMuteMask,
  createExtModuleFromMemory,
  destroyExtModule,
  type OpenMPTExtModule,
} from './libopenmptExt';
import {
  INTERPOLATION_SINC_LP,
  OPENMPT_MODULE_RENDER_INTERPOLATIONFILTER_LENGTH,
} from './openmptRenderParams';

const CHUNK_FRAMES = 4096;

export interface OfflineRenderRequest {
  fileData: Uint8Array;
  sampleRate?: number;
  /** When false, render until module end (respect repeat count). Default true. */
  loop?: boolean;
  /** Per-channel mute flags; length may be shorter than numChannels. */
  muteMask?: boolean[];
  startSeconds?: number;
  endSeconds?: number;
  /**
   * Start at a pattern position instead of a time (#551, phase 2): libopenmpt seeks to the row
   * (`set_position_order_row`) and the session reports the seconds it landed on. Overrides
   * `startSeconds`.
   */
  startPosition?: { order: number; row: number };
  /**
   * Stop where this position would start, or at the end of the song (`'song-end'`). Like an
   * explicit `endSeconds`, the render then ends exactly on its last frame. Overrides `endSeconds`.
   */
  endPosition?: { order: number; row: number } | 'song-end';
}

export interface OfflineRenderResult {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
  metadataDurationSeconds: number;
  renderedDurationSeconds: number;
  frameCount: number;
}

/**
 * Live playback pulls libopenmpt one AudioWorklet render quantum at a time, and its float mixer
 * rounds differently depending on how many frames each call asks for (a 4096-frame read drifts
 * ~1e-6 from 32 × 128). Reading in the same quanta makes the export bit-identical to what played
 * (#490, tests/webaudio/exportLiveParity.test.ts); a crush/bit-depth stage in the FX rack would otherwise
 * turn that sub-LSB drift into whole quantization steps.
 */
const RENDER_QUANTUM_FRAMES = 128;

function readChunk(
  lib: LibOpenMPT,
  modPtr: number,
  sampleRate: number,
  frames: number,
  leftPtr: number,
  rightPtr: number,
): number {
  let total = 0;
  while (total < frames) {
    const want = Math.min(RENDER_QUANTUM_FRAMES, frames - total);
    const written = lib._openmpt_module_read_float_stereo(
      modPtr,
      sampleRate,
      want,
      leftPtr + 4 * total,
      rightPtr + 4 * total,
    );
    total += written;
    if (written < want) break;
  }
  return total;
}

export interface OfflineRenderBlock {
  /** Views valid until the next `read()`; copy them to keep them. */
  left: Float32Array;
  right: Float32Array;
  frames: number;
}

/**
 * A streaming offline render (#551): the module is created (under the mute mask, through the
 * ext interactive interface) and `read()` hands out one block at a time, so a caller can encode
 * as it renders instead of holding the whole song as float. `close()` frees the wasm side and
 * must always be called.
 */
export interface OfflineRenderSession {
  readonly sampleRate: number;
  readonly metadataDurationSeconds: number;
  readonly startSeconds: number;
  readonly endSeconds: number;
  /** Frames the range should take (0 when unknown / empty). With an explicit `endSeconds` the render is exactly this long. */
  readonly targetFrames: number;
  /** Frames handed out so far. */
  readonly framesRendered: number;
  readonly numChannels: number;
  /** Next block, at most `maxFrames` (≤ OFFLINE_RENDER_MAX_BLOCK_FRAMES); null at the end. */
  read(maxFrames?: number): OfflineRenderBlock | null;
  close(): void;
}

/** Largest block `read()` returns: one second at 96 kHz. */
export const OFFLINE_RENDER_MAX_BLOCK_FRAMES = 96000;

export function openOfflineRender(lib: LibOpenMPT, request: OfflineRenderRequest): OfflineRenderSession {
  const sampleRate = request.sampleRate ?? EXPORT_SAMPLE_RATE;
  const filePtr = copyToHeap(lib, request.fileData);

  let extHandle: OpenMPTExtModule | null = null;
  let modPtr = 0;
  let leftPtr = 0;
  let rightPtr = 0;
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    if (leftPtr) lib._free(leftPtr);
    if (rightPtr) lib._free(rightPtr);
    if (extHandle) {
      destroyExtModule(lib, extHandle);
    } else if (modPtr) {
      lib._openmpt_module_destroy(modPtr);
    }
    lib._free(filePtr);
  };

  try {
    if (request.muteMask && request.muteMask.some(Boolean)) {
      extHandle = createExtModuleFromMemory(lib, filePtr, request.fileData.byteLength);
      modPtr = extHandle.modPtr;
      const numChannels = lib._openmpt_module_get_num_channels(modPtr);
      applyChannelMuteMask(lib, extHandle, request.muteMask, numChannels);
    } else {
      modPtr = lib._openmpt_module_create_from_memory2(
        filePtr,
        request.fileData.byteLength,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
      );
      if (!modPtr) {
        throw new Error('openmpt_module_create_from_memory2 returned 0');
      }
    }

    lib._openmpt_module_set_render_param(
      modPtr,
      OPENMPT_MODULE_RENDER_INTERPOLATIONFILTER_LENGTH,
      INTERPOLATION_SINC_LP,
    );

    if (request.loop === false) {
      lib._openmpt_module_set_repeat_count(modPtr, 0);
    }

    const numChannels = lib._openmpt_module_get_num_channels(modPtr);
    const metadataDurationSeconds = lib._openmpt_module_get_duration_seconds(modPtr);

    // Positions resolve on libopenmpt's own clock, so a region starts on the exact row boundary.
    const seekToPosition = (p: { order: number; row: number }, what: string): number => {
      const orders = lib._openmpt_module_get_num_orders(modPtr);
      if (!Number.isInteger(p.order) || p.order < 0 || p.order >= orders) {
        throw new Error(`The ${what} order ${p.order} is not in this song (${orders} orders)`);
      }
      const pattern = lib._openmpt_module_get_order_pattern(modPtr, p.order);
      const rows = lib._openmpt_module_get_pattern_num_rows(modPtr, pattern);
      if (!Number.isInteger(p.row) || p.row < 0 || p.row >= rows) {
        throw new Error(`The ${what} row ${p.row} is not in order ${p.order} (${rows} rows)`);
      }
      lib._openmpt_module_set_position_order_row(modPtr, p.order, p.row);
      return lib._openmpt_module_get_position_seconds(modPtr);
    };
    let startSeconds = request.startSeconds ?? 0;
    let endSeconds = request.endSeconds ?? metadataDurationSeconds;
    let explicitEnd = request.endSeconds !== undefined;
    if (request.endPosition !== undefined) {
      explicitEnd = true;
      endSeconds =
        request.endPosition === 'song-end' ? metadataDurationSeconds : seekToPosition(request.endPosition, 'end');
    }
    if (request.startPosition) {
      startSeconds = seekToPosition(request.startPosition, 'start');
    } else if (startSeconds > 0) {
      lib._openmpt_module_set_position_seconds(modPtr, startSeconds);
      // libopenmpt lands on a row boundary, not on the requested second: measure the span from
      // where it really is, or an explicit end would fall short by the difference.
      startSeconds = lib._openmpt_module_get_position_seconds(modPtr);
    } else if (request.endPosition !== undefined && request.endPosition !== 'song-end') {
      lib._openmpt_module_set_position_seconds(modPtr, 0);
    }
    if (request.startPosition || request.endPosition !== undefined) {
      if (!(endSeconds > startSeconds)) throw new Error('The export region is empty');
    }

    leftPtr = mallocOrThrow(lib, 4 * CHUNK_FRAMES, 'offline render buffer');
    rightPtr = mallocOrThrow(lib, 4 * CHUNK_FRAMES, 'offline render buffer');

    const targetFrames = framesForSpan(endSeconds - startSeconds, sampleRate);
    let framesRendered = 0;
    let done = false;
    const blockLeft = new Float32Array(OFFLINE_RENDER_MAX_BLOCK_FRAMES);
    const blockRight = new Float32Array(OFFLINE_RENDER_MAX_BLOCK_FRAMES);

    /** One CHUNK_FRAMES read with the original stop rules; returns frames written into the block. */
    const readOneChunk = (into: number, want: number): number => {
      const positionBefore = lib._openmpt_module_get_position_seconds(modPtr);
      if (positionBefore >= endSeconds - 1e-9) {
        done = true;
        return 0;
      }
      const written = readChunk(lib, modPtr, sampleRate, want, leftPtr, rightPtr);
      if (written <= 0) {
        done = true;
        return 0;
      }
      // An explicit range ends exactly at its last frame; the whole song keeps the module's own end.
      const keep = explicitEnd && targetFrames > 0 ? Math.min(written, targetFrames - framesRendered) : written;
      blockLeft.set(new Float32Array(lib.HEAPF32.buffer, leftPtr, keep), into);
      blockRight.set(new Float32Array(lib.HEAPF32.buffer, rightPtr, keep), into);
      framesRendered += keep;
      if (targetFrames > 0 && framesRendered >= targetFrames) {
        done = true;
        return keep;
      }
      const positionAfter = lib._openmpt_module_get_position_seconds(modPtr);
      if (positionAfter >= endSeconds - 1e-9) done = true;
      else if (positionAfter <= positionBefore + 1e-12 && written < want) done = true;
      return written;
    };

    return {
      sampleRate,
      metadataDurationSeconds,
      startSeconds,
      endSeconds,
      targetFrames,
      numChannels,
      get framesRendered() {
        return framesRendered;
      },
      read(maxFrames = sampleRate) {
        if (closed) throw new Error('offline render session is closed');
        if (done) return null;
        const limit = Math.max(1, Math.min(OFFLINE_RENDER_MAX_BLOCK_FRAMES, Math.floor(maxFrames)));
        let filled = 0;
        // Whole CHUNK_FRAMES reads keep the stop rules (and the 128-frame quanta) of the
        // original single-buffer render, so the concatenated stream is identical to it.
        while (!done && filled + CHUNK_FRAMES <= limit) {
          filled += readOneChunk(filled, CHUNK_FRAMES);
        }
        if (filled === 0 && !done) {
          // A block smaller than one chunk was asked for.
          filled = readOneChunk(0, Math.min(CHUNK_FRAMES, limit));
        }
        if (filled === 0) return null;
        return { left: blockLeft.subarray(0, filled), right: blockRight.subarray(0, filled), frames: filled };
      },
      close,
    };
  } catch (err) {
    close();
    throw err;
  }
}

/**
 * Offline faster-than-realtime render using libopenmpt in a worker or main thread.
 * Uses the ext interactive interface when a mute mask is provided. Holds the whole range as
 * float; streaming callers use `openOfflineRender()`.
 */
export function renderModuleOffline(
  lib: LibOpenMPT,
  request: OfflineRenderRequest,
): OfflineRenderResult {
  const session = openOfflineRender(lib, request);
  try {
    const leftChunks: Float32Array[] = [];
    const rightChunks: Float32Array[] = [];
    let totalFrames = 0;
    for (let block = session.read(); block; block = session.read()) {
      leftChunks.push(block.left.slice());
      rightChunks.push(block.right.slice());
      totalFrames += block.frames;
    }

    const left = new Float32Array(totalFrames);
    const right = new Float32Array(totalFrames);
    let offset = 0;
    for (let i = 0; i < leftChunks.length; i++) {
      const chunkL = leftChunks[i];
      const chunkR = rightChunks[i];
      if (!chunkL || !chunkR) continue;
      left.set(chunkL, offset);
      right.set(chunkR, offset);
      offset += chunkL.length;
    }

    return {
      left,
      right,
      sampleRate: session.sampleRate,
      metadataDurationSeconds: session.metadataDurationSeconds,
      renderedDurationSeconds: totalFrames / session.sampleRate,
      frameCount: totalFrames,
    };
  } finally {
    session.close();
  }
}
