#!/usr/bin/env node
/**
 * Edge-case smoke (#564): the ways a real session goes wrong, each driven in a real Chromium against a
 * built dist/ and recorded as one line — what the user saw, what the player did, whether it recovered.
 *
 *   module files   zero-byte · truncated · oversized (64 MiB loads, past the 1 GiB wasm heap fails clearly) ·
 *                  64-channel IT · unsupported format (PNG, text, noise, and through the file picker)
 *   library        API down (503, connection refused) · API that never answers (times out, falls back)
 *   browser        blocked storage (localStorage / sessionStorage / IndexedDB throw) · rapid file switching ·
 *                  a background tab (rAF stopped for a while, then back)
 *   devices        an output device that disappears mid-song · WebGPU device loss (once, and repeatedly) ·
 *                  WebGL2 context loss (delegated to scripts/webgl2-context-loss-smoke.mjs)
 *
 * A case passes when the page is alive and usable afterwards: no uncaught error, no crash, the transport
 * legal, and a good module still loads and plays. What is *shown* for the failure is recorded, and the
 * expected wording is asserted where the product promises it.
 *
 * Usage: npm run build, then  node scripts/edge-case-smoke.mjs
 * Env: DIST (default dist), OUTPUT_DIR (default ./artifacts/edge-case-smoke), TIMEOUT (ms, default 90000),
 *      ONLY (comma list of case ids), SKIP_WEBGL2 (skip the delegated WebGL2 smoke).
 * Writes report.json and results.md (the table docs/EDGE_CASES.md records); exits 1 on any failed case.
 */
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate, launchBrowser, openPage, waitForFunction } from './lib/browser-launch.mjs';
import { AUDIO_CHROME_ARGS, buildAudioSmokeUrl } from './lib/audio-smoke-config.mjs';
import { countersAdvanced, readPlaybackCountersInBrowser } from './lib/audio-smoke-counters.mjs';
import * as fixtures from './lib/edge-modules.mjs';
import { startPolicyServer } from './lib/policy-server.mjs';

const DIST = resolve(process.env.DIST || 'dist');
const OUTPUT_DIR = resolve(process.env.OUTPUT_DIR || join('artifacts', 'edge-case-smoke'));
const TIMEOUT = Number(process.env.TIMEOUT || 90000);
const ONLY = process.env.ONLY ? new Set(process.env.ONLY.split(',')) : null;
const HERE = fileURLToPath(new URL('.', import.meta.url));
const GPU_ARGS = ['--enable-unsafe-webgpu', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader', '--ignore-gpu-blocklist'];
const MiB = 1024 * 1024;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(OUTPUT_DIR, { recursive: true });

// ── fixtures, served from a copy of dist/ ───────────────────────────────────────────────────────
const SERVE_ROOT = join(OUTPUT_DIR, 'served');
function stageFixtures() {
  rmSync(SERVE_ROOT, { recursive: true, force: true });
  cpSync(DIST, SERVE_ROOT, { recursive: true });
  mkdirSync(join(SERVE_ROOT, 'edge'));
  const xm = new Uint8Array(readFileSync(join(DIST, 'test.xm')));
  const files = {
    'zero.mod': fixtures.zeroByte(),
    'truncated-40.xm': fixtures.truncated(xm, 0.4),
    'truncated-5.xm': fixtures.truncated(xm, 0.05),
    'noise.mod': fixtures.noise(30000),
    'photo.png': fixtures.pngLike(),
    'notes.txt': fixtures.textFile(),
    'channels-64.it': fixtures.itWithChannels(64),
    'big-64m.xm': fixtures.padded(xm, 64 * MiB),
    'big-1100m.xm': fixtures.padded(xm, 1100 * MiB),
  };
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(SERVE_ROOT, 'edge', name), bytes);
  return { xm: xm.length, names: Object.keys(files) };
}

// ── a session = one browser context + page, with the error tripwires every case shares ──────────
const sessions = [];

const launch = (args) => launchBrowser({ args, headless: true });

