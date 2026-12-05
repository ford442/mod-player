/**
 * The sentence the status line shows when a module cannot be loaded (#564). The parser's own messages
 * are written for developers (`_malloc(1153433600) returned 0 for module data – out of WASM heap memory`,
 * `Failed to load module (invalid format?)` for a zero-byte file); this says what happened to the file.
 * The raw error still goes to the console.
 */

const MB = 1024 * 1024;

const sizeLabel = (bytes: number): string => (bytes >= MB ? `${Math.round(bytes / MB)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

export function describeLoadError(error: unknown, fileName: string, byteLength: number): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const name = fileName ? `"${fileName}"` : 'This file';
  if (byteLength === 0) return `${name} is empty (0 bytes).`;
  // The wasm heap is the ceiling for module bytes; running out of it is a size problem, not a format one.
  if (/out of wasm heap memory|_malloc\(\d+\) returned 0|memory access out of bounds|Cannot enlarge memory/i.test(raw)) {
    return `${name} is too large to load (${sizeLabel(byteLength)}): the player's audio memory is limited to about 1 GB.`;
  }
  return raw || 'Module parse failed';
}
