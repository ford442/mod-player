#!/usr/bin/env node
/**
 * Error-boundary smoke (#564): a real render error in every boundary, on a production build.
 *
 * For each boundary the script makes its subtree throw while a module plays (`window.__injectRenderFault`,
 * utils/renderFaultInjection.ts — the same throw a broken component produces) and checks:
 *   1. the recovery UI for that boundary appears, with Reload page / Copy diagnostics (and Try again
 *      where retrying can work), each ≥ 44 px;
 *   2. it is the only boundary that fell over, and the audio kept playing (the engine sits above all
 *      boundaries but the root);
 *   3. the audio controls still work — Pause then Resume, through the transport's own buttons or, when
 *      the transport is the failed boundary, through its safe-mode Play / Pause / Stop;
 *   4. "Copy diagnostics" puts a report on the clipboard that contains the `react-error` fault;
 *   5. clearing the fault and pressing "Try again" restores the region.
 * Then the root boundary (the whole app: only Reload / diagnostics can be offered, audio stops with the
 * page), and a lazy chunk that cannot be loaded (what a redeploy does to an open tab).
 *
 * Usage (a preview of the production build must be running):
 *   npm run build && npm run preview -- --port 4173 --host 127.0.0.1 &
 *   BASE_URL=http://127.0.0.1:4173 node scripts/boundary-smoke.mjs
 *
 * Env: BASE_URL (default http://127.0.0.1:4173), OUTPUT_DIR (default ./artifacts/boundary-smoke), TIMEOUT (ms).
 * Writes report.json and one screenshot per boundary into OUTPUT_DIR; exits 1 on any failed check.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { evaluate, launchBrowser, openPage, waitForFunction } from './lib/browser-launch.mjs';
import { AUDIO_CHROME_ARGS, buildAudioSmokeUrl } from './lib/audio-smoke-config.mjs';
import { countersAdvanced, readPlaybackCountersInBrowser } from './lib/audio-smoke-counters.mjs';

const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const OUTPUT_DIR = process.env.OUTPUT_DIR || join(process.cwd(), 'artifacts', 'boundary-smoke');
const TIMEOUT = Number(process.env.TIMEOUT || 90000);
mkdirSync(OUTPUT_DIR, { recursive: true });

/** Boundaries mounted in the default test-profile page, in the order they are exercised. */
const BOUNDARIES = [
  { id: 'visualizer', title: /visualizer stopped/i },
  { id: 'transport', title: /safe mode/i },
  { id: 'panel:controls', title: /couldn.t be shown/i },
  { id: 'panel:side', title: /couldn.t be shown/i },
  { id: 'panel:editor', title: /couldn.t be shown/i },
  { id: 'panel:library', title: /couldn.t be shown/i },
  { id: 'lazy:export', title: /couldn.t be shown/i },
];

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slug = (id) => id.replace(/[^a-z0-9]+/gi, '-');

/** Uncaught page errors and console errors, minus the requests this script aborts on purpose. */
const pageErrors = [];
// React logs each error a boundary catches with console.error, in production builds too: for the faults
// this script injects that is the boundary working, not an uncaught error (those arrive as `pageerror`).
const ignoredPatterns = [/Injected render fault/];
function watch(page) {
  page.on('pageerror', (err) => pageErrors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (ignoredPatterns.some((re) => re.test(text))) return;
    pageErrors.push(`console.error: ${text}`);
  });
}

/** A visible button by exact accessible name: role queries skip the hidden duplicates the stage chrome keeps in the DOM. */
const visibleButton = (page, name) => page.getByRole('button', { name, exact: true }).first();

const alertFor = (page, id) => page.locator(`[role="alert"][data-boundary="${id}"]`);

async function isPlaying(page) {
  return evaluate(page, () => window.__TEST_HOOKS__?.getIsPlaying?.() === true);
}

async function advancing(page, ms = 1200) {
  const before = await evaluate(page, readPlaybackCountersInBrowser);
  await sleep(ms);
  const after = await evaluate(page, readPlaybackCountersInBrowser);
  return countersAdvanced(before, after).advanced;
}

async function waitPlaying(page, want, timeout = 10000) {
  await waitForFunction(page, (w) => (window.__TEST_HOOKS__?.getIsPlaying?.() === true) === w, { timeout }).catch(() => {});
  return (await isPlaying(page)) === want;
}

async function boot(page) {
  await page.goto(buildAudioSmokeUrl(BASE_URL, { renderer: 'html' }), { waitUntil: 'load', timeout: TIMEOUT });
  await waitForFunction(page, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: TIMEOUT });
}

async function startPlayback(page) {
  await visibleButton(page, 'Play').click({ timeout: 10000 });
  await waitForFunction(page, () => window.__TEST_HOOKS__?.getIsPlaying?.() === true, { timeout: TIMEOUT });
}

