#!/usr/bin/env node
/**
 * Redeploy check against a LIVE host (#564): an already-open tab and a returning browser must both end on the
 * new commit and the new shaders after a deploy, with a plain reload — no hard refresh.
 *
 *   node scripts/redeploy-live-check.mjs https://test.1ink.us/xm-player/        # run, then deploy from another shell
 *   WAIT_MINUTES=20 OUTPUT_DIR=artifacts/redeploy-live node scripts/redeploy-live-check.mjs <url>
 *
 * Flow: it opens the app twice (a tab it leaves open and playing, and a browser it visits and closes the tab of),
 * prints READY with the commit it saw, then polls version.json until the commit changes — that is when you run
 * `npm run deploy`. Afterwards the open tab must show the update banner, Reload must land on the new commit, and
 * the returning browser's next plain navigation must land on it as well, with no failed request, index.html
 * revalidated, and nothing asked for from the old build's hashed files. (scripts/redeploy-smoke.mjs runs the same
 * scenario against a local server that swaps roots; this one is the real host, its Apache and its headers.)
 *
 * The comparison is by what the page says it is: the `xasm-build` meta, the entry chunk name and the content
 * version of a shader. When a deploy changes no shader the shader line reports "unchanged", not "new".
 * Exit 1 on any failed check; 2 when the commit never changed within WAIT_MINUTES.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AUDIO_CHROME_ARGS, buildAudioSmokeUrl } from './lib/audio-smoke-config.mjs';
import { countersAdvanced, readPlaybackCountersInBrowser } from './lib/audio-smoke-counters.mjs';
import { evaluate, launchBrowser, openPage, waitForFunction } from './lib/browser-launch.mjs';

const target = process.argv[2] ?? process.env.BASE_URL;
if (!target) {
  console.error('usage: node scripts/redeploy-live-check.mjs <https://host/base/>');
  process.exit(2);
}
const base = target.endsWith('/') ? target : `${target}/`;
const WAIT_MS = Number(process.env.WAIT_MINUTES ?? 20) * 60_000;
const TIMEOUT = Number(process.env.TIMEOUT ?? 90000);
const OUTPUT_DIR = resolve(process.env.OUTPUT_DIR ?? join('artifacts', 'redeploy-live'));
const SHADER = process.env.SHADER ?? 'shaders/patternv0.30b.wgsl';
mkdirSync(OUTPUT_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const pageErrors = [];
const watchErrors = (page) => {
  page.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push(`console.error: ${m.text().slice(0, 200)}`);
  });
};
function trace(page) {
  const entries = [];
  page.on('response', (res) => entries.push({ url: res.url(), status: res.status(), headers: res.headers() }));
  page.on('requestfailed', (req) => entries.push({ url: req.url(), status: 0, failure: req.failure()?.errorText }));
  return entries;
}

const liveSha = async () => {
  const res = await fetch(new URL(`version.json?t=${Date.now()}`, base), { headers: { 'Cache-Control': 'no-cache' } });
  return (await res.json()).sha;
};

async function bootApp(page, url) {
  // The host resets connections after a burst of requests: retry a navigation it dropped.
  for (let attempt = 1; ; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'load', timeout: TIMEOUT });
      break;
    } catch (err) {
      if (attempt >= 4 || !/ERR_CONNECTION|ERR_NETWORK|ERR_TIMED_OUT/.test(String(err))) throw err;
      await sleep(5000 * attempt);
    }
  }
  await waitForFunction(page, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: TIMEOUT });
}
async function isPlaying(page) {
  return evaluate(page, () => window.__TEST_HOOKS__?.getIsPlaying?.() === true);
}
async function advancing(page, ms = 1500) {
  const before = await evaluate(page, readPlaybackCountersInBrowser);
  await sleep(ms);
  const after = await evaluate(page, readPlaybackCountersInBrowser);
  return countersAdvanced(before, after).advanced;
}
const identity = (page) =>
  evaluate(
    page,
    async (shaderPath) => {
      const meta = document.querySelector('meta[name="xasm-build"]')?.getAttribute('content') ?? null;
      const entry = [...document.scripts].map((s) => s.src).find((s) => /\/assets\/index-[^/]+\.js$/.test(s)) ?? null;
      const table = JSON.parse(document.getElementById('xasm-asset-versions')?.textContent ?? '{}');
      return { meta, entry, shaderVersion: table[shaderPath] ?? null, isolated: crossOriginIsolated, controlled: Boolean(navigator.serviceWorker?.controller) };
    },
    SHADER,
  );
const swCaches = (page) => evaluate(page, async () => (await caches.keys()).filter((k) => k.startsWith('mod-player-')));

async function main() {
  const shaSeen = await liveSha();
  const url = buildAudioSmokeUrl(new URL(base).origin + new URL(base).pathname, { renderer: 'html' });
  console.log(`redeploy-live-check: ${base} is at ${shaSeen}`);
  const { browser, engine, close, info } = await launchBrowser({ args: AUDIO_CHROME_ARGS, headless: !process.env.HEADED });
  if (engine !== 'playwright') throw new Error('needs Playwright (service-worker control)');
  console.log(`  browser: ${info.product} ${info.version}`);

  try {
    // ── before the deploy: a tab that stays open, and a browser that visits once ──
    const tab = await openPage(browser, engine, { width: 1440, height: 900 });
    const tabPage = await tab.context.newPage();
    watchErrors(tabPage);
    await bootApp(tabPage, url);
    await tabPage.getByRole('button', { name: 'Play', exact: true }).first().click({ timeout: 15000 });
    await waitForFunction(tabPage, () => window.__TEST_HOOKS__?.getIsPlaying?.() === true, { timeout: TIMEOUT });
    const tabBefore = await identity(tabPage);
    check('before: the open tab is on the live commit and playing', tabBefore.meta === shaSeen && (await isPlaying(tabPage)) && (await advancing(tabPage)), tabBefore.meta?.slice(0, 12));
    check('before: crossOriginIsolated', tabBefore.isolated === true);

    const ret = await openPage(browser, engine, { width: 1440, height: 900 });
    const retFirst = await ret.context.newPage();
    watchErrors(retFirst);
    await bootApp(retFirst, url);
    const retBefore = await identity(retFirst);
    const end = Date.now() + 30000;
    while (Date.now() < end && !((await swCaches(retFirst)).length >= 1 && (await identity(retFirst)).controlled)) await sleep(500);
    const cachesBefore = await swCaches(retFirst);
    check('before: the returning browser has the app and a service-worker cache generation', retBefore.meta === shaSeen && cachesBefore.length >= 1, `${retBefore.meta?.slice(0, 12)} ${cachesBefore.join(',')}`);
    await retFirst.close(); // the visitor leaves; the browser (its HTTP cache, worker and caches) stays

    console.log(`\nREADY — the open tab and the returning browser are on ${shaSeen}.\nDeploy now (npm run deploy); waiting up to ${WAIT_MS / 60000} min for version.json to change…`);
    let sha = shaSeen;
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline && sha === shaSeen) {
      await sleep(5000);
      sha = await liveSha().catch(() => shaSeen);
    }
    if (sha === shaSeen) {
      console.log('The commit never changed; nothing to compare.');
      writeFileSync(join(OUTPUT_DIR, 'report.json'), JSON.stringify({ at: new Date().toISOString(), base, before: shaSeen, results, outcome: 'no-deploy' }, null, 2));
      process.exitCode = 2;
      return;
    }
    console.log(`\nversion.json now says ${sha} — the deploy landed (${shaSeen.slice(0, 12)} → ${sha.slice(0, 12)})`);
    await sleep(3000); // let the extract finish across all files

    // ── an already-open tab ──
    console.log('\n[already-open tab]');
    const banner = tabPage.getByTestId('update-banner');
    let shown = false;
    for (let i = 0; i < 14 && !shown; i++) {
      // Visibility / focus events are what a returning user's tab produces; the check keeps a 30 s minimum gap.
      await evaluate(tabPage, () => {
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
      });
      shown = await banner.waitFor({ timeout: 15000 }).then(() => true, () => false);
    }
    check('open tab: it notices the new build and shows the update banner', shown);
    if (shown) check('open tab: it warns that reloading stops the music', /new version is available/i.test(await banner.innerText()) && /stop the music/i.test(await banner.innerText()), (await banner.innerText()).replace(/\s+/g, ' '));
    check('open tab: nothing reloaded by itself — the music is still playing', (await isPlaying(tabPage)) && (await advancing(tabPage)));
    await tabPage.screenshot({ path: join(OUTPUT_DIR, 'open-tab-update-banner.png') });
    if (shown) await Promise.all([tabPage.waitForEvent('load', { timeout: TIMEOUT }), banner.getByRole('button', { name: 'Reload' }).click()]);
    else await tabPage.reload({ waitUntil: 'load' });
    await waitForFunction(tabPage, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: TIMEOUT });
    const tabAfter = await identity(tabPage);
    check('open tab after a plain Reload: the new commit', tabAfter.meta === sha, tabAfter.meta?.slice(0, 12));
    check('open tab after Reload: it runs an entry chunk', Boolean(tabAfter.entry), tabAfter.entry === tabBefore.entry ? `${tabAfter.entry?.split('/').pop()} (unchanged between these two builds)` : `${tabBefore.entry?.split('/').pop()} → ${tabAfter.entry?.split('/').pop()}`);
    check(
      'open tab after Reload: the shaders',
      tabAfter.shaderVersion != null,
      tabAfter.shaderVersion === tabBefore.shaderVersion ? `${SHADER} unchanged between these two builds (${tabAfter.shaderVersion})` : `${SHADER}: ${tabBefore.shaderVersion} → ${tabAfter.shaderVersion}`,
    );
    check('open tab after Reload: no update banner', (await tabPage.getByTestId('update-banner').count()) === 0);
    await tabPage.getByRole('button', { name: 'Play', exact: true }).first().click({ timeout: 15000 });
    await waitForFunction(tabPage, () => window.__TEST_HOOKS__?.getIsPlaying?.() === true, { timeout: TIMEOUT });
    check('open tab after Reload: plays', (await isPlaying(tabPage)) && (await advancing(tabPage)));
    await tabPage.screenshot({ path: join(OUTPUT_DIR, 'open-tab-after-reload.png') });

    // ── a returning browser ──
    console.log('\n[returning browser]');
    const retSecond = await ret.context.newPage();
    watchErrors(retSecond);
    const retTrace = trace(retSecond);
    await bootApp(retSecond, url); // a plain navigation: the way a returning visitor arrives
    const retAfter = await identity(retSecond);
    check('returning: a plain navigation lands on the new commit', retAfter.meta === sha, retAfter.meta?.slice(0, 12));
    check('returning: the entry chunk and shader version it runs', retAfter.shaderVersion != null && retAfter.entry != null, `${retAfter.entry?.split('/').pop()} · ${retAfter.shaderVersion === retBefore.shaderVersion ? 'shader unchanged' : `${retBefore.shaderVersion} → ${retAfter.shaderVersion}`}`);
    const failed = retTrace.filter((e) => e.status === 404 || e.status === 0 || e.status >= 500);
    check('returning: no failed requests', failed.length === 0, failed.map((e) => `${e.status} ${e.url.split('/').slice(-2).join('/')}${e.failure ? ` (${e.failure})` : ''}`).join(', '));
    const oldEntry = retBefore.entry?.split('/').pop();
    const stale = oldEntry && oldEntry !== retAfter.entry?.split('/').pop() ? retTrace.filter((e) => e.url.endsWith(`/${oldEntry}`)) : [];
    check('returning: nothing asked for the old build\'s entry chunk', stale.length === 0, stale.map((e) => e.url.split('/').pop()).join(', '));
    const indexRes = retTrace.find((e) => new URL(e.url).pathname === new URL(base).pathname || new URL(e.url).pathname.endsWith('/index.html'));
    check('returning: index.html came from the server, revalidated, not stale', Boolean(indexRes) && /no-cache/i.test(indexRes?.headers?.['cache-control'] ?? ''), `${indexRes?.status} ${indexRes?.headers?.['cache-control']}`);
    // The service worker's takeover and its clean-up of the old cache generation take their own time (service-worker
    // jobs run late in a busy headless browser): poll for them instead of guessing a delay.
    let cachesAfter = await swCaches(retSecond);
    for (const end = Date.now() + 40000; Date.now() < end && !(cachesAfter.length === 1 && !cachesBefore.includes(cachesAfter[0] ?? '')); ) {
      await sleep(1000);
      cachesAfter = await swCaches(retSecond);
    }
    check('returning: the new worker took over — one cache generation, not the old one', cachesAfter.length === 1 && !cachesAfter.some((c) => cachesBefore.includes(c)), `${cachesBefore.join(',')} → ${cachesAfter.join(',')}`);
    await retSecond.getByRole('button', { name: 'Play', exact: true }).first().click({ timeout: 15000 });
    await waitForFunction(retSecond, () => window.__TEST_HOOKS__?.getIsPlaying?.() === true, { timeout: TIMEOUT });
    check('returning: plays', (await isPlaying(retSecond)) && (await advancing(retSecond)));
    check('no uncaught page errors or console errors during the run', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));

    writeFileSync(join(OUTPUT_DIR, 'report.json'), JSON.stringify({ at: new Date().toISOString(), base, before: shaSeen, after: sha, browser: info, results, pageErrors }, null, 2));
  } finally {
    await close();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) console.log(`FAILED: ${failed.map((r) => r.name).join('; ')}`);
  process.exitCode = failed.length ? 1 : (process.exitCode ?? 0);
}

await main();
