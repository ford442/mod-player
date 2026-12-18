#!/usr/bin/env node
/**
 * Upgrade + rollback, as one browser sees them (#565): a profile that last visited the site currently in
 * production gets the new build without clearing storage, and gets the old one back after a rollback.
 *
 *   npm run build:go && OLD=<snapshot>/files npm run smoke:upgrade
 *
 * OLD is a snapshot of the live site (docs/DEPLOY.md "Rollback"), so the service worker, caches and entry
 * chunks are the real ones; NEW (default dist) is the release. The browser is closed between phases and keeps
 * its profile. The server swaps trees as a restore / deploy without pruning would. It reproduces the 09-07
 * host's COEP and max-age (html 600 s, shortened to 2 s here); it says nothing about Apache itself.
 * Not in CI: the snapshot is not in the repository.
 */
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { countersAdvanced, readPlaybackCountersInBrowser } from './lib/audio-smoke-counters.mjs';
import { resolvePlaywrightBrowser } from './lib/browser-launch.mjs';
import { startPolicyServer } from './lib/policy-server.mjs';

if (!process.env.OLD) {
  console.error('usage: OLD=<snapshot>/files [NEW=dist] npm run smoke:upgrade');
  process.exit(2);
}
const OLD = resolve(process.env.OLD);
const NEW = resolve(process.env.NEW || 'dist');
const OUTPUT_DIR = resolve(process.env.OUTPUT_DIR || join('artifacts', 'upgrade-smoke'));
mkdirSync(OUTPUT_DIR, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const work = mkdtempSync(join(tmpdir(), 'upgrade-smoke-'));
const roots = { old: join(work, 'old'), next: join(work, 'next'), back: join(work, 'back') };
cpSync(OLD, join(roots.old, 'xm-player'), { recursive: true });
cpSync(NEW, join(roots.next, 'xm-player'), { recursive: true });
// A restore does not prune: the release's files stay, the snapshot goes over them, and version.json is marked.
cpSync(NEW, join(roots.back, 'xm-player'), { recursive: true });
cpSync(OLD, join(roots.back, 'xm-player'), { recursive: true });
writeFileSync(join(roots.back, 'xm-player', 'version.json'), JSON.stringify({ sha: '0'.repeat(40), profile: 'public' }));

const oldHeaders = (pathname) => ({
  'Cross-Origin-Embedder-Policy': 'credentialless',
  'Cache-Control': /(\/|\.html)$/.test(pathname) ? 'max-age=2' : 'max-age=172800',
});
const server = await startPolicyServer({ root: roots.old });
server.setRoot(roots.old, oldHeaders);
const url = `${server.origin}/xm-player/`;
const { executablePath, channel } = resolvePlaywrightBrowser(chromium);

async function visit(label, fn) {
  console.log(`\n[${label}]`);
  const context = await chromium.launchPersistentContext(join(work, 'profile'), {
    ...(executablePath ? { executablePath } : {}),
    ...(channel ? { channel } : {}),
    args: ['--autoplay-policy=no-user-gesture-required'],
    viewport: { width: 1440, height: 900 },
  });
  const page = context.pages()[0] ?? (await context.newPage());
  const problems = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  context.on('response', (r) => r.url().startsWith(server.origin) && !r.url().endsWith('/favicon.ico') && r.status() >= 400 && problems.push(`HTTP ${r.status()} ${r.url()}`));
  try {
    await page.goto(url, { waitUntil: 'load' });
    await page.getByRole('button', { name: /play$/i }).first().waitFor({ timeout: 60000 });
    await fn(page);
    await page.screenshot({ path: join(OUTPUT_DIR, `${label.replace(/\W+/g, '-')}.png`) });
  } catch (err) {
    check(`${label}: run completed`, false, String(err).split('\n')[0]);
  }
  check(`${label}: no page errors or HTTP >= 400 from the site`, problems.length === 0, problems.slice(0, 4).join(' | '));
  await context.close();
}

const state = (page) =>
  page.evaluate(async () => ({
    meta: document.querySelector('meta[name="xasm-build"]')?.getAttribute('content') ?? null,
    entry: [...document.scripts].map((s) => s.src.split('/').pop()).find((s) => /^index-.*\.js$/.test(s ?? '')) ?? null,
    isolated: crossOriginIsolated,
    controlled: Boolean(navigator.serviceWorker.controller),
    caches: (await caches.keys()).filter((k) => k.startsWith('mod-player-')),
  }));
async function waitForState(page, predicate, ms = 40000) {
  let s = await state(page);
  for (const end = Date.now() + ms; Date.now() < end && !predicate(s); s = await state(page)) await sleep(1000);
  return s;
}
async function plays(page) {
  await page.waitForFunction(() => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, null, { timeout: 60000 });
  await page.getByRole('button', { name: /play$/i }).first().click();
  await page.waitForFunction(() => window.__TEST_HOOKS__?.getIsPlaying?.() === true, null, { timeout: 60000 });
  const before = await page.evaluate(readPlaybackCountersInBrowser);
  await sleep(2000);
  return countersAdvanced(before, await page.evaluate(readPlaybackCountersInBrowser)).advanced;
}

let oldEntry = null;
let newSha = null;
try {
  await visit('1 visit current production', async (page) => {
    const s = await waitForState(page, (x) => x.controlled && x.caches.length > 0);
    oldEntry = s.entry;
    check('old build installed its service worker and cache', s.controlled && s.caches.join() === 'mod-player-v5', s.caches.join());
    check('old build plays', await plays(page));
  });

  server.setRoot(roots.next);
  await sleep(3000);
  await visit('2 return after the release', async (page) => {
    newSha = (await (await fetch(`${url}version.json`)).json()).sha;
    const s = await waitForState(page, (x) => x.caches.length === 1 && x.caches[0] !== 'mod-player-v5');
    check('a plain visit runs the new build', s.meta?.replace(/-dirty$/, '') === newSha && s.entry !== oldEntry, `${s.meta} ${s.entry}`);
    check('crossOriginIsolated under the new headers', s.isolated === true);
    // Known race: the old worker still controls this first load, and a cache write it started there can re-create
    // v5 after the new worker's activate deleted it. It is removed by the next release's activate. Report what is in
    // it; fail only if it holds something the new build would read (caches.match searches every cache) and that
    // could be stale: a shell file, or an unhashed one.
    const left = await page.evaluate(async () =>
      (await caches.has('mod-player-v5'))
        ? (await (await caches.open('mod-player-v5')).keys()).map((r) => r.url.split('/xm-player/').pop())
        : [],
    );
    const risky = left.filter((u) => !/[?&]v=[0-9a-f]+|assets\/.+-[\w-]{8}\.\w+$|^libmpt\/|\.(mod|xm|s3m|it|mptm)$/i.test(u));
    check('nothing stale is left in the old cache', risky.length === 0, s.caches.includes('mod-player-v5') || left.length ? `v5 holds: ${left.join(', ') || '(empty)'}` : 'v5 deleted');
    check('plays', await plays(page));
  });

  server.setRoot(roots.back, oldHeaders);
  await visit('3 return after a rollback', async (page) => {
    const s = await waitForState(page, (x) => x.caches.join() === 'mod-player-v5');
    check('a plain visit runs the old build again', s.meta === null && s.entry === oldEntry, `${s.meta} ${s.entry}`);
    check('the old service worker took back over', s.caches.join() === 'mod-player-v5', s.caches.join());
    check('old build plays again', await plays(page));
  });
} finally {
  await server.close();
  rmSync(work, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
writeFileSync(join(OUTPUT_DIR, 'report.json'), JSON.stringify({ at: new Date().toISOString(), old: OLD, next: newSha, results }, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
