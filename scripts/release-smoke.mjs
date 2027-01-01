#!/usr/bin/env node
/**
 * Release smoke (#565): is the build at BASE_URL the expected commit, isolated, playing and quiet?
 *
 *   BASE_URL=https://go.1ink.us/xm-player/ npm run smoke:release
 *
 * Env: BASE_URL (required, with the subpath), EXPECT_SHA (default: `git rev-parse HEAD`),
 * EXPECT_PROFILE (test | public, default public), RENDERER (default html; `default` sends no ?renderer=, for a
 * machine with a real GPU: add HEADED=1), ALLOW_DIRTY=1 (local builds only), OUTPUT_DIR, TIMEOUT (ms).
 *
 * The default run uses the HTML renderer because headless Chromium without a GPU cannot present WebGPU.
 * It therefore says nothing about the WebGPU visualizer: that is the manual real-GPU check.
 * The HTML grid is also much shorter than the canvas, so a second, layout-only pass (public profile) opens the
 * opt-in WebGL2 canvas, which has the WebGPU canvas's layout, at FOLD_VIEWPORTS and checks the fold (#559).
 * Writes report.json and one screenshot per viewport into OUTPUT_DIR; exits 1 on any failed check.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AUDIO_CHROME_ARGS, buildAudioSmokeUrl } from './lib/audio-smoke-config.mjs';
import { countersAdvanced, readPlaybackCountersInBrowser } from './lib/audio-smoke-counters.mjs';
import { evaluate, launchBrowser, waitForFunction } from './lib/browser-launch.mjs';

if (!process.env.BASE_URL) {
  console.error('usage: BASE_URL=https://host/base/ npm run smoke:release');
  process.exit(2);
}
const base = process.env.BASE_URL.replace(/\/?$/, '/');
const EXPECT_SHA = process.env.EXPECT_SHA || execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const EXPECT_PROFILE = process.env.EXPECT_PROFILE || 'public';
const RENDERER = process.env.RENDERER || 'html';
const OUTPUT_DIR = resolve(process.env.OUTPUT_DIR || join('artifacts', 'release-smoke'));
const TIMEOUT = Number(process.env.TIMEOUT || 90000);
mkdirSync(OUTPUT_DIR, { recursive: true });

/** The #563 viewport matrix. `play`: also play; `fold`: Play must be visible without scrolling. */
const VIEWPORTS = [
  { width: 1440, height: 900, play: true, fold: true },
  { width: 390, height: 844, play: true, fold: true },
  { width: 844, height: 390 },
  { width: 820, height: 1180 },
  { width: 1920, height: 1080 },
];
/** Desktop sizes at which Play must be above the fold with the real canvas layout (#559). */
const FOLD_VIEWPORTS = [
  { width: 1280, height: 720 },
  { width: 1366, height: 768 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
];
/**
 * Console lines / requests that are expected. Every entry needs a reason.
 * In code rather than here, because it needs the request object: a HEAD that already got its 2xx and is then
 * reported ERR_ABORTED. The app's two HEAD pre-flights (utils/parserWorker.ts, audio/engine/workletUrls.ts)
 * end this way in Chromium; a HEAD has no body, so nothing was lost. Anything else that fails still counts.
 */
const ALLOW = [];

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const allowed = (line) => ALLOW.some((a) => a.pattern.test(line));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(browser, viewport) {
  const size = `${viewport.width}x${viewport.height}`;
  console.log(`\n[${size}]`);
  const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
  const page = await context.newPage();
  const consoleLines = [];
  const badRequests = [];
  page.on('pageerror', (e) => consoleLines.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') consoleLines.push(`console.${m.type()}: ${m.text()}`);
  });
  const failures = [];
  context.on('requestfailed', (r) => {
    failures.push(
      (async () => {
        const errorText = r.failure()?.errorText;
        if (r.method() === 'HEAD' && errorText === 'net::ERR_ABORTED' && (await r.response())?.ok()) return;
        badRequests.push(`failed (${errorText}) ${r.method()} ${r.url()}`);
      })(),
    );
  });
  context.on('response', (r) => {
    if (r.status() >= 300 && r.status() !== 304) badRequests.push(`HTTP ${r.status()} ${r.url()}`);
  });

  try {
    const url = RENDERER === 'default' ? base : buildAudioSmokeUrl(base, { renderer: RENDERER, audioDiag: false });
    const response = await page.goto(url, { waitUntil: 'load', timeout: TIMEOUT });
    const headers = await response.headersArray();
    for (const [name, want] of [['cross-origin-opener-policy', 'same-origin'], ['cross-origin-embedder-policy', 'require-corp']]) {
      const got = headers.filter((h) => h.name.toLowerCase() === name).map((h) => h.value);
      check(`${size}: one ${name}: ${want}`, got.length === 1 && got[0] === want, JSON.stringify(got));
    }
    await waitForFunction(page, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: TIMEOUT });
    const seen = await evaluate(page, async () => ({
      meta: document.querySelector('meta[name="xasm-build"]')?.getAttribute('content') ?? null,
      version: await (await fetch(`version.json?t=${Date.now()}`, { cache: 'no-store' })).json(),
      isolated: crossOriginIsolated,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    const dirtyOk = process.env.ALLOW_DIRTY === '1';
    check(`${size}: version.json is the expected commit`, seen.version.sha === EXPECT_SHA && (dirtyOk || seen.version.dirty === false), `${seen.version.sha} dirty=${seen.version.dirty}`);
    check(`${size}: profile is ${EXPECT_PROFILE}`, seen.version.profile === EXPECT_PROFILE, seen.version.profile);
    check(`${size}: the running page is that commit`, (dirtyOk ? seen.meta?.replace(/-dirty$/, '') : seen.meta) === EXPECT_SHA, seen.meta);
    check(`${size}: crossOriginIsolated`, seen.isolated === true);
    check(`${size}: no horizontal scroll`, seen.scrollWidth <= seen.clientWidth, `${seen.scrollWidth} <= ${seen.clientWidth}`);

    const playButton = page.getByRole('button', { name: 'Play', exact: true }).first();
    // Public profile only: the test profile's shader picker and extra controls put Play below the fold on a phone
    // (y=877 of 844 at 390x844, 2026-12-18). That build is staging only.
    if (viewport.fold && EXPECT_PROFILE === 'public') {
      const box = await playButton.boundingBox();
      check(`${size}: Play is visible without scrolling`, box && box.y >= 0 && box.y + box.height <= viewport.height, box ? `y=${Math.round(box.y)}` : 'no Play button');
    }
    if (viewport.play) {
      await playButton.click({ timeout: 15000 });
      await waitForFunction(page, () => window.__TEST_HOOKS__?.getIsPlaying?.() === true, { timeout: TIMEOUT });
      const before = await evaluate(page, readPlaybackCountersInBrowser);
      await sleep(3000);
      const after = await evaluate(page, readPlaybackCountersInBrowser);
      check(`${size}: playback advances`, countersAdvanced(before, after).advanced);
    }
    await page.screenshot({ path: join(OUTPUT_DIR, `${size}.png`) });
  } catch (err) {
    check(`${size}: run completed`, false, String(err).split('\n')[0]);
    await page.screenshot({ path: join(OUTPUT_DIR, `${size}-failed.png`) }).catch(() => {});
  }
  await Promise.all(failures);
  const noisy = consoleLines.filter((l) => !allowed(l));
  check(`${size}: no console errors or warnings`, noisy.length === 0, noisy.slice(0, 5).join(' | '));
  const bad = badRequests.filter((l) => !allowed(l));
  check(`${size}: no failed requests, HTTP >= 400 or redirects`, bad.length === 0, bad.slice(0, 5).join(' | '));
  await context.close();
}

/** Layout only. Console warnings are not checked: the WebGL2 opt-in warns by design (#462). */
async function runCanvasFold(browser, viewport) {
  const size = `${viewport.width}x${viewport.height} canvas`;
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const fileName = `${viewport.width}x${viewport.height}-canvas`;
  try {
    await page.goto(`${base}?webgl2=1`, { waitUntil: 'load', timeout: TIMEOUT });
    await waitForFunction(page, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: TIMEOUT });
    // Loading adds the seek bar: measure once the layout has held still for 10 frames.
    const seen = await evaluate(page, async () => {
      const measure = () => {
        const canvas = document.querySelector('canvas[data-shader-preview-source="true"]');
        const play = [...document.querySelectorAll('.stage-chrome button')].find((b) => /\bPlay$/.test(b.textContent.trim()));
        const rect = (el) => {
          const r = el?.getBoundingClientRect();
          return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
        };
        return { canvas: rect(canvas), play: rect(play), renderer: canvas?.dataset.renderer ?? null, buffer: canvas ? canvas.width / canvas.height : 0 };
      };
      let last = '';
      for (let still = 0, frames = 0; still < 10 && frames < 300; frames++) {
        await new Promise((r) => requestAnimationFrame(r));
        const now = JSON.stringify(measure());
        still = now === last ? still + 1 : 0;
        last = now;
      }
      return measure();
    });
    const { canvas, play } = seen;
    check(`${size}: the WebGL2 canvas is laid out`, seen.renderer === 'webgl2' && canvas.width >= 200 && canvas.height >= 200, `${seen.renderer} ${Math.round(canvas?.width)}x${Math.round(canvas?.height)}`);
    check(`${size}: the canvas keeps its aspect ratio`, canvas && Math.abs(canvas.width / canvas.height - seen.buffer) < 0.01);
    check(`${size}: Play is visible without scrolling`, play && play.y >= 0 && play.y + play.height <= viewport.height, play ? `y=${Math.round(play.y)}` : 'no Play button');
  } catch (err) {
    check(`${size}: run completed`, false, String(err).split('\n')[0]);
  }
  await page.screenshot({ path: join(OUTPUT_DIR, `${fileName}.png`) }).catch(() => {});
  await context.close();
}

const { browser, engine, close, info } = await launchBrowser({ args: AUDIO_CHROME_ARGS, headless: !process.env.HEADED });
if (engine !== 'playwright') throw new Error('smoke:release needs Playwright');
console.log(`release smoke: ${base} expecting ${EXPECT_SHA} (${EXPECT_PROFILE}), renderer=${RENDERER}`);
try {
  for (const viewport of VIEWPORTS) await run(browser, viewport);
  // Public profile only, like the fold check above. Nothing plays here, so the pages can share the CPU.
  if (EXPECT_PROFILE === 'public') {
    console.log('\n[canvas layout, ?webgl2=1]');
    await Promise.all(FOLD_VIEWPORTS.map((viewport) => runCanvasFold(browser, viewport)));
  }
} finally {
  await close();
}
const failed = results.filter((r) => !r.ok);
writeFileSync(join(OUTPUT_DIR, 'report.json'), JSON.stringify({ at: new Date().toISOString(), base, expected: EXPECT_SHA, profile: EXPECT_PROFILE, renderer: RENDERER, browser: info, allow: ALLOW.map((a) => String(a.pattern)), results }, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
