/**
 * The song facts the region picker and the planner's estimates need (#551, phase 2): the order
 * list with each order's first-visit time, and where the song loops back to. Read in the export
 * worker on its own libopenmpt, from ONE linear timeline walk (`xasm_song_timeline`, the same
 * clock `set_position_order_row` reports), so a 250-order module costs milliseconds.
 */
import type { LibOpenMPT } from '../../types';
import { openModuleInspector } from '../../utils/moduleInspect';
import { readSongStructureFromBytes } from '../../utils/readSongStructure';
import { createModuleFromBytes } from '../../utils/wasmHeap';
import type { ExportModuleInfo } from './types';

export type ExportRegionProbe = Pick<ExportModuleInfo, 'orders' | 'songLoop'>;

/** `{}` when the shared libopenmpt build has no inspection shim: the export then offers whole-song / seconds only. */
export function probeExportRegions(lib: LibOpenMPT, fileData: Uint8Array): ExportRegionProbe {
  const inspector = openModuleInspector(lib, fileData, { skipSamples: true });
  if (!inspector) return {};
  let timeline;
  try {
    timeline = inspector.songTimeline(0);
  } finally {
    inspector.destroy();
  }
  const structure = readSongStructureFromBytes(lib, fileData, { timeline });
  const orders = structure.orders.map((o) => ({
    pattern: o.pattern,
    rows: o.rows,
    startSeconds: o.reachable ? o.startSeconds : null,
  }));

  // The loop-back target of the walk: the restart position, a jump back, or order 0 row 0 when the
  // song just runs off its end. Its time comes from libopenmpt's own seek, so it is the clock the
  // render will resolve the same position on.
  let songLoop: ExportRegionProbe['songLoop'] = null;
  if (!timeline.capped && timeline.endOrder >= 0 && timeline.endRow >= 0) {
    const modPtr = createModuleFromBytes(lib, fileData);
    if (modPtr !== 0) {
      try {
        lib._openmpt_module_set_position_order_row(modPtr, timeline.endOrder, timeline.endRow);
        songLoop = {
          start: { order: timeline.endOrder, row: timeline.endRow },
          startSeconds: lib._openmpt_module_get_position_seconds(modPtr),
          endSeconds: timeline.durationSeconds,
        };
      } finally {
        lib._openmpt_module_destroy(modPtr);
      }
    }
  }
  return { orders, songLoop };
}
