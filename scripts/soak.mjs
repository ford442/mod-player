#!/usr/bin/env node
/**
 * Soak (#564): the player under sustained use, with numbers.
 *
 *   A. PLAYBACK      SOAK_MINUTES (default 30) of the default module on the default shader at 1920×1080,
 *                    sampled every SOAK_SAMPLE_S seconds: frame rate, long tasks, audio underruns, JS heap,
 *                    the main-thread libopenmpt (wasm) heap, GPU errors.
 *   B. MODULE LOADS  SOAK_LOADS (default 50) loads, alternating three modules; the JS heap is measured after
 *                    a forced GC before the first and after the last.
 *   C. SHADER SWITCH SOAK_SWITCHES (default 50) switches across the CI shader set, with the frame rate of each.
 *
 * Acceptance thresholds (#564 — change them only with a written reason in docs/SOAK.md):
 *   median fps ≥ 55 at 1080p on the default shader · 0 foreground audio underruns ·
 *   post-GC JS heap growth ≤ 20 MB across the loads · 0 uncaught errors.
 * The frame rate is only judged when the WebGPU renderer is actually drawing; otherwise it is reported as
 * "not measured" (a number from the HTML grid or from a software rasteriser says nothing about a GPU).
 *
 * Usage:  npm run build && node scripts/soak.mjs                      (serves dist/ itself)
 *         BASE_URL=https://test.1ink.us/xm-player/ node scripts/soak.mjs   (a deployed build)
 *         SOAK_MINUTES=0.5 SOAK_LOADS=5 SOAK_SWITCHES=5 node scripts/soak.mjs   (a short run to check the harness)
 * Env: GPU_NAME (label for the report; the adapter's own description is recorded too), SOAK_HEADED=1,
 *      SOAK_WARMUP_S (default 10: underruns while the output device and the audio thread start are reported
 *      separately and not judged), SOAK_RENDERER (default webgpu), DIST, OUTPUT_DIR (default ./artifacts/soak), TIMEOUT.
 * Writes report.json and report.md; exits 1 when a judged threshold fails (SOAK_REPORT_ONLY=1: always 0).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_CHROME_ARGS, evaluate, launchBrowser, openPage, waitForFunction } from './lib/browser-launch.mjs';
import { CI_SHADER_FILES } from './lib/visual-smoke-config.mjs';
import { startPolicyServer } from './lib/policy-server.mjs';

const MINUTES = Number(process.env.SOAK_MINUTES ?? 30);
const LOADS = Number(process.env.SOAK_LOADS ?? 50);
const SWITCHES = Number(process.env.SOAK_SWITCHES ?? 50);
const SAMPLE_S = Number(process.env.SOAK_SAMPLE_S ?? 5);
const WARMUP_S = Number(process.env.SOAK_WARMUP_S ?? 10);
const RENDERER = process.env.SOAK_RENDERER ?? 'webgpu';
const TIMEOUT = Number(process.env.TIMEOUT ?? 90000);
const OUTPUT_DIR = resolve(process.env.OUTPUT_DIR ?? join('artifacts', 'soak'));
const DIST = resolve(process.env.DIST ?? 'dist');
const THRESHOLDS = { medianFps: 55, underruns: 0, heapGrowthMB: 20, uncaughtErrors: 0 };
const MODULES = ['/4-mat_madness.mod', '/test.xm', '/libopenmpt-test.mod'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : null);
const percentile = (xs, p) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] : null);
const mb = (bytes) => (bytes == null ? null : Math.round((bytes / 1048576) * 10) / 10);
mkdirSync(OUTPUT_DIR, { recursive: true });

/** Runs before the app: frame counter, long tasks, uncaught errors, GPU validation errors. */
function instrument() {
  const soak = { fps: [], longTasks: [], errors: [], gpuErrors: [], frames: 0 };
  window.__soak = soak;
  let last = performance.now();
  const tick = (now) => {
    soak.frames += 1;
    if (now - last >= 1000) {
      soak.fps.push(Math.round((soak.frames * 1000) / (now - last) * 10) / 10);
      soak.frames = 0;
      last = now;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) soak.longTasks.push({ at: Math.round(e.startTime), ms: Math.round(e.duration) });
    }).observe({ type: 'longtask', buffered: true });
  } catch {
    /* long-task entries unsupported */
  }
  window.addEventListener('error', (e) => soak.errors.push(`error: ${e.message}`));
  window.addEventListener('unhandledrejection', (e) => soak.errors.push(`unhandledrejection: ${String(e.reason).slice(0, 200)}`));
  const proto = window.GPUAdapter?.prototype;
  if (proto) {
    const original = proto.requestDevice;
    proto.requestDevice = async function (...args) {
      const device = await original.apply(this, args);
      device.addEventListener('uncapturederror', (e) => soak.gpuErrors.push(String(e.error?.message ?? e).slice(0, 200)));
      device.lost.then((info) => soak.gpuErrors.push(`device lost: ${info.reason}`));
      return device;
    };
  }
}

