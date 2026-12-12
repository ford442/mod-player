/**
 * Where an export's files go (#551):
 *
 * - **zip** — streamed with fflate (stored entries: PCM barely deflates and it would cost a core)
 *   into a byte target: a `FileSystemWritableFileStream` from `showSaveFilePicker` where the
 *   browser has it, else Blob parts handed to a download at the end. fflate writes no ZIP64, so
 *   an entry or archive that reaches 4 GiB fails with a message pointing at the folder sink.
 * - **folder** — `showDirectoryPicker`: each file written straight to disk (no size limit).
 * - **single** — one file: the save picker's stream, or a download.
 *
 * The picker has to open inside the click (it needs user activation), so the session asks for
 * the target before rendering anything.
 */
import { BlobAccumulator } from '../../utils/blobAccumulator';
import { ZIP_MAX_BYTES } from './types';

/** Room left for the remaining local headers + the central directory. */
const ZIP_DIRECTORY_ALLOWANCE = 1 << 20;

export interface BundleSink {
  /** Files are written in call order; a call waits for the previous one. */
  addFile(path: string, data: Blob): Promise<void>;
  /** Completes the bundle; returns where it went (a file / folder name). */
  finish(): Promise<string>;
  /** Drops a partial bundle (closes / aborts the stream). Safe to call after finish. */
  abort(): Promise<void>;
}

/** Byte destination of a zip or single file. */
export interface ByteTarget {
  readonly name: string;
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

export class BundleTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BundleTooLargeError';
  }
}

/**
 * Blob-backed target (no save picker): collects the bytes as Blobs — off the JS heap — and
 * downloads them on close.
 */
export function blobTarget(name: string, type: string, download: (blob: Blob, name: string) => void): ByteTarget {
  let parts = new BlobAccumulator();
  return {
    name,
    write(chunk) {
      // fflate may reuse its output buffer: keep a copy.
      parts.push(chunk.slice());
      return Promise.resolve();
    },
    close() {
      download(parts.toBlob(type), name);
      parts = new BlobAccumulator();
      return Promise.resolve();
    },
    abort() {
      parts = new BlobAccumulator();
      return Promise.resolve();
    },
  };
}

/** A save-picker file stream as a target. */
export function writableTarget(name: string, writable: FileSystemWritableFileStream): ByteTarget {
  let closed = false;
  return {
    name,
    write: (chunk) => writable.write(chunk as Uint8Array<ArrayBuffer>),
    async close() {
      closed = true;
      await writable.close();
    },
    async abort() {
      if (closed) return;
      closed = true;
      try {
        await writable.abort();
      } catch {
        /* already closed */
      }
    },
  };
}

export function supportsSaveFilePicker(): boolean {
  return typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function';
}

export function supportsDirectoryPicker(): boolean {
  return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

/**
 * Ask where a single file / zip goes. Must run inside the user's click. Falls back to a
 * download when there is no picker; a dismissed picker rejects with an AbortError.
 */
export async function pickByteTarget(
  name: string,
  type: { description: string; mime: string; extension: string },
  download: (blob: Blob, name: string) => void,
): Promise<ByteTarget> {
  if (!supportsSaveFilePicker()) return blobTarget(name, type.mime, download);
  const handle = await window.showSaveFilePicker!({
    suggestedName: name,
    types: [{ description: type.description, accept: { [type.mime]: [`.${type.extension}`] } }],
  });
  return writableTarget(handle.name, await handle.createWritable());
}

async function pumpBlob(blob: Blob, onChunk: (chunk: Uint8Array) => Promise<void> | void): Promise<void> {
  if (typeof blob.stream === 'function') {
    const reader = blob.stream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await onChunk(value);
    }
    return;
  }
  await onChunk(new Uint8Array(await blob.arrayBuffer()));
}

