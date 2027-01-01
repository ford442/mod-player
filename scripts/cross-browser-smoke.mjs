#!/usr/bin/env node
/**
 * Cross-browser smoke (#590): does the build at BASE_URL load, play and stay quiet in Firefox and WebKit?
 *
 *   npx playwright install --with-deps firefox webkit
 *   BASE_URL=http://127.0.0.1:4173/xm-player/ npm run smoke:cross-browser
 *
 * Env: BASE_URL (required, with the subpath), OUTPUT_DIR (default artifacts/cross-browser-smoke), TIMEOUT (ms),
 * INJECT_FAULT (`pause-worklet` | `console-error`): break the run on purpose, to see the matching check fail.
 *
 * Two passes per engine, each in a fresh context: `?renderer=html`, and the bare URL (the no-WebGPU path).
 * Firefox needs a sound server: without one its AudioContext stays `suspended`. See docs/VISUAL_SMOKE.md.
 * Playwright's WebKit is not Safari: a pass here does not verify Safari.
 * Writes report.json and one screenshot per engine and pass into OUTPUT_DIR; exits 1 on any failed check.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { firefox, webkit } from 'playwright';
import { buildAudioSmokeUrl } from './lib/audio-smoke-config.mjs';
import { readPlaybackCountersInBrowser } from './lib/audio-smoke-counters.mjs';
import { announceBrowser, evaluate, waitForFunction } from './lib/browser-launch.mjs';

const FAULTS = ['pause-worklet', 'console-error'];
const INJECT_FAULT = process.env.INJECT_FAULT || null;
if (!process.env.BASE_URL || (INJECT_FAULT && !FAULTS.includes(INJECT_FAULT))) {
  console.error(`usage: BASE_URL=https://host/base/ [INJECT_FAULT=${FAULTS.join('|')}] npm run smoke:cross-browser`);
  process.exit(2);
}
const base = process.env.BASE_URL.replace(/\/?$/, '/');
const OUTPUT_DIR = resolve(process.env.OUTPUT_DIR || join('artifacts', 'cross-browser-smoke'));
const TIMEOUT = Number(process.env.TIMEOUT || 60000);
mkdirSync(OUTPUT_DIR, { recursive: true });

/**
 * The UI extrapolates the playhead for up to 2 s (MAX_EXTRAPOLATION_SEC, utils/playheadPrediction.ts), so a
 * short window would pass on stalled audio. Settle first, then require most of a longer window.
 */
const SETTLE_MS = 3000;
const WINDOW_MS = 5000;
const MIN_RISE_SEC = 4;

const ENGINES = [
  { name: 'firefox', product: 'Firefox', type: firefox },
  { name: 'webkit', product: 'WebKit', type: webkit },
];
const PASSES = [
  { name: 'html', url: buildAudioSmokeUrl(base, { renderer: 'html', audioDiag: false }) },
  { name: 'default', url: base },
];

