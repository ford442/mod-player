/** Export Studio bundle sinks (#551): streamed zip, single file, folder; README. */
import { unzipSync, strFromU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { buildBundleReadme } from '../../audio/export/bundleReadme';
import {
  blobTarget,
  BundleTooLargeError,
  createFolderSink,
  createSingleFileSink,
  createZipSink,
  type ByteTarget,
} from '../../audio/export/bundleSink';
import { planExport } from '../../audio/export/exportPlanner';
import type { ExportRequest } from '../../audio/export/types';

function memoryTarget(name = 'out.zip') {
  const chunks: Uint8Array[] = [];
  let closed = false;
  let aborted = false;
  const target: ByteTarget = {
    name,
    write: async (chunk) => {
      chunks.push(chunk.slice());
    },
    close: async () => {
      closed = true;
    },
    abort: async () => {
      aborted = true;
    },
  };
  const bytes = () => {
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  };
  return { target, bytes, isClosed: () => closed, isAborted: () => aborted };
}

function blobOf(size: number, seed: number): Blob {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = (i * 31 + seed) & 255;
  return new Blob([data]);
}

describe('zip sink', () => {
  it('streams entries (in call order) into a valid zip', async () => {
    const mem = memoryTarget();
    const sink = await createZipSink(mem.target);
    const a = blobOf(300_000, 1);
    const b = blobOf(10, 2);
    await Promise.all([sink.addFile('mix.wav', a), sink.addFile('stems/01-Kick.wav', b)]);
    await sink.addFile('README.txt', new Blob(['hello']));
    expect(await sink.finish()).toBe('out.zip');
    expect(mem.isClosed()).toBe(true);
    const files = unzipSync(mem.bytes());
    expect(Object.keys(files)).toEqual(['mix.wav', 'stems/01-Kick.wav', 'README.txt']);
    expect(files['mix.wav']).toEqual(new Uint8Array(await a.arrayBuffer()));
    expect(files['stems/01-Kick.wav']).toEqual(new Uint8Array(await b.arrayBuffer()));
    expect(strFromU8(files['README.txt']!)).toBe('hello');
  });

  it('refuses an entry that would pass 4 GiB (no zip64) and can abort', async () => {
    const mem = memoryTarget();
    const sink = await createZipSink(mem.target);
    const huge = { size: 0xffff_ffff, stream: () => new Blob().stream() } as unknown as Blob;
    await expect(sink.addFile('big.wav', huge)).rejects.toBeInstanceOf(BundleTooLargeError);
    await sink.abort();
    expect(mem.isAborted()).toBe(true);
  });

  it('a target write failure fails the bundle', async () => {
    const sink = await createZipSink({
      name: 'x.zip',
      write: () => Promise.reject(new Error('disk full')),
      close: () => Promise.resolve(),
      abort: () => Promise.resolve(),
    });
    await expect(sink.addFile('a.wav', blobOf(100, 0))).rejects.toThrow('disk full');
  });
});

describe('single-file + blob targets', () => {
  it('writes one file and downloads it on close', async () => {
    const downloads: { blob: Blob; name: string }[] = [];
    const sink = createSingleFileSink(blobTarget('song.wav', 'audio/wav', (blob, name) => downloads.push({ blob, name })));
    const data = blobOf(1000, 3);
    await sink.addFile('song.wav', data);
    await expect(sink.addFile('again.wav', data)).rejects.toThrow();
    expect(await sink.finish()).toBe('song.wav');
    expect(downloads).toHaveLength(1);
    expect(downloads[0]!.blob.type).toBe('audio/wav');
    expect(new Uint8Array(await downloads[0]!.blob.arrayBuffer())).toEqual(new Uint8Array(await data.arrayBuffer()));
  });
});

describe('folder sink', () => {
  it('creates <root>/<sub-folders> and writes each file', async () => {
    const written = new Map<string, Uint8Array[]>();
    const dir = (path: string): FileSystemDirectoryHandle =>
      ({
        name: path.split('/').pop() ?? '',
        getDirectoryHandle: async (name: string) => dir(`${path}/${name}`),
        getFileHandle: async (name: string) => ({
          createWritable: async () => {
            const parts: Uint8Array[] = [];
            written.set(`${path}/${name}`, parts);
            return {
              write: async (c: Uint8Array) => {
                parts.push(c.slice());
              },
              close: async () => {},
              abort: async () => {},
            };
          },
        }),
      }) as unknown as FileSystemDirectoryHandle;
    const sink = createFolderSink(dir('Music'), 'song-stems');
    await sink.addFile('mix.wav', blobOf(10, 0));
    await sink.addFile('stems/01-Kick.wav', blobOf(20, 1));
    expect(await sink.finish()).toBe('Music/song-stems');
    expect([...written.keys()]).toEqual(['Music/song-stems/mix.wav', 'Music/song-stems/stems/01-Kick.wav']);
    expect(written.get('Music/song-stems/stems/01-Kick.wav')!.reduce((n, c) => n + c.length, 0)).toBe(20);
  });
});

describe('bundle README', () => {
  const request: ExportRequest = {
    target: 'channel-stems',
    range: { kind: 'full' },
    formats: [
      { container: 'wav', sampleFormat: 'pcm24', dither: true },
      { container: 'wav', sampleFormat: 'float32', dither: false },
    ],
    sampleRate: 48000,
    module: {
      numChannels: 2,
      channelNames: ['Drums', ''],
      title: 'Madness',
      artist: '4-mat',
      tracker: 'ProTracker',
      type: 'mod',
      durationSeconds: 93.5,
    },
    fileName: 'madness.mod',
    muteMask: [false, false],
  };

  it('records the module and every render setting, deterministically', () => {
    const plan = planExport(request);
    const input = {
      request,
      plan,
      jobs: plan.jobs.map((job, i) => ({
        job,
        paths: i === 2 ? [] : job.outputs.map((o) => o.path),
        peak: i === 2 ? 0 : 0.5,
        frameCount: plan.framesPerJob,
        skippedSilent: i === 2,
      })),
      libopenmptVersion: '0.8.9',
      libopenmptAssetKey: 'abc123',
      buildSha: 'deadbeef',
    };
    const readme = buildBundleReadme(input);
    expect(readme).toBe(buildBundleReadme(input));
    for (const text of [
      'Madness',
      'Artist:        4-mat',
      'Tracker:       ProTracker',
      'libopenmpt 0.8.9 (wasm ?v=abc123)',
      'Player build:  deadbeef',
      'Sample rate:   48000 Hz',
      'Interpolation: Sinc + low-pass (interpolation filter length 8)',
      'Stereo sep.',
      'Vol. ramping',
      'WAV 24-bit PCM, TPDF dither; WAV 32-bit float',
      'Range:         whole song',
      'mix-24bit.wav  — mix, peak -6.0 dBFS',
      'stems/01-Drums-32f.wav',
      '(skipped)  Ch 2: digital silence',
    ]) {
      expect(readme).toContain(text);
    }
  });
});
