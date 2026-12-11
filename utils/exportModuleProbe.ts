/**
 * Module facts the Export Studio (#551) plans with: channel count and names, metadata and
 * duration. Read in the export worker, on its own libopenmpt instance.
 */
import type { ExportModuleInfo } from '../audio/export/types';
import type { LibOpenMPT } from '../types';
import { copyToHeap, readMetadataString } from './wasmHeap';

function readString(lib: LibOpenMPT, ptr: number): string {
  if (!ptr) return '';
  try {
    return lib.UTF8ToString(ptr);
  } finally {
    lib._openmpt_free_string(ptr);
  }
}

export function probeExportModule(lib: LibOpenMPT, fileData: Uint8Array): ExportModuleInfo {
  const filePtr = copyToHeap(lib, fileData);
  let modPtr = 0;
  try {
    modPtr = lib._openmpt_module_create_from_memory2(filePtr, fileData.byteLength, 0, 0, 0, 0, 0, 0, 0);
    if (!modPtr) throw new Error('Failed to load module (invalid format?)');
    lib._openmpt_module_set_repeat_count(modPtr, 0);
    const numChannels = lib._openmpt_module_get_num_channels(modPtr);
    const getName = lib._openmpt_module_get_channel_name;
    const channelNames: string[] = [];
    for (let ch = 0; ch < numChannels; ch++) {
      channelNames.push(typeof getName === 'function' ? readString(lib, getName(modPtr, ch)).trim() : '');
    }
    return {
      numChannels,
      channelNames,
      title: readMetadataString(lib, modPtr, 'title').trim(),
      artist: readMetadataString(lib, modPtr, 'artist').trim(),
      tracker: readMetadataString(lib, modPtr, 'tracker').trim(),
      type: readMetadataString(lib, modPtr, 'type').trim(),
      durationSeconds: lib._openmpt_module_get_duration_seconds(modPtr),
    };
  } finally {
    if (modPtr) lib._openmpt_module_destroy(modPtr);
    lib._free(filePtr);
  }
}