/** Pause then resume through whichever buttons are on screen: proof the audio controls work. */
async function pauseAndResume(page, { minimal }) {
  const pause = minimal ? page.locator('[data-testid="minimal-transport"] [data-action="pause"]') : visibleButton(page, 'Pause');
  const resume = minimal ? page.locator('[data-testid="minimal-transport"] [data-action="play"]') : visibleButton(page, 'Resume');
  await pause.click({ timeout: 5000 });
  const paused = await waitPlaying(page, false);
  await resume.click({ timeout: 5000 });
  const resumed = await waitPlaying(page, true);
  return { paused, resumed };
}

async function buttonInfo(alert) {
  const out = {};
  for (const name of ['Try again', 'Reload page', 'Copy diagnostics']) {
    const button = alert.getByRole('button', { name });
    if ((await button.count()) === 0) {
      out[name] = null;
      continue;
    }
    const box = await button.first().boundingBox();
    out[name] = box ? { w: Math.round(box.width), h: Math.round(box.height) } : { w: 0, h: 0 };
  }
  return out;
}

async function copyDiagnosticsReport(page, alert) {
  await page.evaluate(() => navigator.clipboard.writeText('(empty)'));
  await alert.getByRole('button', { name: 'Copy diagnostics' }).click({ timeout: 5000 });
  await alert.getByRole('status').waitFor({ timeout: 10000 });
  const status = (await alert.getByRole('status').innerText()).trim();
  const text = await page.evaluate(() => navigator.clipboard.readText()).catch(() => '');
  let report = null;
  try {
    report = JSON.parse(text);
  } catch {
    /* leave null */
  }
  return { status, report };
}

async function exerciseBoundary(page, { id, title }) {
  console.log(`\n[${id}]`);
  await page.evaluate((i) => window.__injectRenderFault(i), id);
  const alert = alertFor(page, id);
  const shown = await alert.waitFor({ timeout: 8000 }).then(() => true, () => false);
  check(`${id}: recovery UI appears`, shown);
  if (!shown) return;
  await page.screenshot({ path: join(OUTPUT_DIR, `boundary-${slug(id)}.png`) });

  const heading = (await alert.locator('p').first().innerText()).trim();
  check(`${id}: heading reads as plain language`, title.test(heading), `"${heading}"`);
  const buttons = await buttonInfo(alert);
  check(`${id}: Try again / Reload page / Copy diagnostics are present`, buttons['Try again'] && buttons['Reload page'] && buttons['Copy diagnostics']);
  check(
    `${id}: buttons are at least 44x44`,
    Object.values(buttons).every((b) => b && b.w >= 44 && b.h >= 44),
    JSON.stringify(buttons),
  );

  const others = await page.locator('[role="alert"][data-boundary]').evaluateAll((els) => els.map((e) => e.getAttribute('data-boundary')));
  check(`${id}: no other boundary fell over`, others.length === 1 && others[0] === id, others.join(','));
  check(`${id}: audio kept playing`, (await isPlaying(page)) && (await advancing(page)));

  const minimal = id === 'transport';
  if (minimal) {
    check(`${id}: safe-mode Play / Pause / Stop are shown`, (await page.locator('[data-testid="minimal-transport"] button').count()) === 3);
  }
  const { paused, resumed } = await pauseAndResume(page, { minimal });
  check(`${id}: audio controls still work (pause, then resume)`, paused && resumed, `paused=${paused} resumed=${resumed}`);
  check(`${id}: audio advances after resume`, await advancing(page));

  const { status, report } = await copyDiagnosticsReport(page, alert);
  const fault = report?.faults?.find((f) => f.kind === 'react-error' && f.source === `boundary:${id}`);
  check(`${id}: Copy diagnostics reports the react-error fault`, status.startsWith('Copied') && Boolean(fault), `${status}${fault ? ` · "${fault.message}"` : ''}`);

  await page.evaluate(() => window.__injectRenderFault(null));
  await alert.getByRole('button', { name: 'Try again' }).click({ timeout: 5000 });
  const gone = await alert.waitFor({ state: 'detached', timeout: 5000 }).then(() => true, () => false);
  check(`${id}: Try again restores the region`, gone);
  if (minimal) {
    check(`${id}: the full transport is back`, await visibleButton(page, 'Pause').isVisible());
  }
  check(`${id}: audio still playing after recovery`, (await isPlaying(page)) && (await advancing(page)));
}

