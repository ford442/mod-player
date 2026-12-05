import { describe, expect, it } from 'vitest';
import { packPatternMatrix, packPatternMatrixHighPrecision } from '../../utils/gpuPacking';
import { makeMatrix, unpackCell } from '../helpers/patternMatrix';

// #564: a 64-channel module (Impulse Tracker's maximum) is the widest pattern the GPU packers see. Every
// cell must land at (row × channels + channel) × 2, with no neighbour bleeding into it.
const CHANNELS = 64;
const ROWS = 16;

function wideMatrix() {
  const perChannel = Array.from({ length: CHANNELS }, (_, ch) =>
    Array.from({ length: ROWS }, (_, row) => (row % 4 === 0 ? { note: 1 + ((ch + row) % 96), inst: 1 + (ch % 99), volCmd: 1, volVal: 10 + (ch % 50) } : {})),
  );
  return makeMatrix(ROWS, perChannel);
}

describe('64-channel pattern packing', () => {
  const matrix = wideMatrix();

  it('sizes the high-precision buffer to rows × 64 channels × 2 words', () => {
    const { packedData } = packPatternMatrixHighPrecision(matrix);
    expect(matrix.numChannels).toBe(CHANNELS);
    expect(packedData.length).toBe(ROWS * CHANNELS * 2);
  });

  it('puts every note and instrument in its own channel slot (high precision)', () => {
    const { packedData } = packPatternMatrixHighPrecision(matrix);
    for (let ch = 0; ch < CHANNELS; ch++) {
      for (const row of [0, 4, 8, 12]) {
        const off = (row * CHANNELS + ch) * 2;
        const cell = unpackCell(packedData[off]!, packedData[off + 1]!);
        expect(cell.note, `row ${row} ch ${ch}`).toBe(1 + ((ch + row) % 96));
        expect(cell.inst, `row ${row} ch ${ch}`).toBe(1 + (ch % 99));
      }
      // The rows after a note carry that channel's sustain (the same note, a growing row offset): never a neighbour's.
      for (const row of [1, 2, 3]) {
        const sustain = unpackCell(packedData[(row * CHANNELS + ch) * 2]!, packedData[(row * CHANNELS + ch) * 2 + 1]!);
        expect(sustain.note, `sustain row ${row} ch ${ch}`).toBe(1 + (ch % 96));
        expect(sustain.rowOffset, `sustain offset row ${row} ch ${ch}`).toBe(row);
      }
    }
  });

  it('keeps the standard packer in step (note + instrument in PackedA)', () => {
    const { packedData } = packPatternMatrix(matrix);
    expect(packedData.length).toBe(ROWS * CHANNELS * 2);
    const ch = CHANNELS - 1;
    const word = packedData[(4 * CHANNELS + ch) * 2]!;
    expect(word >>> 24).toBe(1 + ((ch + 4) % 96));
    expect((word >>> 16) & 0xff).toBe(1 + (ch % 99));
  });
});