/** Console lines that are expected. No `engine` / `pass` means any. Every entry needs a reason. */
const ALLOW = [
  { pass: 'default', noWebGPU: true, pattern: /^\[WebGPU probe\] HARD FAIL \(.*\) stage=api\b/, reason: 'expected without WebGPU' },
  { pass: 'default', noWebGPU: true, pattern: /^\[Renderer\] WebGPU API not available \(/, reason: 'expected without WebGPU' },
  { engine: 'firefox', pattern: /WebAssembly exception handling 'try' instruction is deprecated/, reason: 'engine deprecation notice; playback works' },
  { engine: 'webkit', pass: 'default', pattern: /^\[ShaderPrefs\] Could not store shader thumbnail/, reason: "Playwright's ephemeral context; not seen in a persistent profile" },
];

const results = [];
const passes = [];
const launches = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const firstLine = (err) => String(err).split('\n')[0];

/** Init script: records which audio path the app takes, without changing what it does. */
function recordAudioPath() {
  const seen = { messageTypes: [], workletModules: [], scriptProcessor: false, workletPort: null };
  Object.defineProperty(window, '__audioPathRecorder', { value: seen });

  const postMessage = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (message, ...rest) {
    const type = message?.type;
    if (typeof type === 'string') {
      if (!seen.messageTypes.includes(type)) seen.messageTypes.push(type);
      if (type === 'play') seen.workletPort = this;
    }
    return postMessage.call(this, message, ...rest);
  };
  if (window.AudioWorklet) {
    const addModule = AudioWorklet.prototype.addModule;
    AudioWorklet.prototype.addModule = function (url, ...rest) {
      seen.workletModules.push(String(url));
      return addModule.call(this, url, ...rest);
    };
  }
  if (window.BaseAudioContext?.prototype.createScriptProcessor) {
    const createScriptProcessor = BaseAudioContext.prototype.createScriptProcessor;
    BaseAudioContext.prototype.createScriptProcessor = function (...args) {
      seen.scriptProcessor = true;
      return createScriptProcessor.apply(this, args);
    };
  }
}

function describeAudioPath({ messageTypes, workletModules, scriptProcessor }) {
  const plays = messageTypes.includes('play');
  const ring = messageTypes.includes('setPositionRing');
  let path = 'none';
  if (scriptProcessor) path = 'script-processor';
  else if (plays) path = ring ? 'worklet, shared position ring' : 'worklet, position messages';
  else if (workletModules.length) path = 'worklet loaded, never played';
  return { path, createWorker: messageTypes.includes('attachCreatePort'), messageTypes, workletModules, scriptProcessor };
}

const isAllowed = (line, engine, pass, webgpu) =>
  line.kind !== 'pageerror' &&
  ALLOW.some(
    (a) =>
      (!a.engine || a.engine === engine) &&
      (!a.pass || a.pass === pass) &&
      (!a.noWebGPU || webgpu === false) &&
      a.pattern.test(line.text),
  );

async function play(page, label, record) {
  await page.getByRole('button', { name: 'Play', exact: true }).first().click({ timeout: 15000 });
  const started = await waitForFunction(page, () => window.__TEST_HOOKS__?.getIsPlaying?.() === true, { timeout: 20000 }).then(
    () => true,
    () => false,
  );
  const state = (await evaluate(page, readPlaybackCountersInBrowser)).audioContextState;
  check(`${label}: Play works`, started, `AudioContext ${state}`);
  if (!started) return;

  if (INJECT_FAULT === 'pause-worklet') {
    await evaluate(page, () => window.__audioPathRecorder.workletPort.postMessage({ type: 'pause' }));
  }
  await sleep(SETTLE_MS);
  const before = (await evaluate(page, readPlaybackCountersInBrowser)).positionSec;
  await sleep(WINDOW_MS);
  const after = (await evaluate(page, readPlaybackCountersInBrowser)).positionSec;
  record.positionSec = { before, after, windowMs: WINDOW_MS };
  const rose = before != null && after != null && after - before >= MIN_RISE_SEC;
  check(`${label}: position rises by at least ${MIN_RISE_SEC} s in ${WINDOW_MS / 1000} s`, rose, `${before} → ${after}`);
}

async function runPass(browser, engine, pass) {
  const label = `${engine.name} ${pass.name}`;
  console.log(`\n[${label}] ${pass.url}`);
  const record = {
    engine: engine.name,
    version: browser.version(),
    pass: pass.name,
    url: pass.url,
    crossOriginIsolated: null,
    sharedArrayBuffer: null,
    audioWorklet: null,
    webgpu: null,
    audio: null,
    audioEngine: null,
    audioContextState: null,
    positionSec: null,
    console: [],
  };
  passes.push(record);
  let context;
  let page;
  try {
    context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    page = await context.newPage();
    page.on('pageerror', (e) => record.console.push({ kind: 'pageerror', text: `${e.name}: ${e.message}` }));
    page.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') record.console.push({ kind: m.type(), text: m.text() });
    });
    await page.addInitScript(recordAudioPath);
    await page.goto(pass.url, { waitUntil: 'load', timeout: TIMEOUT });
    Object.assign(
      record,
      await evaluate(page, () => ({
        crossOriginIsolated: window.crossOriginIsolated === true,
        sharedArrayBuffer: typeof SharedArrayBuffer === 'function',
        audioWorklet: typeof AudioWorkletNode === 'function',
        webgpu: Boolean(navigator.gpu),
      })),
    );
    check(`${label}: crossOriginIsolated`, record.crossOriginIsolated);

    const mounted = await waitForFunction(page, () => Boolean(window.__TEST_HOOKS__), { timeout: 20000 }).then(
      () => true,
      () => false,
    );
    check(`${label}: the app loads`, mounted);
    if (mounted) {
      const loaded = await waitForFunction(page, () => window.__TEST_HOOKS__.isModuleLoaded() === true, { timeout: TIMEOUT }).then(
        () => true,
        () => false,
      );
      check(`${label}: the default module loads`, loaded);
      if (loaded) await play(page, label, record);
      // Only now: getAudioEngine() reports `worklet` by default until an engine has started.
      const counters = await evaluate(page, readPlaybackCountersInBrowser);
      record.audioEngine = record.positionSec ? counters.audioEngine : null;
      record.audioContextState = counters.audioContextState;
    }
    if (INJECT_FAULT === 'console-error') await evaluate(page, () => console.error('injected by INJECT_FAULT'));
    record.audio = describeAudioPath(
      await evaluate(page, () => {
        const { messageTypes, workletModules, scriptProcessor } = window.__audioPathRecorder;
        return { messageTypes, workletModules, scriptProcessor };
      }),
    );
    console.log(`  audio path: ${record.audio.path}${record.audio.createWorker ? ', create worker' : ''}`);
  } catch (err) {
    check(`${label}: run completed`, false, firstLine(err));
  }
  try {
    await page?.screenshot({ path: join(OUTPUT_DIR, `${engine.name}-${pass.name}.png`) });
  } catch (err) {
    check(`${label}: screenshot`, false, firstLine(err));
  }
  await context?.close().catch(() => {});

  for (const line of record.console) line.allowed = isAllowed(line, engine.name, pass.name, record.webgpu);
  const noisy = record.console.filter((l) => !l.allowed);
  check(`${label}: no unexpected console errors or warnings`, noisy.length === 0, noisy.slice(0, 5).map((l) => `${l.kind}: ${l.text}`).join(' | '));
}

console.log(`cross-browser smoke: ${base}${INJECT_FAULT ? ` (INJECT_FAULT=${INJECT_FAULT}: must fail)` : ''}`);
for (const engine of ENGINES) {
  console.log(`\n== ${engine.product}`);
  let browser;
  try {
    browser = await engine.type.launch();
  } catch (err) {
    launches.push({ engine: engine.name, ok: false, error: String(err) });
    check(`${engine.name}: launches`, false, firstLine(err));
    continue;
  }
  const info = {
    engine: 'playwright',
    product: engine.product,
    version: browser.version(),
    source: `playwright bundled ${engine.name}`,
    executablePath: engine.type.executablePath(),
  };
  announceBrowser(info);
  launches.push({ ok: true, ...info, engine: engine.name });
  for (const pass of PASSES) await runPass(browser, engine, pass);
  await browser.close().catch(() => {});
}

const failed = results.filter((r) => !r.ok);
const report = {
  at: new Date().toISOString(),
  base,
  injectedFault: INJECT_FAULT,
  launches,
  allow: ALLOW.map((a) => ({ ...a, pattern: String(a.pattern) })),
  passes,
  results,
};
writeFileSync(join(OUTPUT_DIR, 'report.json'), JSON.stringify(report, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
