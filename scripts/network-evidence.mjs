#!/usr/bin/env node
/**
 * Network evidence for a deployed app (#564): every request of a cold first visit and of a plain reload, with
 * status, Cache-Control, Content-Encoding, transferred and decoded bytes, and where the response came from
 * (network / HTTP cache / service worker) — the table the DevTools Network panel shows, as JSON and as a PNG.
 *
 *   node scripts/network-evidence.mjs https://test.1ink.us/xm-player/
 *   OUTPUT_DIR=artifacts/network node scripts/network-evidence.mjs <url>
 *
 * Writes network-first-visit.{json,png}, network-reload.{json,png} and a summary on stdout. Never fails the build:
 * it is a record, not a gate (scripts/check-cache-headers.mjs is the gate).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AUDIO_CHROME_ARGS, buildAudioSmokeUrl } from './lib/audio-smoke-config.mjs';
import { launchBrowser, openPage, waitForFunction } from './lib/browser-launch.mjs';

const target = process.argv[2] ?? process.env.BASE_URL;
if (!target) {
  console.error('usage: node scripts/network-evidence.mjs <https://host/base/>');
  process.exit(2);
}
const base = target.endsWith('/') ? target : `${target}/`;
const OUTPUT_DIR = resolve(process.env.OUTPUT_DIR ?? join('artifacts', 'network'));
mkdirSync(OUTPUT_DIR, { recursive: true });
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const kb = (n) => (n == null ? '' : n >= 1048576 ? `${(n / 1048576).toFixed(2)} MB` : `${(n / 1024).toFixed(1)} kB`);

/** Capture every request of one page load through CDP (the same data the Network panel is built from). */
async function capture(context, page, run) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  const reqs = new Map();
  cdp.on('Network.requestWillBeSent', (e) => reqs.set(e.requestId, { url: e.request.url, type: e.type, start: e.timestamp }));
  cdp.on('Network.responseReceived', (e) => {
    const r = reqs.get(e.requestId);
    if (!r) return;
    Object.assign(r, {
      status: e.response.status,
      mime: e.response.mimeType,
      cacheControl: e.response.headers['cache-control'] ?? e.response.headers['Cache-Control'] ?? '',
      encoding: e.response.headers['content-encoding'] ?? e.response.headers['Content-Encoding'] ?? '',
      fromDisk: e.response.fromDiskCache,
      fromSW: e.response.fromServiceWorker,
    });
  });
  cdp.on('Network.loadingFinished', (e) => {
    const r = reqs.get(e.requestId);
    if (r) Object.assign(r, { transferred: e.encodedDataLength, end: e.timestamp });
  });
  cdp.on('Network.loadingFailed', (e) => {
    const r = reqs.get(e.requestId);
    if (r) Object.assign(r, { failed: e.errorText });
  });
  await run();
  await new Promise((r) => setTimeout(r, 2500));
  const rows = [...reqs.values()].filter((r) => r.status != null || r.failed);
  await cdp.detach();
  return rows;
}

function tableHtml(title, rows) {
  const total = rows.reduce((n, r) => n + (r.fromDisk || r.fromSW ? 0 : (r.transferred ?? 0)), 0);
  const body = rows
    .map((r) => {
      const path = r.url.replace(base, '/').replace(/^https?:\/\/[^/]+/, '');
      const where = r.failed ? `FAILED ${r.failed}` : r.fromSW ? 'service worker' : r.fromDisk ? 'HTTP cache' : r.status === 304 ? '304 revalidated' : 'network';
      const imm = /immutable/.test(r.cacheControl);
      return `<tr class="${r.failed || r.status >= 400 ? 'bad' : ''}"><td>${esc(r.status ?? '—')}</td><td class="p">${esc(path.length > 74 ? `${path.slice(0, 36)}…${path.slice(-36)}` : path)}</td><td>${esc(where)}</td><td class="${imm ? 'imm' : ''}">${esc(r.cacheControl)}</td><td>${esc(r.encoding)}</td><td class="n">${esc(kb(r.transferred))}</td></tr>`;
    })
    .join('');
  return `<!doctype html><meta charset="utf-8"><style>body{font:12px/1.35 ui-monospace,Menlo,monospace;background:#0f1218;color:#d7dce5;margin:16px}h1{font-size:14px;margin:0 0 4px}p{margin:0 0 10px;color:#8b94a7}table{border-collapse:collapse;width:100%}td,th{padding:3px 8px;border-bottom:1px solid #222936;text-align:left;white-space:nowrap}th{color:#8b94a7}.n{text-align:right}.p{color:#e9edf5}.imm{color:#7fd6a0}.bad{background:#3a1a1f}</style><h1>${esc(title)}</h1><p>${esc(base)} · ${rows.length} requests · ${kb(total)} transferred from the network</p><table><tr><th>Status</th><th>Name</th><th>Served from</th><th>Cache-Control</th><th>Encoding</th><th>Transferred</th></tr>${body}</table>`;
}

const { browser, engine, close, info } = await launchBrowser({ args: AUDIO_CHROME_ARGS, headless: true });
if (engine !== 'playwright') throw new Error('needs Playwright (CDP)');
console.log(`network evidence: ${base} · ${info.product} ${info.version}`);
const { context } = await openPage(browser, engine, { width: 1500, height: 900 });
const page = await context.newPage();
const url = buildAudioSmokeUrl(new URL(base).origin + new URL(base).pathname, { renderer: 'html' });
const ready = () => waitForFunction(page, () => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, { timeout: 90000 });
const first = await capture(context, page, async () => {
  await page.goto(url, { waitUntil: 'load', timeout: 90000 });
  await ready();
});
await new Promise((r) => setTimeout(r, 6000)); // the service worker installs and precaches
const reload = await capture(context, page, async () => {
  await page.reload({ waitUntil: 'load' });
  await ready();
});

const shot = await context.newPage();
for (const [name, title, rows] of [
  ['first-visit', 'Cold first visit', first],
  ['reload', 'Plain reload (no hard refresh)', reload],
]) {
  writeFileSync(join(OUTPUT_DIR, `network-${name}.json`), JSON.stringify(rows, null, 2));
  await shot.setViewportSize({ width: 1500, height: Math.min(2400, 120 + rows.length * 23) });
  await shot.setContent(tableHtml(title, rows));
  await shot.screenshot({ path: join(OUTPUT_DIR, `network-${name}.png`), fullPage: true });
  const bytes = rows.reduce((n, r) => n + (r.fromDisk || r.fromSW ? 0 : (r.transferred ?? 0)), 0);
  const imm = rows.filter((r) => /immutable/.test(r.cacheControl)).length;
  const cached = rows.filter((r) => r.fromDisk || r.fromSW).length;
  const bad = rows.filter((r) => r.failed || r.status >= 400);
  console.log(`  ${title}: ${rows.length} requests, ${kb(bytes)} from the network, ${imm} immutable, ${cached} from cache/service worker, ${bad.length} failed or >= 400${bad.length ? ` (${bad.map((r) => `${r.status ?? r.failed} ${r.url.split('/').pop()}`).join(', ')})` : ''}`);
}
await close();
