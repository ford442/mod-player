#!/usr/bin/env node
/**
 * Check a LIVE host's response headers against the cache policy (#564), and print them the way
 * `curl -sI` would, so the output can be pasted into a release report.
 *
 *   node scripts/check-cache-headers.mjs https://test.1ink.us/xm-player/
 *   npm run check:cache-headers -- https://test.1ink.us/xm-player/
 *
 * The policy (public/.htaccess, public/_headers):
 *   - a URL that names its content (`assets/<name>-<hash>.<ext>`, or `?v=<hex>`)  → `public, max-age=31536000, immutable`
 *   - everything else (index.html, sw.js, version.json, manifest, icons, unversioned files) → `no-cache` + a validator
 *   - text (html, css, js, json, wgsl, wasm) is compressed when the client accepts it
 *   - COOP/COEP are each sent once (a duplicated COOP turns crossOriginIsolated off, #561)
 *   - errors are never `immutable`, and a missing file is never a 200 (a host that redirects to its own error page is fine)
 *
 * Which URLs it probes is read from the host itself: index.html names the entry chunk, the stylesheet and
 * the `?v=` table (<script id="xasm-asset-versions">). Exit 1 when any check fails.
 */
import { pathToFileURL } from 'node:url';

const IMMUTABLE_RE = /(^|[\s,])immutable([\s,]|$)/i;
const maxAge = (cc) => Number(/max-age=(\d+)/i.exec(cc ?? '')?.[1] ?? Number.NaN);
const hasMaxAgeYear = (cc) => maxAge(cc) >= 31536000;
const COMPRESSIBLE = /^(text\/|application\/(json|(x-)?javascript|ecmascript|wasm|manifest\+json)|image\/svg)/i;

/** @typedef {{ name: string, url: string, expect: 'immutable' | 'revalidate' | 'missing', compressed?: boolean, minBytes?: number }} Probe */

/** The response the way `curl -s -D - -o /dev/null` prints it: status line, then headers. */
export function formatResponse(url, res) {
  const lines = [`$ curl -s -D - -o /dev/null -H 'Accept-Encoding: gzip, br' ${url}`, `HTTP ${res.status} ${res.statusText ?? ''}`.trimEnd()];
  for (const [name, value] of res.headers) lines.push(`${name}: ${value}`);
  return lines.join('\n');
}

async function fetchHead(url, init = {}) {
  const res = await fetch(url, {
    method: 'GET', // not HEAD: compression is only visible on a response with a body, and some hosts answer HEAD differently
    headers: { 'Accept-Encoding': 'gzip, br', ...(init.headers ?? {}) },
    redirect: 'manual',
    signal: AbortSignal.timeout(20000),
  });
  const body = Buffer.from(await res.arrayBuffer());
  return { status: res.status, statusText: res.statusText, headers: res.headers, bytes: body.length, text: () => body.toString('utf8') };
}

/**
 * Evaluate one response against what the policy says about its URL.
 * @returns {string[]} the failures (empty when the response is right)
 */
