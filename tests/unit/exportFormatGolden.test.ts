import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { createFormatEncoder } from '../../audio/export/formatEncoders';
import type { ExportFormatSpec } from '../../audio/export/types';

it('preserves the WAV and FLAC encoder bytes', async () => {
  const formats: ExportFormatSpec[] = [
    { container: 'wav', sampleFormat: 'pcm16', dither: true },
    { container: 'wav', sampleFormat: 'pcm24', dither: true },
    { container: 'wav', sampleFormat: 'float32', dither: false },
    { container: 'flac', bitDepth: 16, dither: true },
    { container: 'flac', bitDepth: 24, dither: true },
  ];
  const left = Float32Array.from({ length: 5003 }, (_, i) => ((i * 197 % 2001) - 1000) / 1000);
  const right = Float32Array.from({ length: 5003 }, (_, i) => ((i * 313 % 1801) - 900) / 900);
  const hashes: string[] = [];
  for (const format of formats) {
    const encoder = createFormatEncoder(format, {
      sampleRate: 48000,
      tags: { title: 'Golden', artist: 'Test', software: 'XASM-1', comment: 'Mix' },
      loop: { startFrame: 5, endFrame: 4999 },
    });
    encoder.push(left.subarray(0, 1000), right.subarray(0, 1000));
    encoder.push(left.subarray(1000), right.subarray(1000));
    hashes.push(createHash('sha256').update(new Uint8Array(await encoder.finish().blob.arrayBuffer())).digest('hex'));
  }
  expect(hashes).toEqual([
    'f339e259a41d4ed860310632528f0ec6775ead2340c3b3d6a32d753d79f82ed7',
    '3857cb4bccc178eb262cb46b894a583e1672195739d521a75f7c672c23e44610',
    '821bf3ff3d696779410fad25a0881182331e561a08d4f7eeec88c007ea843e64',
    '3435c5e7e163c2b171cd5f8d34890e0a18207b821cb9ce3e7a39d215ed1b1a77',
    'd3c0199941423d169241e18a0900b99ea9df956d4d2b0ccb4dd005502cf30c8b',
  ]);
});