/** Streamed zip into `target`. fflate is loaded on first use (lazy chunk). */
export async function createZipSink(target: ByteTarget): Promise<BundleSink> {
  const { Zip, ZipPassThrough } = await import('fflate');
  let writeChain: Promise<void> = Promise.resolve();
  let writeError: unknown = null;
  let written = 0;
  let resolveEnd: () => void = () => {};
  const ended = new Promise<void>((resolve) => {
    resolveEnd = resolve;
  });

  const zip = new Zip((err, chunk, final) => {
    if (err) {
      writeError ??= err;
      resolveEnd();
      return;
    }
    written += chunk.length;
    writeChain = writeChain.then(() => target.write(chunk)).catch((e: unknown) => {
      writeError ??= e;
    });
    if (final) resolveEnd();
  });

  let fileChain: Promise<void> = Promise.resolve();
  let aborted = false;

  const throwIfFailed = () => {
    if (writeError !== null) throw writeError instanceof Error ? writeError : new Error(String(writeError));
  };

  return {
    addFile(path, data) {
      const run = async () => {
        if (aborted) throw new Error('Bundle aborted');
        if (data.size >= ZIP_MAX_BYTES || written + data.size + ZIP_DIRECTORY_ALLOWANCE >= ZIP_MAX_BYTES) {
          throw new BundleTooLargeError(
            `${path} would take the zip past 4 GiB (zip64 is not supported) — save to a folder instead`,
          );
        }
        const entry = new ZipPassThrough(path);
        zip.add(entry);
        await pumpBlob(data, async (chunk) => {
          entry.push(chunk);
          // Let the writes drain before reading more, so a big file never sits in memory twice.
          await writeChain;
          throwIfFailed();
        });
        entry.push(new Uint8Array(0), true);
        await writeChain;
        throwIfFailed();
      };
      fileChain = fileChain.then(run);
      return fileChain;
    },
    async finish() {
      await fileChain;
      zip.end();
      await ended;
      await writeChain;
      throwIfFailed();
      await target.close();
      return target.name;
    },
    async abort() {
      aborted = true;
      try {
        zip.terminate();
      } catch {
        /* nothing to stop */
      }
      await target.abort();
    },
  };
}

/** One file straight into `target` (single-file exports). */
export function createSingleFileSink(target: ByteTarget): BundleSink {
  let added = false;
  let chain: Promise<void> = Promise.resolve();
  return {
    addFile(_path, data) {
      if (added) return Promise.reject(new Error('A single-file export takes one file'));
      added = true;
      chain = pumpBlob(data, (chunk) => target.write(chunk));
      return chain;
    },
    async finish() {
      await chain;
      await target.close();
      return target.name;
    },
    abort: () => target.abort(),
  };
}

/** Files written into a picked directory, under `<root>/` (sub-folders created as needed). */
export function createFolderSink(root: FileSystemDirectoryHandle, rootName: string): BundleSink {
  let chain: Promise<void> = Promise.resolve();
  let rootDir: Promise<FileSystemDirectoryHandle> | null = null;
  const open: FileSystemWritableFileStream[] = [];

  const dirFor = async (parts: string[]): Promise<FileSystemDirectoryHandle> => {
    rootDir ??= root.getDirectoryHandle(rootName, { create: true });
    let dir = await rootDir;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    return dir;
  };

  return {
    addFile(path, data) {
      const run = async () => {
        const parts = path.split('/').filter(Boolean);
        const leaf = parts.pop();
        if (!leaf) throw new Error(`Bad bundle path ${path}`);
        const dir = await dirFor(parts);
        const handle = await dir.getFileHandle(leaf, { create: true });
        const writable = await handle.createWritable();
        open.push(writable);
        await pumpBlob(data, (chunk) => writable.write(chunk as Uint8Array<ArrayBuffer>));
        await writable.close();
        open.splice(open.indexOf(writable), 1);
      };
      chain = chain.then(run);
      return chain;
    },
    async finish() {
      await chain;
      return `${root.name}/${rootName}`;
    },
    async abort() {
      for (const writable of open.splice(0)) {
        try {
          await writable.abort();
        } catch {
          /* closed */
        }
      }
    },
  };
}