export function evaluateResponse(probe, res) {
  const failures = [];
  const cc = res.headers.get('cache-control');
  if (probe.expect === 'missing') {
    // A host's own ErrorDocument may be an absolute URL, which Apache answers with a 302 to that page (test.1ink.us
    // does): not our policy to change, and harmless — what matters is that a missing file is never a 200 (a soft
    // 404 would be cached as the asset) and never immutable.
    const redirect = res.status >= 300 && res.status < 400;
    if (res.status !== 404 && !redirect) failures.push(`expected 404 (or the host's redirect to its error page), got ${res.status}`);
    if (cc && IMMUTABLE_RE.test(cc)) failures.push(`an error response is marked immutable: ${cc}`);
    return failures;
  }
  if (res.status !== 200) return [`expected 200, got ${res.status}`];
  if (probe.expect === 'immutable') {
    if (!cc || !IMMUTABLE_RE.test(cc) || !hasMaxAgeYear(cc)) failures.push(`Cache-Control should be "public, max-age=31536000, immutable", got ${JSON.stringify(cc)}`);
  } else {
    if (!cc || !/no-cache/i.test(cc)) failures.push(`Cache-Control should be "no-cache", got ${JSON.stringify(cc)}`);
    if (cc && IMMUTABLE_RE.test(cc)) failures.push(`a revalidated file is marked immutable: ${cc}`);
    if (cc && /max-age=([1-9]\d*)/i.test(cc) && !/no-cache/i.test(cc)) failures.push(`a revalidated file has a max-age: ${cc}`);
    if (!res.headers.get('etag') && !res.headers.get('last-modified')) failures.push('no ETag or Last-Modified: the browser cannot revalidate, so every load is a full download');
  }
  if (res.headers.get('expires') && probe.expect === 'revalidate' && new Date(res.headers.get('expires')).getTime() > Date.now() + 60000) {
    failures.push(`Expires is in the future (${res.headers.get('expires')}) on a revalidated file`);
  }
  const type = res.headers.get('content-type') ?? '';
  if (probe.compressed && COMPRESSIBLE.test(type) && (probe.minBytes === undefined || res.bytes >= probe.minBytes)) {
    // fetch() transparently decodes, so the response still names what the server applied.
    if (!res.headers.get('content-encoding')) failures.push(`not compressed (${type}, ${res.bytes} bytes decoded, no Content-Encoding)`);
  }
  return failures;
}

/** COOP/COEP must each be present once with the right value. Duplicates arrive joined with ", ". */
export function evaluateIsolation(res) {
  const failures = [];
  const expected = { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' };
  for (const [name, value] of Object.entries(expected)) {
    const got = res.headers.get(name);
    if (got !== value) failures.push(`${name}: expected ${JSON.stringify(value)}, got ${JSON.stringify(got)}${got?.includes(',') ? ' (sent more than once)' : ''}`);
  }
  return failures;
}

/**
 * Work out what to probe from the host's own index.html.
 * @returns {{ probes: Probe[], problems: string[] }}
 */
export function probesFromIndex(base, indexHtml) {
  /** @type {Probe[]} */
  const probes = [];
  const abs = (path) => new URL(path, base).href;
  const table = (() => {
    const m = /<script type="application\/json" id="xasm-asset-versions">([^<]*)<\/script>/.exec(indexHtml);
    try {
      return m ? JSON.parse(m[1]) : {};
    } catch {
      return {};
    }
  })();

  probes.push({ name: 'index.html (directory request)', url: abs('./'), expect: 'revalidate', compressed: true });
  probes.push({ name: 'index.html', url: abs('index.html'), expect: 'revalidate', compressed: true });
  probes.push({ name: 'version.json', url: abs('version.json'), expect: 'revalidate' });
  probes.push({ name: 'sw.js', url: abs('sw.js'), expect: 'revalidate', compressed: true });
  probes.push({ name: 'manifest.json', url: abs('manifest.json'), expect: 'revalidate' });
  for (const icon of ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png']) probes.push({ name: icon, url: abs(icon), expect: 'revalidate' });

  const entry = /<script[^>]+src="([^"]*\/assets\/index-[^"]+\.js)"/.exec(indexHtml)?.[1];
  if (entry) probes.push({ name: 'entry chunk (hashed)', url: abs(entry), expect: 'immutable', compressed: true });
  const css = /<link[^>]+href="([^"]*\/assets\/[^"]+\.css)"/.exec(indexHtml)?.[1];
  if (css) probes.push({ name: 'stylesheet (hashed)', url: abs(css), expect: 'immutable', compressed: true });

  const pick = (re) => Object.entries(table).find(([path]) => re.test(path));
  const picks = [
    ['WGSL shader (?v=)', pick(/\.wgsl$/), { compressed: true }],
    ['texture (?v=)', pick(/\.(png|jpg)$/), {}],
  ];
  for (const [name, hit, extra] of picks) {
    if (hit) probes.push({ name, url: abs(`${hit[0]}?v=${hit[1]}`), expect: 'immutable', ...extra });
  }
  // libopenmpt: the glue's <script> carries `?v=`, and the glue asks for its sibling .wasm with the same one.
  const glue = /<script[^>]+src="([^"]*libopenmpt-worklet\.js)\?v=([0-9a-f]+)"/.exec(indexHtml);
  if (glue) {
    probes.push({ name: 'libopenmpt glue (?v=)', url: abs(`${glue[1]}?v=${glue[2]}`), expect: 'immutable', compressed: true });
    probes.push({ name: 'libopenmpt wasm (?v=)', url: abs(`${glue[1].replace(/\.js$/, '.wasm')}?v=${glue[2]}`), expect: 'immutable', compressed: true, minBytes: 1024 });
  }
  const problems = [];
  if (!glue) problems.push('index.html has no <script src=".../libopenmpt-worklet.js?v=…">: the engine would be requested without a content version');
  if (!Object.keys(table).length) problems.push('index.html has no <script id="xasm-asset-versions"> table: the runtime files would be requested without ?v=');
  if (!entry) problems.push('index.html names no /assets/index-*.js entry chunk');

  // The same file without its version is NOT immutable: it is addressed by name, so it must revalidate.
  const shader = pick(/\.wgsl$/);
  if (shader) probes.push({ name: 'WGSL shader without ?v= (revalidates)', url: abs(shader[0]), expect: 'revalidate', compressed: true });
  probes.push({ name: 'a missing file (404 is never immutable)', url: abs(`assets/does-not-exist-${Date.now().toString(36)}.js`), expect: 'missing' });
  return { probes, problems };
}

