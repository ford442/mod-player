#!/usr/bin/env node
/**
 * Redeploy smoke (#564): what happens to a browser that has the app when a new build is published.
 *
 * It serves a built dist/ ("A") from a local server that applies public/.htaccess's cache policy
 * (scripts/lib/policy-server.mjs), then swaps in a derived "next deploy" ("B": new hashes on every
 * bundle file, changed shaders, a new commit — scripts/lib/next-build.mjs) the way a deploy swaps the
 * directory on a host, and checks both kinds of visitor end on B without a hard refresh:
 *
 *  1. An ALREADY-OPEN TAB (playing music, service worker active). After the deploy: the update banner
 *     appears (and the music is not interrupted); a lazy chunk that A named and B no longer has fails
 *     into a recovery panel, not a crashed page; the banner's Reload lands on B — new commit, new
 *     entry chunk, new shaders — and everything works.
 *  2. A RETURNING BROWSER (visited A earlier; HTTP cache and service worker populated). A plain
 *     navigation after the deploy gets B: new commit, new entry, new shaders, no 404s, no request for A's
 *     files, unchanged `?v=` files (the wasm) not downloaded again, and the old service worker
 *     generation's cache deleted.
 *  3. OFFLINE RELOAD. With the network cut, a reload still boots the app and loads a module.
 *
 * Usage: npm run build, then
 *   node scripts/redeploy-smoke.mjs
 * Env: DIST (default dist), OUTPUT_DIR (default ./artifacts/redeploy-smoke), TIMEOUT (ms, default 90000).
 * Writes report.json (+ screenshots); exits 1 on any failed check.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { evaluate, launchBrowser, openPage, waitForFunction } from './lib/browser-launch.mjs';
import { AUDIO_CHROME_ARGS, buildAudioSmokeUrl } from './lib/audio-smoke-config.mjs';
import { countersAdvanced, readPlaybackCountersInBrowser } from './lib/audio-smoke-counters.mjs';
import { SHADER_MARKER, makeNextBuild } from './lib/next-build.mjs';
import { startPolicyServer } from './lib/policy-server.mjs';

const DIST = resolve(process.env.DIST || 'dist');
const OUTPUT_DIR = resolve(process.env.OUTPUT_DIR || join('artifacts', 'redeploy-smoke'));
const TIMEOUT = Number(process.env.TIMEOUT || 90000);
const SHADER = 'shaders/patternv0.30b.wgsl';
mkdirSync(OUTPUT_DIR, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const visibleButton = (page, name) => page.getByRole('button', { name, exact: true }).first();
const alertFor = (page, id) => page.locator(`[role="alert"][data-boundary="${id}"]`);

/** Everything a page requested: URL, status, whether the service worker answered, and failures. */
function trace(page, label) {
  const entries = [];
  page.on('response', (res) => {
    entries.push({ label, url: res.url(), status: res.status(), fromServiceWorker: res.fromServiceWorker() });
  });
  page.on('requestfailed', (req) => entries.push({ label, url: req.url(), status: 0, method: req.method(), failure: req.failure()?.errorText }));
  return entries;
}

const pageErrors = [];
function watchErrors(page) {
  page.on('pageerror', (err) => pageErrors.push(`pageerror: ${err.message}`));
}

async function isPlaying(page) {
  return evaluate(page, () => window.__TEST_HOOKS__?.getIsPlaying?.() === true);
}
async function advancing(page, ms = 1200) {
  const before = await evaluate(page, readPlaybackCountersInBrowser);
  await sleep(ms);
  const after = await evaluate(page, readPlaybackCountersInBrowser);
  return countersAdvanced(before, after).advanced;
}
async function bootApp(page, url) {
  await page.goto(url, { waitUntil: 'load', timeout: TIMEOUT });
  await waitForFunction(page, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: TIMEOUT });
}
async function startPlayback(page) {
  await visibleButton(page, 'Play').click({ timeout: 10000 });
  await waitForFunction(page, () => window.__TEST_HOOKS__?.getIsPlaying?.() === true, { timeout: TIMEOUT });
}

/** What the page says it is: commit, entry chunk, and the content-version of the default shader. */
async function identity(page) {
  return evaluate(
    page,
    async (shaderPath) => {
      const meta = document.querySelector('meta[name="xasm-build"]')?.getAttribute('content') ?? null;
      const entry = [...document.scripts].map((s) => s.src).find((s) => /\/assets\/index-[^/]+\.js$/.test(s)) ?? null;
      const table = JSON.parse(document.getElementById('xasm-asset-versions')?.textContent ?? '{}');
      const version = table[shaderPath] ?? null;
      const url = `/${shaderPath}${version ? `?v=${version}` : ''}`;
      const body = await (await fetch(url)).text();
      const live = await (await fetch(`/version.json?t=${Date.now()}`, { cache: 'no-store' })).json();
      return { meta, entry, shaderVersion: version, shaderHasMarker: body.includes(String('// next-build marker')), liveSha: live.sha };
    },
    SHADER,
  );
}

