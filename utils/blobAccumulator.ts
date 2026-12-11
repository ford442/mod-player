/**
 * Collects a stream of byte chunks as a Blob without keeping them on the JS heap (#551): every
 * `flushBytes` the pending typed arrays are folded into a Blob, whose bytes the browser keeps in
 * its blob store (outside the page's / worker's heap, paged to disk when large). A 10-minute
 * 64-channel stem set is tens of GB as typed arrays; as Blobs it is the browser's problem.
 */
export const BLOB_ACCUMULATOR_FLUSH_BYTES = 8 * 1024 * 1024;

export class BlobAccumulator {
  private pending: Uint8Array<ArrayBuffer>[] = [];
  private pendingBytes = 0;
  private readonly blobs: Blob[] = [];
  private total = 0;

  constructor(private readonly flushBytes = BLOB_ACCUMULATOR_FLUSH_BYTES) {}

  /** Bytes pushed so far. */
  get size(): number {
    return this.total;
  }

  /** Bytes still held as typed arrays (≤ flushBytes + one chunk). */
  get heapBytes(): number {
    return this.pendingBytes;
  }

  push(chunk: Uint8Array<ArrayBuffer>): void {
    if (chunk.length === 0) return;
    this.pending.push(chunk);
    this.pendingBytes += chunk.length;
    this.total += chunk.length;
    if (this.pendingBytes >= this.flushBytes) this.flush();
  }

  private flush(): void {
    if (this.pending.length === 0) return;
    this.blobs.push(new Blob(this.pending));
    this.pending = [];
    this.pendingBytes = 0;
  }

  /** The bytes as one Blob, between optional `before` / `after` parts. Empties the accumulator. */
  toBlob(type: string, before: readonly BlobPart[] = [], after: readonly BlobPart[] = []): Blob {
    this.flush();
    const blob = new Blob([...before, ...this.blobs, ...after], { type });
    this.blobs.length = 0;
    return blob;
  }
}