/**
 * @param {string} baseUrl  e.g. https://test.1ink.us/xm-player/
 * @param {{ log?: (line: string) => void }} [options]
 * @returns {Promise<{ results: Array<{ probe: Probe, failures: string[] }>, failed: number }>}
 */
export async function checkCacheHeaders(baseUrl, { log = () => {} } = {}) {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const index = await fetchHead(new URL('index.html', base).href);
  if (index.status !== 200) throw new Error(`${base}index.html answered ${index.status}`);
  const { probes, problems } = probesFromIndex(base, index.text());
  const results = problems.map((problem) => ({ probe: { name: 'index.html contents', url: base, expect: 'revalidate' }, failures: [problem] }));
  for (const probe of probes) {
    let res;
    try {
      res = probe.url === new URL('index.html', base).href ? index : await fetchHead(probe.url);
    } catch (err) {
      results.push({ probe, failures: [`request failed: ${err instanceof Error ? err.message : String(err)}`] });
      continue;
    }
    log(formatResponse(probe.url, res));
    const failures = evaluateResponse(probe, res);
    if (probe.expect !== 'missing') failures.push(...evaluateIsolation(res));
    results.push({ probe, failures });
    log(failures.length ? failures.map((f) => `  ✗ ${f}`).join('\n') : '  ✓ policy holds', '');
  }
  return { results, failed: results.filter((r) => r.failures.length).length };
}

async function main() {
  const target = process.argv[2] ?? process.env.BASE_URL;
  if (!target) {
    console.error('usage: node scripts/check-cache-headers.mjs <https://host/base/>');
    process.exit(2);
  }
  let outcome;
  try {
    outcome = await checkCacheHeaders(target, { log: (...lines) => console.log(lines.join('\n')) });
  } catch (err) {
    console.error(`cannot check ${target}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  console.log('─'.repeat(72));
  for (const { probe, failures } of outcome.results) console.log(`${failures.length ? 'FAIL' : 'PASS'}  ${probe.name}${failures.length ? ` — ${failures.join('; ')}` : ''}`);
  console.log(`\n${outcome.results.length - outcome.failed}/${outcome.results.length} probes match the cache policy on ${target}`);
  process.exit(outcome.failed ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