async function exerciseRoot(page, context) {
  console.log('\n[root]');
  await page.evaluate(() => window.__injectRenderFault('root'));
  const alert = alertFor(page, 'root');
  const shown = await alert.waitFor({ timeout: 8000 }).then(() => true, () => false);
  check('root: recovery UI replaces the app', shown);
  if (!shown) return;
  await page.screenshot({ path: join(OUTPUT_DIR, 'boundary-root.png') });
  check('root: the app is gone, only the fallback is on screen', (await page.locator('[data-transport-state]:visible').count()) === 0);
  const buttons = await buttonInfo(alert);
  check('root: Reload page / Try again / Copy diagnostics are present', buttons['Reload page'] && buttons['Try again'] && buttons['Copy diagnostics']);
  check('root: buttons are at least 44x44', Object.values(buttons).every((b) => b && b.w >= 44 && b.h >= 44), JSON.stringify(buttons));
  const primary = await alert.getByRole('button').first().innerText();
  check('root: Reload page is the first action', /reload page/i.test(primary), primary.trim());

  const { status, report } = await copyDiagnosticsReport(page, alert);
  check('root: Copy diagnostics reports the react-error fault', status.startsWith('Copied') && report?.faults?.some((f) => f.kind === 'react-error' && f.source === 'boundary:root'), status);

  await page.evaluate(() => window.__injectRenderFault(null));
  await alert.getByRole('button', { name: 'Try again' }).click({ timeout: 5000 });
  const back = await page.locator('[data-transport-state]:visible').first().waitFor({ timeout: TIMEOUT }).then(() => true, () => false);
  check('root: Try again brings the player back', back);
  await waitForFunction(page, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: TIMEOUT }).catch(() => {});
  await startPlayback(page).catch(() => {});
  check('root: and it plays again', (await isPlaying(page)) && (await advancing(page)));

  await page.evaluate(() => window.__injectRenderFault('root'));
  await alert.waitFor({ timeout: 8000 });
  await page.evaluate(() => window.__injectRenderFault(null)); // a reload clears page state anyway; make the intent explicit
  await alert.getByRole('button', { name: 'Reload page' }).click();
  const reloaded = await waitForFunction(page, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: TIMEOUT }).then(() => true, () => false);
  check('root: Reload page returns to a working player', reloaded && (await page.locator('[role="alert"][data-boundary]').count()) === 0);
  void context;
}

async function exerciseFailedChunk(browser) {
  console.log('\n[lazy chunk that cannot be loaded — what a redeploy does to an open tab]');
  const { page, context } = await openPage(browser, 'playwright');
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(BASE_URL).origin });
  ignoredPatterns.push(/ExportPanel-.*\.js/, /Failed to load resource/i, /net::ERR_FAILED/i);
  watch(page);
  await context.route('**/assets/ExportPanel-*.js', (route) => route.abort('failed'));
  await boot(page);
  const alert = alertFor(page, 'lazy:export');
  const shown = await alert.waitFor({ timeout: 15000 }).then(() => true, () => false);
  check('chunk: the panel shows a recovery message instead of crashing the page', shown);
  if (!shown) return;
  await page.screenshot({ path: join(OUTPUT_DIR, 'boundary-lazy-export-chunk-failed.png') });
  const text = (await alert.innerText()).replace(/\s+/g, ' ');
  check('chunk: it says the page may be out of date and to reload', /couldn.t be loaded/i.test(text) && /newer version/i.test(text) && /reload/i.test(text), text.slice(0, 160));
  check('chunk: "Try again" is not offered (the rejection is cached for the life of the page)', (await alert.getByRole('button', { name: 'Try again' }).count()) === 0);
  check('chunk: Reload page is offered', (await alert.getByRole('button', { name: 'Reload page' }).count()) === 1);
  check('chunk: the rest of the player is intact', (await page.locator('[data-transport-state]:visible').count()) === 1 && (await page.locator('[role="alert"][data-boundary]').count()) === 1);
  await startPlayback(page);
  check('chunk: audio plays and advances', (await isPlaying(page)) && (await advancing(page)));
  const { status, report } = await copyDiagnosticsReport(page, alert);
  check('chunk: Copy diagnostics works', status.startsWith('Copied') && report?.faults?.some((f) => f.source === 'boundary:lazy:export'), status);
  await context.close();
}

async function main() {
  console.log(`boundary smoke against ${BASE_URL}`);
  const { browser, engine, close, info } = await launchBrowser({ args: AUDIO_CHROME_ARGS, headless: true });
  if (engine !== 'playwright') throw new Error('boundary-smoke needs Playwright (clipboard permissions, request routing)');
  try {
    const { page, context } = await openPage(browser, engine);
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(BASE_URL).origin });
    watch(page);
    await boot(page);
    await startPlayback(page);
    check('baseline: module plays and advances before any fault', (await isPlaying(page)) && (await advancing(page)));
    check('baseline: no boundary is showing', (await page.locator('[role="alert"][data-boundary]').count()) === 0);

    for (const boundary of BOUNDARIES) await exerciseBoundary(page, boundary);
    await exerciseRoot(page, context);
    await context.close();

    await exerciseFailedChunk(browser);

    check('no uncaught page errors or console errors during the run', pageErrors.length === 0, pageErrors.slice(0, 5).join(' | '));
  } finally {
    await close();
    const failed = results.filter((r) => !r.ok);
    const report = { baseUrl: BASE_URL, browser: info, at: new Date().toISOString(), total: results.length, failed: failed.length, results, pageErrors };
    writeFileSync(join(OUTPUT_DIR, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed — report: ${join(OUTPUT_DIR, 'report.json')}`);
    if (failed.length) {
      for (const f of failed) console.error(`  FAILED: ${f.name} ${f.detail}`);
      process.exitCode = 1;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
