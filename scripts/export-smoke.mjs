#!/usr/bin/env node
/**
 * Export Studio smoke (#551) on the built app in headless Chromium, through the real panel:
 *
 *  1. Stems export of the default module (4-mat_madness.mod) as WAV 16-bit + 32-bit float, with
 *     the save picker hidden → the zip arrives as a download. Unzips it and checks the entries,
 *     the README, every WAV header, and that the 32-bit float stems null against the mix.
 *     Wall time must stay under EXPORT_MAX_SECONDS; peak JS heap (measureUserAgentSpecificMemory
 *     where the page is crossOriginIsolated) is reported and held under EXPORT_MAX_MEMORY_MB.
 *  2. Mix export as 24-bit through `showSaveFilePicker`, stubbed onto an OPFS file so the
 *     FileSystemWritableFileStream path really runs; checks the file written.
 *  3. Cancel mid-render: the panel reports the cancel and no file is produced.
 *  4. Phase 2: an order/row region of the mix as WAV 16-bit + FLAC 16-bit with loop points → zip.
 *     Checks the FLAC header (STREAMINFO, MD5 present, Vorbis comments, riff/smpl block, LOOPSTART /
 *     LOOPLENGTH), that WAV and FLAC hold the same frames, that the length is the region's, the
 *     WAV smpl chunk, the README's region lines, and (when ffmpeg is on PATH) that ffmpeg decodes
 *     the FLAC without a single error and to the WAV's samples.
 *
 * Usage (preview must be running on a built dist/):
 *   npm run build && npm run preview -- --port 4173 --host 127.0.0.1 &
 *   BASE_URL=http://127.0.0.1:4173 npm run smoke:export
 *
 * Env:
 *   BASE_URL              default http://127.0.0.1:4173
 *   OUTPUT_DIR            default ./artifacts/export-smoke
 *   EXPORT_MAX_SECONDS    stems export wall-time gate (default 120; the perf gate, #550, may tighten it)
 *   EXPORT_MAX_MEMORY_MB  peak page memory gate (default 1024)
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync, strFromU8 } from 'fflate';
import { launchBrowser } from './lib/browser-launch.mjs';
import { AUDIO_CHROME_ARGS } from './lib/audio-smoke-config.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const OUTPUT_DIR = process.env.OUTPUT_DIR || join(ROOT, 'artifacts', 'export-smoke');
const MAX_SECONDS = Number(process.env.EXPORT_MAX_SECONDS || 120);
const MAX_MEMORY_MB = Number(process.env.EXPORT_MAX_MEMORY_MB || 1024);
const NULL_TOLERANCE = 2e-5;
/** Expected on GPU-less headless runners: the visualizer reports no WebGPU adapter. Not this smoke's business. */
const IGNORED_CONSOLE = [/WebGPU/i, /\[Renderer\]/];

const failures = [];
function check(ok, message) {
  console.log(`  ${ok ? '✓' : '✗'} ${message}`);
  if (!ok) failures.push(message);
}

/** RIFF chunks of a WAV: { id → { offset, size } } plus the format fields. */
function parseWav(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = String.fromCharCode(...bytes.subarray(0, 4));
  const chunks = {};
  let at = 12;
  while (at + 8 <= bytes.length) {
    const id = String.fromCharCode(...bytes.subarray(at, at + 4));
    const size = view.getUint32(at + 4, true);
    chunks[id] = { offset: at + 8, size };
    at += 8 + size + (size & 1);
  }
  const fmt = chunks['fmt '];
  return {
    tag,
    riffSizeOk: view.getUint32(4, true) === bytes.length - 8,
    formatTag: fmt ? view.getUint16(fmt.offset, true) : -1,
    channels: fmt ? view.getUint16(fmt.offset + 2, true) : -1,
    sampleRate: fmt ? view.getUint32(fmt.offset + 4, true) : -1,
    bits: fmt ? view.getUint16(fmt.offset + 14, true) : -1,
    chunks,
    data: chunks.data ? bytes.subarray(chunks.data.offset, chunks.data.offset + chunks.data.size) : new Uint8Array(),
  };
}

