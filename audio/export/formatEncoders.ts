/**
 * One streaming encoder per output format (#551): the render hands every block to each of a
 * job's encoders, so a format is a `push` / `finish` pair and the job runner, the FX path and the
 * tests build them the same way. Lazy with the rest of the export code.
 */
import { WavStreamEncoder, type WavInfoTags, type WavLoop } from '../../utils/wavEncoder';
import { FlacStreamEncoder } from './flacEncoder';
import type { ExportFormatSpec } from './types';

/** Tags every container carries: WAV `LIST/INFO` (INAM IART ISFT ICMT), FLAC Vorbis comments (TITLE ARTIST ENCODER COMMENT). */
export type ExportTags = WavInfoTags;

export interface ExportEncoder {
  push(left: Float32Array, right: Float32Array, frames?: number): void;
  finish(): { blob: Blob; frameCount: number; peak: number };
}

export interface CreateEncoderOptions {
  sampleRate: number;
  tags?: ExportTags | undefined;
  /** Mark the file (or a span of it) as a loop, in the container's own way. */
  loop?: WavLoop | undefined;
}

export function createFormatEncoder(format: ExportFormatSpec, options: CreateEncoderOptions): ExportEncoder {
  switch (format.container) {
    case 'wav':
      return new WavStreamEncoder({
        sampleRate: options.sampleRate,
        format: format.sampleFormat,
        dither: format.dither,
        ...(options.tags ? { info: options.tags } : {}),
        ...(options.loop ? { loop: options.loop } : {}),
      });
    case 'flac':
      return new FlacStreamEncoder({
        sampleRate: options.sampleRate,
        bitDepth: format.bitDepth,
        dither: format.dither,
        ...(options.tags ? { tags: options.tags } : {}),
        ...(options.loop ? { loop: options.loop } : {}),
      });
  }
}