/** One reading of everything the soak tracks. */
const readSample = (page) =>
  evaluate(page, async () => {
    const h = window.__TEST_HOOKS__;
    const lib = await window.libopenmptReady;
    const stats = h.getAudioPlaybackStats();
    return {
      t: Math.round(performance.now() / 1000),
      playing: h.getIsPlaying(),
      transport: h.getTransportState(),
      renderer: window.currentPatternRenderer?.backend ?? null,
      fps: window.__soak.fps.at(-1) ?? null,
      jsHeap: performance.memory?.usedJSHeapSize ?? null,
      wasmHeap: lib?.HEAPU8?.length ?? null,
      underruns: stats?.underrunEvents ?? null,
      underrunSeconds: stats?.underrunDuration ?? null,
      longTasks: window.__soak.longTasks.length,
      errors: window.__soak.errors.length,
      gpuErrors: window.__soak.gpuErrors.length,
    };
  });

async function main() {
  let server = null;
  let base = process.env.BASE_URL;
  if (!base) {
    server = await startPolicyServer({ root: DIST });
    base = `${server.origin}/`;
  }
  base = base.endsWith('/') ? base : `${base}/`;
  const url = `${base}?renderer=${RENDERER}&debug=log`;

  const args = [...DEFAULT_CHROME_ARGS, '--enable-precise-memory-info', '--js-flags=--expose-gc'];
  const { browser, engine, close, info } = await launchBrowser({ args, headless: !process.env.SOAK_HEADED });
  const { context } = await openPage(browser, engine, { width: 1920, height: 1080 });
  await context.addInitScript(instrument);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const gc = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    await cdp.send('HeapProfiler.collectGarbage');
    await sleep(500);
  };
  const consoleErrors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200));
  });
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
  page.on('crash', () => consoleErrors.push('page crashed'));

  console.log(`soak: ${url}\n  ${MINUTES} min playback · ${LOADS} loads · ${SWITCHES} shader switches · ${info.product} ${info.version}`);
  await page.goto(url, { waitUntil: 'load', timeout: TIMEOUT });
  await waitForFunction(page, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: TIMEOUT });
  await sleep(3000); // let the renderer settle
  const adapter = await evaluate(page, async () => {
    const a = await navigator.gpu?.requestAdapter?.().catch(() => null);
    return a ? { vendor: a.info?.vendor, architecture: a.info?.architecture, device: a.info?.device, description: a.info?.description } : null;
  });
  const renderer = await evaluate(page, () => window.currentPatternRenderer?.backend ?? null);
  const gpuJudged = renderer === 'webgpu';
  console.log(`  renderer: ${renderer ?? 'none (WebGPU did not present)'}; adapter: ${JSON.stringify(adapter)}${process.env.GPU_NAME ? `; GPU_NAME=${process.env.GPU_NAME}` : ''}`);

  await page.getByRole('button', { name: 'Play', exact: true }).first().click({ timeout: 15000 });
  await waitForFunction(page, () => window.__TEST_HOOKS__?.getIsPlaying?.() === true, { timeout: TIMEOUT });
  const atPlay = await readSample(page);
  await sleep(WARMUP_S * 1000);
  await gc();
  const start = await readSample(page);
  const startupUnderruns = (start.underruns ?? 0) - (atPlay.underruns ?? 0);
  console.log(`  warm-up ${WARMUP_S} s: ${startupUnderruns} underrun(s) while the output started (reported, not judged)`);

  // ── A. playback ──
  console.log('\n[A] playback');
  const samplesA = [];
  const endA = Date.now() + MINUTES * 60_000;
  while (Date.now() < endA) {
    await sleep(Math.min(SAMPLE_S * 1000, Math.max(0, endA - Date.now())));
    const s = await readSample(page);
    samplesA.push(s);
    if (samplesA.length === 1 || s.underruns !== samplesA.at(-2)?.underruns || samplesA.length % Math.max(1, Math.round(60 / SAMPLE_S)) === 0) {
      console.log(`  +${Math.round((Date.now() - (endA - MINUTES * 60_000)) / 1000)} s  fps ${s.fps}  js ${mb(s.jsHeap)} MB  wasm ${mb(s.wasmHeap)} MB  underruns ${s.underruns}  long tasks ${s.longTasks}`);
    }
  }
  const fpsA = await evaluate(page, () => window.__soak.fps.slice());
  const endSampleA = samplesA.at(-1) ?? start;

  // ── B. module loads ──
  console.log('\n[B] module loads');
  await gc();
  const beforeLoads = await readSample(page);
  const loadMs = [];
  for (let i = 0; i < LOADS; i++) {
    const t0 = Date.now();
    await evaluate(page, (u) => window.__TEST_HOOKS__.loadModuleFromUrl(u), `${base}${MODULES[i % MODULES.length].slice(1)}`);
    await waitForFunction(page, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: TIMEOUT });
    loadMs.push(Date.now() - t0);
    await sleep(600);
  }
  await sleep(2000);
  await gc();
  const afterLoads = await readSample(page);
  const heapGrowthMB = mb((afterLoads.jsHeap ?? 0) - (beforeLoads.jsHeap ?? 0));
  console.log(`  ${LOADS} loads: median ${median(loadMs)} ms, p95 ${percentile(loadMs, 0.95)} ms; post-GC JS heap ${mb(beforeLoads.jsHeap)} → ${mb(afterLoads.jsHeap)} MB (${heapGrowthMB >= 0 ? '+' : ''}${heapGrowthMB}); wasm heap ${mb(beforeLoads.wasmHeap)} → ${mb(afterLoads.wasmHeap)} MB`);
  if (!afterLoads.playing) {
    await page.getByRole('button', { name: 'Play', exact: true }).first().click({ timeout: 15000 }).catch(() => {});
    await sleep(1000);
  }

  // ── C. shader switches ──
  console.log('\n[C] shader switches');
  const shaderFps = [];
  for (let i = 0; i < SWITCHES; i++) {
    const shader = CI_SHADER_FILES[i % CI_SHADER_FILES.length];
    await evaluate(page, (s) => window.__TEST_HOOKS__.selectShader(s), shader);
    await sleep(1800);
    const s = await readSample(page);
    shaderFps.push({ shader, fps: s.fps, gpuErrors: s.gpuErrors });
  }
  const final = await readSample(page);
  const phaseUnderruns = {
    playback: (endSampleA.underruns ?? 0) - (start.underruns ?? 0),
    loads: (afterLoads.underruns ?? 0) - (beforeLoads.underruns ?? 0),
    switches: (final.underruns ?? 0) - (afterLoads.underruns ?? 0),
  };
  const byShader = Object.fromEntries(CI_SHADER_FILES.map((f) => [f, shaderFps.filter((x) => x.shader === f).map((x) => x.fps).filter((x) => x != null)]));
  console.log(`  ${SWITCHES} switches; GPU errors ${final.gpuErrors}; still playing: ${final.playing}; underruns by phase ${JSON.stringify(phaseUnderruns)}`);

  const soak = await evaluate(page, () => ({ longTasks: window.__soak.longTasks, errors: window.__soak.errors, gpuErrors: window.__soak.gpuErrors }));
  await page.screenshot({ path: join(OUTPUT_DIR, 'app-after-soak.png') }).catch(() => {}); // the app as the soak leaves it
  await close();
  if (server) await server.close();

  // ── verdicts ──
  const underruns = (final.underruns ?? 0) - (start.underruns ?? 0);
  const uncaught = soak.errors.length + consoleErrors.filter((l) => /^pageerror|page crashed/.test(l)).length;
  const medianFps = median(fpsA.filter((x) => x > 0));
  const verdicts = [
    { name: `median fps ≥ ${THRESHOLDS.medianFps} (1080p, default shader)`, measured: medianFps, ok: gpuJudged ? medianFps >= THRESHOLDS.medianFps : null, note: gpuJudged ? '' : `not measured: the renderer is ${renderer ?? 'none'}, not WebGPU` },
    { name: `foreground audio underruns = ${THRESHOLDS.underruns}`, measured: underruns, ok: underruns <= THRESHOLDS.underruns, note: '' },
    { name: `post-GC JS heap growth ≤ ${THRESHOLDS.heapGrowthMB} MB over ${LOADS} loads`, measured: heapGrowthMB, ok: heapGrowthMB <= THRESHOLDS.heapGrowthMB, note: '' },
    { name: `uncaught errors = ${THRESHOLDS.uncaughtErrors}`, measured: uncaught, ok: uncaught <= THRESHOLDS.uncaughtErrors, note: uncaught ? [...soak.errors, ...consoleErrors].slice(0, 3).join(' | ') : '' },
  ];
  const report = {
    at: new Date().toISOString(),
    url,
    config: { MINUTES, LOADS, SWITCHES, SAMPLE_S, RENDERER },
    browser: info,
    gpu: { label: process.env.GPU_NAME ?? null, adapter, renderer },
    thresholds: THRESHOLDS,
    verdicts,
    underrunsByPhase: { startup: startupUnderruns, ...phaseUnderruns },
    playback: {
      seconds: Math.round(MINUTES * 60),
      fps: { median: medianFps, p5: percentile(fpsA, 0.05), min: fpsA.length ? Math.min(...fpsA) : null, samples: fpsA.length },
      longTasks: { count: soak.longTasks.length, p95Ms: percentile(soak.longTasks.map((t) => t.ms), 0.95), maxMs: soak.longTasks.length ? Math.max(...soak.longTasks.map((t) => t.ms)) : 0 },
      underruns: { events: underruns, seconds: (final.underrunSeconds ?? 0) - (start.underrunSeconds ?? 0) },
      jsHeapMB: { start: mb(start.jsHeap), end: mb(endSampleA.jsHeap) },
      wasmHeapMB: { start: mb(start.wasmHeap), end: mb(final.wasmHeap) },
    },
    loads: { count: LOADS, medianMs: median(loadMs), p95Ms: percentile(loadMs, 0.95), jsHeapMB: { before: mb(beforeLoads.jsHeap), after: mb(afterLoads.jsHeap), growth: heapGrowthMB } },
    switches: { count: SWITCHES, medianFpsByShader: Object.fromEntries(Object.entries(byShader).map(([k, v]) => [k, median(v)])), gpuErrors: final.gpuErrors },
    gpuErrors: soak.gpuErrors,
    consoleErrors: consoleErrors.slice(0, 20),
    samples: samplesA,
  };
  writeFileSync(join(OUTPUT_DIR, 'report.json'), JSON.stringify(report, null, 2));
  const md = [
    `# Soak — ${report.at}`,
    '',
    `Browser: ${info.product} ${info.version} · GPU: ${process.env.GPU_NAME ?? 'unnamed'} · adapter ${JSON.stringify(adapter)} · renderer **${renderer ?? 'none'}** · URL ${url}`,
    `Run: ${MINUTES} min playback, ${LOADS} loads, ${SWITCHES} shader switches, 1920×1080.`,
    '',
    '| Check | Measured | Result |',
    '|---|---|---|',
    ...verdicts.map((v) => `| ${v.name} | ${v.measured} | ${v.ok === null ? `**not measured** — ${v.note}` : v.ok ? 'pass' : `**FAIL** ${v.note}`} |`),
    '',
    `Underruns by phase: startup (first ${WARMUP_S} s, not judged) ${startupUnderruns}, playback ${phaseUnderruns.playback}, loads ${phaseUnderruns.loads}, shader switches ${phaseUnderruns.switches}.${soak.gpuErrors.length ? ` GPU errors: ${soak.gpuErrors.slice(0, 3).join(' | ')}.` : ''}`,
    '',
    `Long tasks: ${report.playback.longTasks.count} (p95 ${report.playback.longTasks.p95Ms} ms, max ${report.playback.longTasks.maxMs} ms). JS heap ${report.playback.jsHeapMB.start} → ${report.playback.jsHeapMB.end} MB over playback; wasm heap ${report.playback.wasmHeapMB.start} → ${report.playback.wasmHeapMB.end} MB. Loads: median ${report.loads.medianMs} ms, p95 ${report.loads.p95Ms} ms. GPU errors: ${soak.gpuErrors.length}.`,
    '',
  ].join('\n');
  writeFileSync(join(OUTPUT_DIR, 'report.md'), md);
  console.log(`\n${md}`);
  const failed = verdicts.filter((v) => v.ok === false);
  console.log(failed.length ? `FAILED: ${failed.map((v) => v.name).join('; ')}` : 'soak: no judged threshold failed');
  process.exit(failed.length && !process.env.SOAK_REPORT_ONLY ? 1 : 0);
}

await main();