function floatSamples(wav) {
  return new Float32Array(wav.data.slice().buffer);
}

async function openApp(browser, { hidePickers, opfsPicker }) {
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const consoleLines = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !IGNORED_CONSOLE.some((re) => re.test(msg.text()))) {
      consoleLines.push(`[error] ${msg.text()}`);
    }
  });
  page.on('pageerror', (err) => consoleLines.push(`[pageerror] ${err.message}`));
  await page.addInitScript(
    ({ hide, opfs }) => {
      if (hide) {
        delete window.showSaveFilePicker;
        delete window.showDirectoryPicker;
        Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true });
        Object.defineProperty(window, 'showDirectoryPicker', { value: undefined, configurable: true });
      }
      if (opfs) {
        // The real FileSystemWritableFileStream path, on an origin-private file (no dialog).
        window.showSaveFilePicker = async (options) => {
          const root = await navigator.storage.getDirectory();
          window.__exportSmokeSavedAs = options?.suggestedName ?? 'export.bin';
          return root.getFileHandle(window.__exportSmokeSavedAs, { create: true });
        };
      }
    },
    { hide: hidePickers, opfs: opfsPicker },
  );
  await page.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded' });
  const estimate = page.getByTestId('export-estimate');
  await estimate.waitFor({ timeout: 60_000 });
  await page.waitForFunction(
    () => /file\(s\)/.test(document.querySelector('[data-testid="export-estimate"]')?.textContent ?? ''),
    null,
    { timeout: 60_000 },
  );
  return { context, page, consoleLines };
}

async function setFormats(page, wanted) {
  for (const label of ['WAV 16-bit', 'WAV 24-bit', 'WAV 32-bit float', 'FLAC 16-bit', 'FLAC 24-bit']) {
    const box = page.getByLabel(label, { exact: true });
    if ((await box.isChecked()) !== wanted.includes(label)) await box.click();
  }
}

async function exportMessage(page) {
  return page.evaluate(() => {
    const panel = document.querySelector('[data-testid="export-estimate"]')?.closest('section');
    return [...(panel?.querySelectorAll('p.font-mono') ?? [])].map((p) => p.textContent).join(' | ');
  });
}

/**
 * Samples `performance.measureUserAgentSpecificMemory()` (page + its dedicated workers: the export
 * pool) until `done` resolves; returns the largest reading in MB, or null where the API is missing
 * (it needs crossOriginIsolated).
 */