async function newSession(server, { gpu = false, extraArgs = [], initScript = null, permissions = [], urlOptions = {}, route = null } = {}) {
  const launched = await launch([...AUDIO_CHROME_ARGS, ...(gpu ? GPU_ARGS : []), ...extraArgs]);
  const { context } = await openPage(launched.browser, launched.engine);
  if (permissions.length) await context.grantPermissions(permissions);
  if (initScript) await context.addInitScript(initScript);
  const page = await context.newPage();
  const problems = { pageErrors: [], crashes: [], consoleErrors: [], requestFailures: [] };
  page.on('pageerror', (err) => problems.pageErrors.push(err.message));
  page.on('crash', () => problems.crashes.push('page crashed'));
  page.on('console', (msg) => {
    if (msg.type() === 'error') problems.consoleErrors.push(msg.text().slice(0, 240));
  });
  page.on('requestfailed', (req) => problems.requestFailures.push(`${req.url().split('?')[0].split('/').slice(-2).join('/')}: ${req.failure()?.errorText}`));
  if (route) await route(page, context);
  const url = buildAudioSmokeUrl(server.origin, { renderer: gpu ? 'webgpu' : 'html', ...urlOptions });
  const session = { page, context, problems, url, server, close: async () => launched.close() };
  sessions.push(session);
  return session;
}

async function boot(session) {
  await session.page.goto(session.url, { waitUntil: 'load', timeout: TIMEOUT });
  await waitForFunction(session.page, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: TIMEOUT });
}