async function swState(page) {
  return evaluate(page, async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    const keys = await caches.keys();
    return { controlled: Boolean(navigator.serviceWorker.controller), active: Boolean(reg?.active), caches: keys.filter((k) => k.startsWith('mod-player-')) };
  });
}
async function waitForServiceWorker(page, predicate, label, timeout = 20000) {
  const end = Date.now() + timeout;
  let state = await swState(page);
  while (Date.now() < end && !predicate(state)) {
    await sleep(250);
    state = await swState(page);
  }
  return { ok: predicate(state), state, label };
}

const readVersion = (dir) => JSON.parse(readFileSync(join(dir, 'version.json'), 'utf8'));
/** The cache generation a dist's service worker was stamped with (a dirty-tree build adds its build time). */
const workerBuildId = (dir) => /const BUILD_ID = '([^']+)'/.exec(readFileSync(join(dir, 'sw.js'), 'utf8'))?.[1] ?? '';

async function main() {
  const A = DIST;
  const B = join(OUTPUT_DIR, 'dist-next');
  const versionA = readVersion(A);
  const next = makeNextBuild(A, B, { marker: 'redeploy-smoke' });
  const versionB = readVersion(B);
  console.log(`redeploy smoke: A ${versionA.sha.slice(0, 12)} → B ${versionB.sha.slice(0, 12)} (${next.renamed.size} renamed bundle files, ${Object.keys(next.shaderVersions).length} changed shaders)`);

  const server = await startPolicyServer({ root: A });
  const url = buildAudioSmokeUrl(server.origin, { renderer: 'html' });
  const { browser, engine, close, info } = await launchBrowser({ args: AUDIO_CHROME_ARGS, headless: true });
  if (engine !== 'playwright') throw new Error('redeploy-smoke needs Playwright (service-worker + offline control)');

  try {
    // ── 1. an already-open tab ────────────────────────────────────────────────────────────────
    console.log('\n[already-open tab]');
    const open = await openPage(browser, engine);
    watchErrors(open.page);
    const openTrace = trace(open.page, 'open');
    await bootApp(open.page, url);
    await startPlayback(open.page);
    const idA = await identity(open.page);
    check('A: page reports commit A and A\'s shaders', idA.meta?.startsWith(versionA.sha) && idA.liveSha === versionA.sha && !idA.shaderHasMarker, `${idA.meta?.slice(0, 12)} ${idA.entry?.split('/').pop()}`);
    const sw1 = await waitForServiceWorker(open.page, (s) => s.controlled && s.caches.includes(`mod-player-${workerBuildId(A)}`), 'A worker');
    check('A: service worker is active and controls the page, with its own cache generation', sw1.ok, JSON.stringify(sw1.state));
    check('A: no update banner while the build is current', (await open.page.getByTestId('update-banner').count()) === 0);
    check('A: audio is playing', (await isPlaying(open.page)) && (await advancing(open.page)));

    server.setRoot(B); // ← the deploy
    server.clearLog();
    console.log('  … deployed B');

    // The user opens something that lazy-loads: a chunk A names and B no longer has. (The watcher's other
    // triggers — visibility, online, the 10-minute interval — are unit-tested in tests/unit/buildUpdate.test.ts;
    // a failed chunk is the one that cannot wait, so it forces the check.)
    await visibleButton(open.page, '📁 Library').click({ timeout: 10000 }).catch(async () => open.page.getByRole('button', { name: /library/i }).last().click());
    const chunkAlert = alertFor(open.page, 'lazy:library');
    const chunkFailed = await chunkAlert.waitFor({ timeout: 15000 }).then(() => true, () => false);
    check('open tab: a chunk the new server no longer has fails into a recovery panel', chunkFailed);
    if (chunkFailed) {
      const text = (await chunkAlert.innerText()).replace(/\s+/g, ' ');
      check('open tab: it tells the user the page is out of date and to reload', /out of date/i.test(text) && /reload/i.test(text), text.slice(0, 140));
    }
    const banner = open.page.getByTestId('update-banner');
    const bannerShown = await banner.waitFor({ timeout: 15000 }).then(() => true, () => false);
    check('open tab: the failed chunk makes the update banner appear', bannerShown);
    if (bannerShown) {
      const text = (await banner.innerText()).replace(/\s+/g, ' ');
      check('open tab: it says a new version is available and warns reloading stops the music', /new version is available/i.test(text) && /stop the music/i.test(text), text);
    }
    await open.page.screenshot({ path: join(OUTPUT_DIR, 'open-tab-stale-chunk-and-banner.png') });
    check('open tab: the rest of the page and the music are unaffected (nothing reloaded by itself)', (await isPlaying(open.page)) && (await advancing(open.page)) && (await open.page.locator('[data-transport-state]:visible').count()) === 1);
    const stale404 = openTrace.filter((e) => e.status === 404 && /\/assets\//.test(e.url));
    check('open tab: the failing request was the removed chunk, a 404 on assets/', stale404.length >= 1, stale404.map((e) => e.url.split('/').pop()).join(', '));

    // Reload from the banner — a normal reload, not a hard refresh.
    await Promise.all([open.page.waitForEvent('load', { timeout: TIMEOUT }), banner.getByRole('button', { name: 'Reload' }).click()]);
    await waitForFunction(open.page, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: TIMEOUT });
    const idB = await identity(open.page);
    check('open tab after Reload: commit B', idB.meta === versionB.sha && idB.liveSha === versionB.sha, `${idB.meta?.slice(0, 12)}`);
    check('open tab after Reload: B\'s entry chunk', idB.entry !== idA.entry && idB.entry?.includes('/assets/index-'), idB.entry?.split('/').pop());
    check('open tab after Reload: B\'s shaders (new version, new content)', idB.shaderVersion !== idA.shaderVersion && idB.shaderHasMarker, `${idA.shaderVersion} → ${idB.shaderVersion}`);
    check('open tab after Reload: no update banner (it is current)', (await open.page.getByTestId('update-banner').count()) === 0);
    await startPlayback(open.page);
    check('open tab after Reload: plays', (await isPlaying(open.page)) && (await advancing(open.page)));
    await visibleButton(open.page, '📁 Library').click({ timeout: 10000 }).catch(async () => open.page.getByRole('button', { name: /library/i }).last().click());
    await open.page.waitForTimeout(1500);
    check('open tab after Reload: the lazy panel that failed now loads', (await alertFor(open.page, 'lazy:library').count()) === 0);
    await open.context.close();

    // ── 2. a returning browser ────────────────────────────────────────────────────────────────
    console.log('\n[returning browser]');
    server.setRoot(A);
    const returning = await openPage(browser, engine);
    const first = await returning.context.newPage();
    watchErrors(first);
    await bootApp(first, url);
    await startPlayback(first);
    await waitForServiceWorker(first, (s) => s.controlled && s.caches.includes(`mod-player-${workerBuildId(A)}`), 'A worker');
    const idA2 = await identity(first);
    check('returning: first visit is A', idA2.meta?.startsWith(versionA.sha) && !idA2.shaderHasMarker);
    await first.close();

    server.setRoot(B); // ← the deploy
    server.clearLog();
    const second = await returning.context.newPage();
    watchErrors(second);
    const secondTrace = trace(second, 'returning');
    if (process.env.REDEPLOY_CPU_THROTTLE) {
      // Slow-runner timing on a fast machine (#564: CI's returning-browser visit saw aborted boot probes).
      const cdp = await returning.context.newCDPSession(second);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: Number(process.env.REDEPLOY_CPU_THROTTLE) });
    }
    await bootApp(second, url);
    const idB2 = await identity(second);
    check('returning: a plain navigation lands on commit B', idB2.meta === versionB.sha && idB2.liveSha === versionB.sha, idB2.meta?.slice(0, 12));
    check('returning: B\'s entry chunk and B\'s shaders', idB2.entry !== idA2.entry && idB2.shaderVersion !== idA2.shaderVersion && idB2.shaderHasMarker, `${idA2.shaderVersion} → ${idB2.shaderVersion}`);
    // A HEAD pre-flight the page sends at boot (the worklet file, the parser worker) can be aborted while the new
    // service worker takes over, on a slow runner (#564: CI saw both, never reproduced on a fast machine at up to 20x
    // CPU throttle). That says nothing about a missing file, and the app retries it (audio/engine/workletUrls.ts,
    // tests/unit/workletProbe.test.ts) — so it is tolerated here, but named, never hidden. Any other failure, any
    // non-HEAD abort and any 404 still fails.
    const isAbortedProbe = (e) => e.status === 0 && e.method === 'HEAD' && /ERR_ABORTED/.test(e.failure ?? '');
    const describe = (e, at) => {
      const later = secondTrace.slice(at + 1).some((o) => o.url === e.url && o.status >= 200 && o.status < 400);
      return `${e.status} ${e.method ? `${e.method} ` : ''}${e.url.split('/').slice(-2).join('/')}${e.failure ? ` (${e.failure})` : ''}${later ? ' — served later' : ' — never served'}`;
    };
    const failures = secondTrace.flatMap((e, at) => ((e.status === 404 || e.status === 0) && !isAbortedProbe(e) ? [describe(e, at)] : []));
    const tolerated = secondTrace.flatMap((e, at) => (isAbortedProbe(e) ? [describe(e, at)] : []));
    check('returning: no 404s and no failed requests', failures.length === 0, [...failures, ...(tolerated.length ? [`tolerated aborted pre-flight HEAD probes: ${tolerated.join('; ')}`] : [])].join(', '));
    const aNames = [...next.renamed.keys()];
    const stale = secondTrace.filter((e) => aNames.some((n) => e.url.endsWith(`/${n}`)));
    check('returning: nothing asked for A\'s hashed files', stale.length === 0, stale.map((e) => e.url.split('/').pop()).join(', '));
    const indexReq = server.log.filter((l) => l.path.split('?')[0] === '/' || l.path.startsWith('/index.html'));
    check('returning: index.html was revalidated against the server, never served stale', indexReq.length >= 1 && indexReq.every((l) => l.cacheControl === 'no-cache'), indexReq.map((l) => `${l.status}${l.conditional ? '(conditional)' : ''}`).join(','));
    // The takeover is waited for BEFORE audio starts: in headless Chromium on a busy VM, starting playback
    // right after load held the browser's service-worker jobs (register(), update()) back for 30 s+ — probes
    // in #564 saw ~3 s without playback, 30 s+ with it, and the same with a worker that has no fetch handler.
    // The page is on the new build either way (navigations are network-first); only the cache generation's
    // replacement waits. Everything the user can hear or see is asserted after it.
    const sw2 = await waitForServiceWorker(second, (s) => s.caches.length === 1 && s.caches[0] === `mod-player-${workerBuildId(B)}`, 'B worker', 25000);
    const swReg = await second.evaluate(async () => {
      const r = await navigator.serviceWorker.getRegistration();
      return { installing: r?.installing?.state ?? null, waiting: r?.waiting?.state ?? null, active: r?.active?.state ?? null };
    });
    const swFetches = server.log.filter((l) => l.path.startsWith('/sw.js')).map((l) => `${l.status}${l.conditional ? '(conditional)' : ''}`);
    check('returning: the new service worker took over and deleted the old generation\'s cache', sw2.ok, `${JSON.stringify(sw2.state)} registration=${JSON.stringify(swReg)} sw.js fetches after deploy=[${swFetches}]`);
    await startPlayback(second);
    check('returning: B plays', (await isPlaying(second)) && (await advancing(second)));
    const wasmAfterDeploy = server.log.filter((l) => /libopenmpt-(worklet|playback)\.wasm/.test(l.path) && l.status === 200);
    check('returning: unchanged ?v= files (the wasm) were not downloaded again', wasmAfterDeploy.length === 0, `${wasmAfterDeploy.length} downloads of the wasm after the deploy`);

    await second.screenshot({ path: join(OUTPUT_DIR, 'returning-browser-b.png') });

    // ── 3. offline reload ─────────────────────────────────────────────────────────────────────
    console.log('\n[offline reload]');
    await returning.context.setOffline(true);
    await sleep(500); // a build check that was already in flight when the network went away still reaches the server
    server.clearLog();
    await second.reload({ waitUntil: 'load', timeout: TIMEOUT });
    const booted = await waitForFunction(second, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: TIMEOUT }).then(() => true, () => false);
    check('offline: a reload still boots the app and loads a module', booted);
    check('offline: the transport is on screen', (await second.locator('[data-transport-state]:visible').count()) === 1);
    // The worker script's own update check is made by the browser process, outside the page's emulated offline
    // mode (a real offline browser fails it, and the app swallows that); everything else must be served locally.
    const reached = server.log.filter((l) => l.path.split('?')[0] !== '/sw.js');
    check('offline: nothing but the worker\'s own update check reached the server', reached.length === 0, `${reached.length} requests: ${reached.map((l) => `${l.status} ${l.path}`).join(', ')}`);
    await second.screenshot({ path: join(OUTPUT_DIR, 'offline-reload.png') });
    await returning.context.setOffline(false);
    await returning.context.close();

    check('no uncaught page errors during the run', pageErrors.length === 0, pageErrors.slice(0, 5).join(' | '));
  } finally {
    await close();
    await server.close();
    const failed = results.filter((r) => !r.ok);
    const report = {
      browser: info,
      at: new Date().toISOString(),
      a: { sha: versionA.sha, id: workerBuildId(A) },
      b: { sha: versionB.sha, id: workerBuildId(B), marker: SHADER_MARKER },
      total: results.length,
      failed: failed.length,
      results,
      pageErrors,
    };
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