async function sampleMemoryMb(page, done) {
  const available = await page.evaluate(
    () => self.crossOriginIsolated && typeof performance.measureUserAgentSpecificMemory === 'function',
  );
  if (!available) return null;
  let finished = false;
  void done.finally(() => {
    finished = true;
  });
  let peak = 0;
  let samples = 0;
  while (!finished) {
    const mb = await page
      .evaluate(async () => {
        const timeout = new Promise((r) => setTimeout(() => r(null), 15_000));
        const result = await Promise.race([performance.measureUserAgentSpecificMemory(), timeout]);
        return result ? result.bytes / 1024 / 1024 : null;
      })
      .catch(() => null);
    if (mb !== null) {
      peak = Math.max(peak, mb);
      samples++;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return samples ? { peak, samples } : null;
}

async function stemsScenario(browser) {
  console.log('\n[1] stems → zip download (16-bit + 32-bit float)');
  const { context, page, consoleLines } = await openApp(browser, { hidePickers: true, opfsPicker: false });
  try {
    await page.getByRole('radio', { name: 'Stems by channel' }).click();
    await setFormats(page, ['WAV 16-bit', 'WAV 32-bit float']);
    const exportButton = page.getByRole('button', { name: /^Export \d+ stems$/ });
    const label = await exportButton.textContent();
    console.log(`  panel: "${label}" — ${await page.getByTestId('export-estimate').textContent()}`);
    const started = Date.now();
    const downloaded = page.waitForEvent('download', { timeout: MAX_SECONDS * 1000 });
    await exportButton.click();
    const memory = await sampleMemoryMb(page, downloaded);
    const download = await downloaded;
    const seconds = (Date.now() - started) / 1000;
    // ~1 GB: kept out of OUTPUT_DIR (uploaded as a CI artifact on failure) and deleted after.
    const scratch = mkdtempSync(join(tmpdir(), 'export-smoke-'));
    const path = join(scratch, download.suggestedFilename());
    await download.saveAs(path);
    check(seconds <= MAX_SECONDS, `stems export took ${seconds.toFixed(1)} s (gate ${MAX_SECONDS} s)`);
    if (memory === null) console.log('  · memory: measureUserAgentSpecificMemory unavailable');
    else {
      check(
        memory.peak <= MAX_MEMORY_MB,
        `peak page + worker memory during the export ${memory.peak.toFixed(0)} MB over ${memory.samples} sample(s) (gate ${MAX_MEMORY_MB} MB)`,
      );
    }
    check(/^4-mat_madness-stems\.zip$/.test(download.suggestedFilename()), `zip name ${download.suggestedFilename()}`);

    const files = unzipSync(new Uint8Array(readFileSync(path)));
    rmSync(scratch, { recursive: true, force: true });
    const names = Object.keys(files).sort();
    console.log(`  zip: ${names.join(', ')}`);
    const stems32 = names.filter((n) => /^stems\/\d\d-.*-32f\.wav$/.test(n));
    check(names.includes('README.txt') && names.includes('mix-32f.wav') && names.includes('mix-16bit.wav'), 'mix (both formats) + README present');
    check(stems32.length === 4 && names.filter((n) => n.endsWith('-16bit.wav')).length === 5, '4 channel stems in each format');
    for (const name of names.filter((n) => n.endsWith('.wav'))) {
      const wav = parseWav(files[name]);
      const want32 = name.endsWith('-32f.wav');
      const ok =
        wav.tag === 'RIFF' &&
        wav.riffSizeOk &&
        wav.channels === 2 &&
        wav.sampleRate === 48000 &&
        wav.formatTag === (want32 ? 3 : 1) &&
        wav.bits === (want32 ? 32 : 16) &&
        'LIST' in wav.chunks;
      if (!ok) check(false, `${name}: bad header ${JSON.stringify({ ...wav, data: wav.data.length, chunks: Object.keys(wav.chunks) })}`);
    }
    check(true, 'every WAV header is well-formed (RIFF size, fmt, LIST/INFO)');

    const mix = floatSamples(parseWav(files['mix-32f.wav']));
    const sum = new Float64Array(mix.length);
    let lengthsMatch = true;
    for (const name of stems32) {
      const stem = floatSamples(parseWav(files[name]));
      if (stem.length !== mix.length) lengthsMatch = false;
      for (let i = 0; i < Math.min(stem.length, mix.length); i++) sum[i] += stem[i];
    }
    let maxDiff = 0;
    let peak = 0;
    for (let i = 0; i < mix.length; i++) {
      maxDiff = Math.max(maxDiff, Math.abs(sum[i] - mix[i]));
      peak = Math.max(peak, Math.abs(mix[i]));
    }
    check(lengthsMatch && mix.length > 48000 * 2 * 10, `stems and mix are the same length (${(mix.length / 96000).toFixed(1)} s)`);
    check(peak > 0.01 && maxDiff < NULL_TOLERANCE, `sum of the dry stems nulls against the mix (max |Δ| ${maxDiff.toExponential(2)}, peak ${peak.toFixed(3)})`);
    const readme = strFromU8(files['README.txt']);
    check(/libopenmpt \d+\.\d+\.\d+ \(wasm \?v=/.test(readme) && readme.includes('Sample rate:   48000 Hz'), 'README records the render settings');
    check(/Saved 4-mat_madness-stems\.zip/.test(await exportMessage(page)), 'panel reports the saved bundle');
    check(consoleLines.length === 0, `no console errors${consoleLines.length ? `: ${consoleLines.join(' / ')}` : ''}`);
  } finally {
    await context.close();
  }
}

async function pickerScenario(browser) {
  console.log('\n[2] mix → showSaveFilePicker stream (24-bit, OPFS-backed stub)');
  const { context, page, consoleLines } = await openApp(browser, { hidePickers: false, opfsPicker: true });
  try {
    await page.getByRole('radio', { name: 'Mix' }).click();
    await setFormats(page, ['WAV 24-bit']);
    await page.getByRole('button', { name: 'Export mix', exact: true }).click();
    await page.waitForFunction(
      () => /Saved |failed|Error/i.test(document.querySelector('[data-testid="export-estimate"]')?.closest('section')?.textContent ?? ''),
      null,
      { timeout: MAX_SECONDS * 1000 },
    );
    const written = await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const name = window.__exportSmokeSavedAs;
      const file = await (await root.getFileHandle(name)).getFile();
      return { name, bytes: Array.from(new Uint8Array(await file.slice(0, 64).arrayBuffer())), size: file.size };
    });
    const head = parseWav(new Uint8Array(written.bytes));
    check(written.name === '4-mat_madness.wav', `picker suggested ${written.name}`);
    check(head.tag === 'RIFF' && head.bits === 24 && head.formatTag === 1 && head.sampleRate === 48000, 'stream wrote a 24-bit WAV');
    check(written.size > 48000 * 6 * 10, `file is ${(written.size / 1024 / 1024).toFixed(1)} MB`);
    check(/Saved 4-mat_madness\.wav/.test(await exportMessage(page)), 'panel reports the saved file');
    check(consoleLines.length === 0, `no console errors${consoleLines.length ? `: ${consoleLines.join(' / ')}` : ''}`);
  } finally {
    await context.close();
  }
}

async function cancelScenario(browser) {
  console.log('\n[3] cancel mid-render');
  const { context, page } = await openApp(browser, { hidePickers: true, opfsPicker: false });
  try {
    let downloaded = false;
    page.on('download', () => {
      downloaded = true;
    });
    await page.getByRole('radio', { name: 'Stems by channel' }).click();
    await setFormats(page, ['WAV 32-bit float']);
    await page.getByLabel('Sample rate').selectOption('96000');
    await page.getByRole('button', { name: /^Export \d+ stems$/ }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click({ timeout: 10_000 });
    await page.waitForFunction(
      () => /Export cancelled/.test(document.querySelector('[data-testid="export-estimate"]')?.closest('section')?.textContent ?? ''),
      null,
      { timeout: 10_000 },
    );
    await page.waitForTimeout(500);
    check(!downloaded, 'no file after cancel');
    check(await page.getByRole('button', { name: /^Export \d+ stems$/ }).isEnabled(), 'panel ready for the next export');
  } finally {
    await context.close();
  }
}


/** STREAMINFO + metadata of a FLAC file (no audio decode: tests/helpers/flacDecode.ts does that in vitest). */
function parseFlacMetadata(bytes) {
  const out = { magic: String.fromCharCode(...bytes.subarray(0, 4)), blocks: [], comments: new Map(), riff: null };
  let at = 4;
  for (let last = false; !last; ) {
    last = (bytes[at] & 0x80) !== 0;
    const type = bytes[at] & 0x7f;
    const length = (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
    const body = bytes.subarray(at + 4, at + 4 + length);
    out.blocks.push(type);
    if (type === 0) {
      const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
      const packed = v.getUint32(10);
      out.sampleRate = packed >>> 12;
      out.bits = ((packed >>> 4) & 31) + 1;
      out.totalSamples = (packed & 15) * 2 ** 32 + v.getUint32(14);
      out.md5Set = body.subarray(18, 34).some((b) => b !== 0);
    } else if (type === 4) {
      const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
      let p = 4 + v.getUint32(0, true);
      const n = v.getUint32(p, true);
      p += 4;
      for (let i = 0; i < n; i++) {
        const l = v.getUint32(p, true);
        const text = new TextDecoder().decode(body.subarray(p + 4, p + 4 + l));
        p += 4 + l;
        const eq = text.indexOf('=');
        out.comments.set(text.slice(0, eq).toUpperCase(), text.slice(eq + 1));
      }
    } else if (type === 2 && String.fromCharCode(...body.subarray(0, 4)) === 'riff') {
      out.riff = body.slice(4);
    }
    at += 4 + length;
  }
  return out;
}

async function flacRegionScenario(browser) {
  console.log('\n[4] order/row region as WAV 16-bit + FLAC 16-bit, loop points on');
  const { context, page, consoleLines } = await openApp(browser, { hidePickers: true, opfsPicker: false });
  try {
    await page.getByRole('radio', { name: 'Mix' }).click();
    await setFormats(page, ['WAV 16-bit', 'FLAC 16-bit']);
    await page.getByRole('radio', { name: 'Order / row' }).click();
    await page.getByLabel('Start order', { exact: true }).fill('1');
    await page.getByLabel('end of song', { exact: true }).uncheck();
    await page.getByLabel('End order', { exact: true }).fill('3');
    const regionLine = await page.getByTestId('export-region').textContent();
    console.log(`  panel: ${regionLine} — ${await page.getByTestId('export-estimate').textContent()}`);
    check(/order 01 row 00 → order 03 row 00/.test(regionLine ?? ''), 'the panel shows the region it will export');
    const downloaded = page.waitForEvent('download', { timeout: MAX_SECONDS * 1000 });
    await page.getByRole('button', { name: 'Export mix (zip)', exact: true }).click();
    const download = await downloaded;
    const scratch = mkdtempSync(join(tmpdir(), 'export-smoke-'));
    const path = join(scratch, download.suggestedFilename());
    await download.saveAs(path);
    check(/^4-mat_madness-export\.zip$/.test(download.suggestedFilename()), `zip name ${download.suggestedFilename()}`);
    const files = unzipSync(new Uint8Array(readFileSync(path)));
    const names = Object.keys(files).sort();
    console.log(`  zip: ${names.join(', ')}`);
    check(names.join() === 'README.txt,mix.flac,mix.wav', 'zip holds mix.wav, mix.flac and README.txt');

    const wav = parseWav(files['mix.wav']);
    const wavFrames = wav.data.length / 4;
    const flac = parseFlacMetadata(files['mix.flac']);
    check(flac.magic === 'fLaC' && flac.blocks[0] === 0, 'FLAC starts with fLaC + STREAMINFO');
    check(flac.sampleRate === 48000 && flac.bits === 16, `FLAC is ${flac.sampleRate} Hz / ${flac.bits}-bit`);
    check(flac.totalSamples === wavFrames && wavFrames > 0, `WAV and FLAC hold the same ${wavFrames} frames`);
    check(flac.md5Set === true, 'STREAMINFO carries the audio MD5');
    check(flac.comments.get('TITLE') !== undefined || flac.comments.get('COMMENT') === 'Mix', `Vorbis comments: ${[...flac.comments.keys()].join(', ')}`);
    check(
      flac.comments.get('LOOPSTART') === '0' && flac.comments.get('LOOPLENGTH') === String(wavFrames) && flac.riff?.length === 8 + 60,
      'FLAC carries LOOPSTART / LOOPLENGTH and the riff smpl block',
    );
    const smpl = wav.chunks.smpl;
    const wavView = new DataView(files['mix.wav'].buffer, files['mix.wav'].byteOffset);
    check(
      Boolean(smpl) && wavView.getUint32(smpl.offset + 28, true) === 1 && wavView.getUint32(smpl.offset + 44, true) === 0 && wavView.getUint32(smpl.offset + 48, true) === wavFrames - 1,
      `WAV smpl chunk loops frames 0…${wavFrames - 1}`,
    );
    check(files['mix.flac'].length < files['mix.wav'].length, `FLAC is ${((100 * files['mix.flac'].length) / files['mix.wav'].length).toFixed(0)} % of the WAV`);

    const readme = strFromU8(files['README.txt']);
    const span = /(\d+):(\d\d\.\d{3}) – (\d+):(\d\d\.\d{3}) on the song's clock/.exec(readme);
    check(/Region: {8}order\/row range: order 01 row 00 to order 03 row 00/.test(readme) && span !== null, 'README records the region');
    if (span) {
      const secs = (m, s) => Number(m) * 60 + Number(s);
      const expected = secs(span[3], span[4]) - secs(span[1], span[2]);
      check(Math.abs(wavFrames / 48000 - expected) < 0.002, `length ${(wavFrames / 48000).toFixed(3)} s matches the README's region (${expected.toFixed(3)} s)`);
    }
    check(/Loop points: {3}the whole file is marked as one forward loop/.test(readme) && /FLAC 16-bit lossless/.test(readme), 'README records loop points and the FLAC format');

    const ffmpeg = spawnSync('ffmpeg', ['-version']);
    if (ffmpeg.status === 0) {
      const flacPath = join(scratch, 'mix.flac');
      writeFileSync(flacPath, files['mix.flac']);
      const decoded = spawnSync('ffmpeg', ['-v', 'error', '-i', flacPath, '-f', 's16le', '-'], { maxBuffer: 1 << 30 });
      const pcm = new Int16Array(decoded.stdout.buffer.slice(decoded.stdout.byteOffset, decoded.stdout.byteOffset + decoded.stdout.length));
      const wavPcm = new Int16Array(wav.data.slice().buffer);
      let same = pcm.length === wavPcm.length;
      for (let i = 0; same && i < pcm.length; i++) if (pcm[i] !== wavPcm[i]) same = false;
      check(decoded.status === 0 && decoded.stderr.length === 0, 'ffmpeg decodes the FLAC without errors');
      check(same, 'ffmpeg’s decode of the FLAC equals the WAV, sample for sample');
    } else {
      console.log('  · ffmpeg not on PATH: skipping the external decode');
    }
    rmSync(scratch, { recursive: true, force: true });
    check(consoleLines.length === 0, `no console errors${consoleLines.length ? `: ${consoleLines.join(' / ')}` : ''}`);
  } finally {
    await context.close();
  }
}

async function main() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  console.log('Export Studio smoke (#551)');
  console.log(`  base=${BASE_URL}`);
  // ForceEagerMeasureMemory: measureUserAgentSpecificMemory() answers at once instead of at the next
  // GC (~15 s), so the export is sampled while it renders.
  const { browser, engine, close } = await launchBrowser({
    args: [...AUDIO_CHROME_ARGS, '--enable-blink-features=ForceEagerMeasureMemory'],
    headless: true,
  });
  if (engine !== 'playwright') {
    await close();
    throw new Error(`export-smoke needs Playwright (downloads, OPFS stub); got ${engine}`);
  }
  try {
    await stemsScenario(browser);
    await pickerScenario(browser);
    await cancelScenario(browser);
    await flacRegionScenario(browser);
  } finally {
    await close();
  }
  writeFileSync(join(OUTPUT_DIR, 'result.json'), JSON.stringify({ failures }, null, 2));
  if (failures.length) {
    console.error(`\nexport smoke FAILED (${failures.length}):\n  - ${failures.join('\n  - ')}`);
    process.exit(1);
  }
  console.log('\nexport smoke OK');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
