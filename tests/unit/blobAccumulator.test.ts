/** BlobAccumulator (#551): bytes leave the heap as Blobs every flushBytes, and come back in order. */
import { describe, expect, it } from 'vitest';
import { BlobAccumulator } from '../../utils/blobAccumulator';

describe('BlobAccumulator', () => {
  it('keeps at most ~flushBytes on the heap and reassembles every byte in order', async () => {
    const acc = new BlobAccumulator(1000);
    const expected: number[] = [];
    let maxHeap = 0;
    for (let i = 0; i < 50; i++) {
      const chunk = new Uint8Array(137).map((_, j) => (i * 7 + j) & 255);
      expected.push(...chunk);
      acc.push(chunk);
      maxHeap = Math.max(maxHeap, acc.heapBytes);
    }
    expect(maxHeap).toBeLessThan(1000 + 137);
    expect(acc.size).toBe(50 * 137);
    const blob = acc.toBlob('application/octet-stream', [new Uint8Array([1, 2])], [new Uint8Array([3])]);
    expect(blob.type).toBe('application/octet-stream');
    expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([1, 2, ...expected, 3]);
    expect(acc.heapBytes).toBe(0);
  });

  it('ignores empty chunks', async () => {
    const acc = new BlobAccumulator();
    acc.push(new Uint8Array(0));
    expect(acc.size).toBe(0);
    expect((await acc.toBlob('x').arrayBuffer()).byteLength).toBe(0);
  });
});