const visibleButton = (page, name) => page.getByRole('button', { name, exact: true }).first();
const isPlaying = (page) => evaluate(page, () => window.__TEST_HOOKS__?.getIsPlaying?.() === true);
const transport = (page) => evaluate(page, () => window.__TEST_HOOKS__?.getTransportState?.());
async function startPlayback(page) {
  await visibleButton(page, 'Play').click({ timeout: 10000 });
  await waitForFunction(page, () => window.__TEST_HOOKS__?.getIsPlaying?.() === true, { timeout: TIMEOUT });
}
async function advancing(page, ms = 1500) {
  const before = await evaluate(page, readPlaybackCountersInBrowser);
  await sleep(ms);
  const after = await evaluate(page, readPlaybackCountersInBrowser);
  return countersAdvanced(before, after).advanced;
}
/** The status line the player shows ("Error: …", "Loaded …"). */
const statusLine = (page) => evaluate(page, () => (document.body.innerText.match(/(Error:[^\n·]*|Loaded "[^\n·]*|Parsing[^\n·]*)/) || [])[0]?.trim() ?? null);

async function loadFixture(session, name) {
  const outcome = await session.page.evaluate(async (url) => {
    try {
      await window.__TEST_HOOKS__.loadModuleFromUrl(url);
      return { threw: null };
    } catch (e) {
      return { threw: String(e).slice(0, 200) };
    }
  }, `${session.server.origin}/edge/${name}`);
  await sleep(1200);
  return {
    ...outcome,
    loaded: await evaluate(session.page, () => window.__TEST_HOOKS__.isModuleLoaded()),
    transport: await transport(session.page),
    status: await statusLine(session.page),
  };
}

/** After any failure: the page is alive and a good module still loads and plays. */
async function recovers(session) {
  const good = `${session.server.origin}/test.xm`;
  await session.page.evaluate((url) => window.__TEST_HOOKS__.loadModuleFromUrl(url), good);
  await waitForFunction(session.page, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: TIMEOUT });
  if (!(await isPlaying(session.page))) await startPlayback(session.page);
  return advancing(session.page);
}

const ignorable = (line) => /\[processModuleData\] Parse failed|Failed to load resource|\[storageApi\]|net::ERR|\[WebGPU\] device lost|\[Engine\] AudioContext reported|\[PWA\]|Injected render fault/.test(line);

// ── cases ────────────────────────────────────────────────────────────────────────────────────────
const cases = [];
const defineCase = (id, group, title, fn) => cases.push({ id, group, title, fn });

defineCase('zero-byte', 'module file', 'a zero-byte file', async (server, expect) => {
  const s = await newSession(server);
  await boot(s);
  await startPlayback(s.page);
  const r = await loadFixture(s, 'zero.mod');
  expect(r.threw === null, `loadFile must not throw (${r.threw})`);
  expect(r.loaded === false, 'it must not claim a module is loaded');
  expect(/is empty \(0 bytes\)/.test(r.status ?? ''), `the status names the problem plainly (got ${JSON.stringify(r.status)})`);
  expect(await recovers(s), 'a good module loads and plays afterwards');
  return `status "${r.status}"; transport ${r.transport}; recovers`;
});

defineCase('truncated', 'module file', 'a truncated module (40 % and 5 % of an XM)', async (server, expect) => {
  const s = await newSession(server);
  await boot(s);
  const seen = [];
  for (const name of ['truncated-40.xm', 'truncated-5.xm']) {
    const r = await loadFixture(s, name);
    expect(r.threw === null, `${name}: loadFile must not throw`);
    // libopenmpt plays what is there: either it loads (and plays) or it refuses with a message — never a wedge.
    expect(r.loaded ? r.transport === 'playing' : /^Error:/.test(r.status ?? ''), `${name}: loaded and playing, or a clear error (got loaded=${r.loaded} transport=${r.transport} status=${r.status})`);
    seen.push(`${name} → ${r.loaded ? 'plays what is there' : r.status}`);
  }
  expect(await recovers(s), 'a good module loads and plays afterwards');
  return seen.join('; ');
});

defineCase('oversized', 'module file', 'an oversized file (64 MiB loads; 1100 MiB exceeds the wasm heap)', async (server, expect) => {
  const s = await newSession(server);
  await boot(s);
  const big = await loadFixture(s, 'big-64m.xm');
  expect(big.loaded && big.transport === 'playing', `a 64 MiB file inside the heap loads and plays (got loaded=${big.loaded} transport=${big.transport})`);
  const huge = await loadFixture(s, 'big-1100m.xm');
  expect(huge.threw === null, 'loadFile must not throw');
  expect(huge.loaded === false, 'a file past the heap must not claim to be loaded');
  expect(/too large to load \(1100 MB\)/.test(huge.status ?? ''), `the status says it is too large, not a malloc address (got ${JSON.stringify(huge.status)})`);
  expect(s.problems.crashes.length === 0, 'the tab did not crash');
  expect(await recovers(s), 'a good module loads and plays afterwards');
  return `64 MiB: loads and plays; 1100 MiB: "${huge.status}"; tab alive; recovers`;
});

defineCase('channels-64', 'module file', 'a 64-channel module (HTML renderer; GPU packing is pinned by tests/unit/gpuPacking64Channels.test.ts)', async (server, expect) => {
  const s = await newSession(server);
  await boot(s);
  const r = await loadFixture(s, 'channels-64.it');
  expect(r.loaded, `it loads (status ${r.status})`);
  if (!(await isPlaying(s.page))) await startPlayback(s.page);
  const stats = await evaluate(s.page, () => window.__TEST_HOOKS__.getTriggerTailStats());
  expect(stats?.channels === 64, `the engine reports 64 channels (got ${stats?.channels})`);
  expect(await advancing(s.page, 2500), 'the playhead advances');
  const backend = await evaluate(s.page, () => window.__TEST_HOOKS__.getActiveRenderer());
  expect(backend === 'html', `the DOM grid is the renderer in this run (got ${backend})`);
  const rms = await evaluate(s.page, () => window.__TEST_HOOKS__.getMasterRms());
  expect(rms > 1e-4, `the mix is audible (rms ${rms})`);
  await s.page.screenshot({ path: join(OUTPUT_DIR, 'channels-64.png') });
  return `${stats?.channels} channels, ${stats?.rows} rows; renderer ${backend}; rms ${rms.toFixed(3)}`;
});

defineCase('unsupported', 'module file', 'an unsupported format (PNG, text, noise) — dropped, and through the file picker', async (server, expect) => {
  const s = await newSession(server);
  await boot(s);
  await startPlayback(s.page);
  const seen = [];
  for (const name of ['photo.png', 'notes.txt', 'noise.mod']) {
    const r = await loadFixture(s, name);
    expect(r.threw === null, `${name}: loadFile must not throw`);
    expect(r.loaded === false, `${name}: not loaded`);
    expect(/^Error: Failed to load module/.test(r.status ?? ''), `${name}: a clear error (got ${JSON.stringify(r.status)})`);
    seen.push(`${name} → ${r.status}`);
  }
  // The file picker path (the UI's own input, not the test hook).
  const input = s.page.locator('input[type="file"]').first();
  expect((await input.count()) > 0, 'the file picker exists');
  await input.setInputFiles(join(SERVE_ROOT, 'edge', 'photo.png'));
  await sleep(1500);
  const pickerStatus = await statusLine(s.page);
  expect(/^Error:/.test(pickerStatus ?? '') || (await evaluate(s.page, () => !window.__TEST_HOOKS__.isModuleLoaded())), `the picker refuses it too (got ${JSON.stringify(pickerStatus)})`);
  expect(await recovers(s), 'a good module loads and plays afterwards');
  return `${seen.join('; ')}; picker → ${pickerStatus}`;
});

defineCase('library-down', 'library API', 'the library API is down (503) or unreachable (connection refused)', async (server, expect) => {
  const outcomes = [];
  for (const mode of ['503', 'refused']) {
    const s = await newSession(server, {
      route: async (page) => {
        await page.route('https://storage.noahcohn.com/**', (route) => (mode === '503' ? route.fulfill({ status: 503, body: 'down' }) : route.abort('connectionrefused')));
      },
    });
    await boot(s);
    await startPlayback(s.page);
    await visibleButton(s.page, '☁️ Browse Library').click({ timeout: 10000 });
    await s.page.getByText('4-mat Madness').first().waitFor({ timeout: 15000 }).catch(() => {});
    const catalog = await s.page.getByText('4-mat Madness').count();
    expect(catalog > 0, `${mode}: the built-in catalog is listed instead of an error page`);
    expect((await s.page.locator('[role="alert"]').count()) === 0, `${mode}: no error boundary opened`);
    expect(await isPlaying(s.page), `${mode}: the music kept playing`);
    expect(s.problems.pageErrors.length === 0, `${mode}: no uncaught error (${s.problems.pageErrors[0] ?? ''})`);
    outcomes.push(`${mode} → built-in catalog listed, music playing`);
    await s.close();
  }
  return outcomes.join('; ');
});

defineCase('library-slow', 'library API', 'a library API that never answers', async (server, expect) => {
  const s = await newSession(server, {
    route: async (page) => {
      await page.route('https://storage.noahcohn.com/**', () => {
        /* never fulfilled: the request hangs */
      });
    },
  });
  await boot(s);
  await startPlayback(s.page);
  await visibleButton(s.page, '☁️ Browse Library').click({ timeout: 10000 });
  await s.page.getByText('Loading cloud library…').first().waitFor({ timeout: 5000 }).catch(() => {});
  const loadingShown = (await s.page.getByText('Loading cloud library…').count()) > 0;
  expect(await isPlaying(s.page), 'the music keeps playing while the library loads');
  const t0 = Date.now();
  // Two endpoints are tried in turn (8 s each) before the built-in catalog is shown.
  const settled = await s.page.getByText('4-mat Madness').first().waitFor({ timeout: 30000 }).then(() => true, () => false);
  const waited = Math.round((Date.now() - t0) / 1000);
  expect(settled, 'the built-in catalog appears instead of "Loading…" for ever');
  expect(waited <= 25, `…within 25 s (took ${waited} s)`);
  expect(s.problems.pageErrors.length === 0, 'no uncaught error');
  return `"Loading cloud library…" ${loadingShown ? 'shown first' : 'not seen'}; built-in catalog after ${waited} s; music playing throughout`;
});

defineCase('blocked-storage', 'browser', 'blocked storage (localStorage, sessionStorage and IndexedDB throw)', async (server, expect) => {
  const initScript = () => {
    const deny = (name) => {
      Object.defineProperty(window, name, {
        configurable: true,
        get() {
          throw new DOMException(`Access to ${name} is denied`, 'SecurityError');
        },
      });
    };
    deny('localStorage');
    deny('sessionStorage');
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      get() {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
    });
  };
  const s = await newSession(server, { initScript });
  await boot(s);
  expect(await evaluate(s.page, () => { try { void window.localStorage; return false; } catch { return true; } }), 'the fixture really blocks storage');
  await startPlayback(s.page);
  expect(await advancing(s.page), 'playback works without storage');
  await visibleButton(s.page, '☁️ Browse Library').click({ timeout: 10000 }).catch(() => {});
  expect((await s.page.locator('[role="alert"]').count()) === 0, 'no error boundary opened');
  const load = await loadFixture(s, 'channels-64.it');
  expect(load.loaded, 'another module loads');
  expect(s.problems.pageErrors.length === 0, `no uncaught error (${s.problems.pageErrors[0] ?? ''})`);
  await s.page.screenshot({ path: join(OUTPUT_DIR, 'blocked-storage.png') });
  const unexpected = s.problems.consoleErrors.filter((l) => !ignorable(l));
  console.log(`  console errors: ${JSON.stringify(unexpected)}`);
  return `boots, plays, loads another module; ${unexpected.length} unexpected console errors${unexpected.length ? ` (${unexpected[0]})` : ''}`;
});

defineCase('rapid-switching', 'browser', 'rapid file switching (50 loads fired without waiting, good and bad files mixed)', async (server, expect) => {
  const s = await newSession(server);
  await boot(s);
  await startPlayback(s.page);
  const dims = () => evaluate(s.page, () => { const t = window.__TEST_HOOKS__.getTriggerTailStats(); return t && `${t.channels}ch×${t.rows}rows`; });
  const defaultDims = await dims(); // the default module is 4-mat_madness.mod
  const names = ['/test.xm', '/edge/zero.mod', '/libopenmpt-test.mod', '/edge/noise.mod', '/edge/channels-64.it', '/edge/truncated-40.xm'];
  const issued = await s.page.evaluate(
    async ({ names, count }) => {
      const loads = [];
      for (let i = 0; i < count; i++) loads.push(window.__TEST_HOOKS__.loadModuleFromUrl(names[i % names.length]).then(() => 'ok', (e) => `rejected: ${e}`));
      const outcomes = await Promise.all(loads);
      return { count: loads.length, rejected: outcomes.filter((o) => o !== 'ok').length };
    },
    { names, count: 50 },
  );
  await sleep(2000);
  const afterStorm = { transport: await transport(s.page), dims: await dims() };
  // The next deliberate load must land cleanly on top of whatever the storm left.
  await s.page.evaluate(() => window.__TEST_HOOKS__.loadModuleFromUrl('/4-mat_madness.mod'));
  await waitForFunction(s.page, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: TIMEOUT });
  await sleep(1500);
  const finalDims = await dims();
  expect(issued.count === 50, 'all 50 loads were issued');
  expect(issued.rejected === 0, `no load rejected (${issued.rejected})`);
  expect(finalDims === defaultDims, `the module loaded afterwards is the one asked for, not a leftover (${defaultDims} → ${finalDims})`);
  if (!(await isPlaying(s.page))) await startPlayback(s.page);
  expect(await advancing(s.page), 'it plays');
  expect(s.problems.pageErrors.length === 0, `no uncaught error (${s.problems.pageErrors[0] ?? ''})`);
  expect(s.problems.crashes.length === 0, 'no crash');
  expect(['playing', 'ready'].includes(await transport(s.page)), `the transport ended in a legal state (${await transport(s.page)})`);
  return `50 loads, ${issued.rejected} rejected; after the storm transport ${afterStorm.transport}, ${afterStorm.dims}; the next load → ${finalDims} (= the default module); plays; 0 uncaught errors`;
});

defineCase('background-tab', 'browser', 'a background tab (animation frames stop for 8 s while the music plays)', async (server, expect) => {
  const initScript = () => {
    // What a hidden tab does: requestAnimationFrame callbacks are held until the tab is visible again.
    const realRaf = window.requestAnimationFrame.bind(window);
    window.__held = [];
    window.__hidden = false;
    window.requestAnimationFrame = (cb) => (window.__hidden ? (window.__held.push(cb), window.__held.length) : realRaf(cb));
    window.__setHidden = (hidden) => {
      window.__hidden = hidden;
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
      document.dispatchEvent(new Event('visibilitychange'));
      if (!hidden) for (const cb of window.__held.splice(0)) realRaf(cb);
    };
  };
  const s = await newSession(server, { initScript });
  await boot(s);
  await startPlayback(s.page);
  await sleep(1500);
  const statsBefore = await evaluate(s.page, () => window.__TEST_HOOKS__.getAudioPlaybackStats());
  const rowBefore = await evaluate(s.page, () => window.__TEST_HOOKS__.getPlaybackRowFraction());
  await evaluate(s.page, () => window.__setHidden(true));
  await sleep(8000);
  const stalledRow = await evaluate(s.page, () => window.__TEST_HOOKS__.getPlaybackRowFraction());
  await evaluate(s.page, () => window.__setHidden(false));
  await sleep(2000);
  const rowAfter = await evaluate(s.page, () => window.__TEST_HOOKS__.getPlaybackRowFraction());
  const statsAfter = await evaluate(s.page, () => window.__TEST_HOOKS__.getAudioPlaybackStats());
  expect(await isPlaying(s.page), 'still playing');
  expect(rowAfter !== rowBefore && rowAfter !== stalledRow, `the playhead caught up with the audio after the tab came back (row ${rowBefore?.toFixed?.(1)} → ${stalledRow?.toFixed?.(1)} while hidden → ${rowAfter?.toFixed?.(1)})`);
  const underruns = (statsAfter?.underrunEvents ?? 0) - (statsBefore?.underrunEvents ?? 0);
  expect(underruns === 0, `no audio underruns while hidden (${underruns})`);
  expect(s.problems.pageErrors.length === 0, 'no uncaught error');
  expect(await advancing(s.page), 'the playhead is advancing again');
  return `row ${rowBefore?.toFixed?.(1)} → ${stalledRow?.toFixed?.(1)} (hidden) → ${rowAfter?.toFixed?.(1)} (visible); underruns ${underruns}; playing`;
});

defineCase('output-device-removed', 'devices', 'an output device that disappears mid-song', async (server, expect) => {
  const initScript = () => {
    const Original = window.AudioContext;
    window.__contexts = [];
    window.AudioContext = class extends Original {
      constructor(...args) {
        super(...args);
        window.__contexts.push(this);
      }
    };
  };
  // Chromium's fake devices give the page real outputs to switch to and lose.
  const s = await newSession(server, { initScript, permissions: ['microphone'], extraArgs: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const page = s.page;
  await boot(s);
  await startPlayback(page);
  const list = await evaluate(page, () => window.__TEST_HOOKS__.listOutputDevices());
  const fakeOutput = (list?.devices ?? [])[0];
  if (!fakeOutput) {
    return { skipped: 'this Chromium lists no selectable fake output device — only the default; covered by tests/unit/outputDevice.test.ts' };
  }
  await evaluate(page, (id) => window.__TEST_HOOKS__.setOutputDevice(id, 'Fake output'), fakeOutput.deviceId);
  await sleep(800);
  const serialBefore = await evaluate(page, () => window.__TEST_HOOKS__.getAudioContextSerial());
  const selected = await evaluate(page, () => window.__TEST_HOOKS__.getOutputDevice());
  // The device vanishes: Chromium reports it as an `error` event on the context that renders to it.
  await evaluate(page, () => window.__contexts.at(-1).dispatchEvent(new Event('error')));
  await sleep(1500);
  const after = await evaluate(page, () => window.__TEST_HOOKS__.getOutputDevice());
  const serialAfter = await evaluate(page, () => window.__TEST_HOOKS__.getAudioContextSerial());
  expect(selected.deviceId === fakeOutput.deviceId, 'the fake device was selected first');
  expect(after.deviceId === '' || after.deviceId === 'default', `it fell back to the default output (now ${JSON.stringify(after.deviceId)})`);
  expect(/default output/i.test(after.error ?? ''), `the user is told (got ${JSON.stringify(after.error)})`);
  expect(serialAfter === serialBefore, 'the same AudioContext keeps rendering (pitfall 12)');
  expect(await isPlaying(page), 'the music did not stop');
  expect(await advancing(page), 'the playhead keeps moving');
  expect(s.problems.pageErrors.length === 0, 'no uncaught error');
  return `selected "${fakeOutput.label || fakeOutput.deviceId}" → removed → ${JSON.stringify(after.deviceId || 'default')}; notice "${after.error}"; same context; playing`;
});

defineCase('webgpu-device-loss', 'devices', 'WebGPU device loss — once (recovers) and repeatedly (falls back, music unaffected)', async (server, expect) => {
  const initScript = () => {
    window.__gpuDevices = [];
    const proto = window.GPUAdapter?.prototype;
    if (!proto) return;
    const original = proto.requestDevice;
    proto.requestDevice = async function (...args) {
      const device = await original.apply(this, args);
      window.__gpuDevices.push(device);
      return device;
    };
  };
  const s = await newSession(server, { gpu: true, initScript });
  await boot(s);
  await startPlayback(s.page);
  await sleep(3000);
  const backend = await evaluate(s.page, () => window.__TEST_HOOKS__.getActiveRenderer());
  if (backend !== 'webgpu') {
    // This is what the user gets when the GPU cannot present (here: headless Chromium on SwiftShader reports
    // "swapchain does not composite"): a clear card, and everything that is not the picture keeps working.
    const card = await s.page.getByText('WebGPU visualizer unavailable').count();
    expect(card > 0, 'the visualizer says it is unavailable instead of leaving a blank panel');
    expect(await isPlaying(s.page), 'the music plays without the visualizer');
    expect(await advancing(s.page), 'the playhead advances');
    expect((await s.page.locator('[data-transport-state]:visible').count()) === 1, 'the transport is usable');
    return { skipped: `device loss itself could not be provoked: this container's Chromium cannot present a WebGPU swapchain, so no WebGPU renderer is running (card shown: ${card > 0}; music plays; transport usable). The loss → recover → exhaust budget is pinned by tests/unit/webgpuPipelineErrors.test.ts with a fake device` };
  }
  await sleep(2500);
  const count0 = await evaluate(s.page, () => window.__gpuDevices.length);
  await evaluate(s.page, () => window.__gpuDevices.at(-1).destroy());
  await sleep(4000);
  const count1 = await evaluate(s.page, () => window.__gpuDevices.length);
  const backend1 = await evaluate(s.page, () => window.__TEST_HOOKS__.getActiveRenderer());
  expect(count1 > count0, `a new GPU device was acquired after the loss (${count0} → ${count1})`);
  expect(backend1 === 'webgpu', `the WebGPU renderer came back (${backend1})`);
  expect(await isPlaying(s.page), 'the music kept playing through the recovery');
  // Repeated loss: the renderer gives up after its recovery budget and says so; audio must not care.
  for (let i = 0; i < 5; i++) {
    await evaluate(s.page, () => window.__gpuDevices.at(-1)?.destroy());
    await sleep(1800);
  }
  expect(await isPlaying(s.page), 'the music kept playing through repeated device loss');
  expect(await advancing(s.page), 'the playhead keeps moving');
  const recoveryCard = await s.page.getByText(/GPU device lost|WebGPU.*(unavailable|failed)|recovery exhausted/i).count();
  expect(s.problems.pageErrors.length === 0, `no uncaught error (${s.problems.pageErrors[0] ?? ''})`);
  expect(s.problems.crashes.length === 0, 'no crash');
  // The transport and the rest of the UI are still usable.
  expect((await s.page.locator('[data-transport-state]:visible').count()) === 1, 'the transport is on screen');
  await s.page.screenshot({ path: join(OUTPUT_DIR, 'webgpu-device-loss.png') });
  return `1 loss → new device (${count0} → ${count1}), renderer ${backend1}; ${5} more losses → music playing, UI usable, recovery message elements: ${recoveryCard}`;
});

defineCase('webgl2-context-loss', 'devices', 'WebGL2 context loss (scripts/webgl2-context-loss-smoke.mjs)', async (server, expect) => {
  if (process.env.SKIP_WEBGL2) return { skipped: 'SKIP_WEBGL2 set' };
  const script = join(HERE, 'webgl2-context-loss-smoke.mjs');
  // Asynchronous on purpose: this process also hosts the server the child loads the app from.
  const run = await new Promise((resolveRun) => {
    const child = spawn(process.execPath, [script], { env: { ...process.env, BASE_URL: server.origin, OUTPUT_DIR: join(OUTPUT_DIR, 'webgl2-context-loss') } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 240000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolveRun({ status, stdout, stderr });
    });
  });
  writeFileSync(join(OUTPUT_DIR, 'webgl2-context-loss.log'), `${run.stdout}\n${run.stderr}`);
  const tail = `${run.stdout}${run.stderr}`.trim().split('\n').slice(-3).join(' | ');
  expect(run.status === 0, `the WebGL2 context-loss smoke passes (exit ${run.status}): ${tail.slice(0, 300)}`);
  return `scripts/webgl2-context-loss-smoke.mjs exit ${run.status}: ${tail.slice(0, 200)}`;
});

// ── runner ───────────────────────────────────────────────────────────────────────────────────────
async function main() {
  if (!existsSync(join(DIST, 'index.html'))) throw new Error(`no build at ${DIST} — run npm run build`);
  const info = stageFixtures();
  const server = await startPolicyServer({ root: SERVE_ROOT });
  console.log(`edge-case smoke: ${DIST} served from ${server.origin} (${info.names.length} fixtures)`);
  const report = [];
  for (const c of cases) {
    if (ONLY && !ONLY.has(c.id)) continue;
    console.log(`\n[${c.id}] ${c.title}`);
    const failures = [];
    const expect = (ok, message) => {
      console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${message}`);
      if (!ok) failures.push(message);
    };
    let observed = '';
    let skipped = null;
    try {
      const out = await c.fn(server, expect);
      if (out && typeof out === 'object' && 'skipped' in out) skipped = out.skipped;
      else observed = String(out ?? '');
      // Every case: nothing uncaught, nothing crashed, in any session it opened.
      const owned = sessions.splice(0);
      for (const sess of owned) {
        if (sess.problems.crashes.length) failures.push(`page crashed: ${sess.problems.crashes[0]}`);
        const unexpected = sess.problems.pageErrors.filter((m) => !ignorable(m));
        if (unexpected.length) failures.push(`uncaught error: ${unexpected[0]}`);
      }
      for (const sess of owned) await sess.close().catch(() => {});
    } catch (err) {
      failures.push(`threw: ${err instanceof Error ? err.message : String(err)}`);
      for (const sess of sessions.splice(0)) await sess.close().catch(() => {});
    }
    if (skipped) console.log(`  SKIP  ${skipped}`);
    report.push({ id: c.id, group: c.group, title: c.title, ok: failures.length === 0, skipped, observed, failures });
  }
  await server.close();

  const failed = report.filter((r) => !r.ok);
  writeFileSync(join(OUTPUT_DIR, 'report.json'), JSON.stringify({ at: new Date().toISOString(), cases: report }, null, 2));
  const md = [
    '| Case | Result | What happened |',
    '|---|---|---|',
    ...report.map((r) => `| ${r.title} | ${r.skipped ? 'skipped' : r.ok ? 'pass' : '**FAIL**'} | ${(r.skipped ?? (r.ok ? r.observed : r.failures.join('; '))).replace(/\|/g, '\\|')} |`),
  ].join('\n');
  writeFileSync(join(OUTPUT_DIR, 'results.md'), `${md}\n`);
  console.log(`\n${report.length - failed.length}/${report.length} cases passed (${report.filter((r) => r.skipped).length} skipped) — ${join(OUTPUT_DIR, 'results.md')}`);
  for (const r of failed) console.log(`  FAILED ${r.id}: ${r.failures.join('; ')}`);
  rmSync(SERVE_ROOT, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}

await main();
