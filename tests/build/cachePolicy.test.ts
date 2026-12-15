import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { checkCacheHeaders, evaluateIsolation, evaluateResponse } from '../../scripts/check-cache-headers.mjs';
import { IMMUTABLE, IMMUTABLE_PATH_PATTERN, IMMUTABLE_QUERY_PATTERN, REVALIDATE, cacheControlFor, startPolicyServer } from '../../scripts/lib/policy-server.mjs';

// #564: one cache policy, written in three places that cannot be allowed to drift — public/.htaccess (the
// policy of record on the Apache deploy), the policy server the redeploy smoke runs the browser against,
// and scripts/check-cache-headers.mjs (what staging is checked with). This test pins them to each other.
const ROOT = join(__dirname, '../..');
const htaccess = readFileSync(join(ROOT, 'public/.htaccess'), 'utf8');
const directives = htaccess
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l !== '' && !l.startsWith('#'));

describe('public/.htaccess cache policy', () => {
  it('turns mod_expires off so Cache-Control is the single source', () => {
    expect(htaccess).toMatch(/<IfModule mod_expires\.c>\s*ExpiresActive Off\s*<\/IfModule>/);
  });

  it('revalidates by default and marks only two URL shapes immutable', () => {
    const cache = directives.filter((l) => /^Header\s+(always\s+)?set\s+Cache-Control/i.test(l));
    expect(cache).toHaveLength(3);
    expect(cache[0]).toBe('Header set Cache-Control "no-cache"');
    for (const line of cache.slice(1)) expect(line).toContain(`"${IMMUTABLE}"`);
  });

  it('uses `Header set` (the onsuccess table), so an error response is never immutable', () => {
    for (const line of directives.filter((l) => /Cache-Control/.test(l))) expect(line).not.toMatch(/^Header\s+always/i);
  });

  it('keys the two immutable rules on exactly the patterns the policy server uses', () => {
    expect(htaccess).toContain(`"expr=%{QUERY_STRING} =~ m#${IMMUTABLE_QUERY_PATTERN}#"`);
    expect(htaccess).toContain(`"expr=%{REQUEST_URI} =~ m#${IMMUTABLE_PATH_PATTERN}#"`);
  });

  it('puts the immutable rules after the default, because directives run in order', () => {
    const lines = directives.filter((l) => /Cache-Control/.test(l));
    expect(lines.findIndex((l) => l.includes('"no-cache"'))).toBe(0);
  });

  it('compresses text, JSON, the wasm and the WGSL shaders', () => {
    const deflate = directives.filter((l) => l.startsWith('AddOutputFilterByType DEFLATE')).join(' ');
    for (const type of ['text/html', 'text/css', 'text/javascript', 'application/x-javascript', 'application/json', 'application/wasm', 'text/wgsl']) expect(deflate).toContain(type);
    expect(htaccess).toMatch(/AddType text\/wgsl \.wgsl/);
  });

  it('does not compress images, video or Opus', () => {
    const deflate = directives.filter((l) => l.startsWith('AddOutputFilterByType DEFLATE')).join(' ');
    for (const type of ['image/png', 'image/jpeg', 'video/mp4', 'audio/ogg']) expect(deflate).not.toContain(type);
  });
});

describe('public/_headers cache policy', () => {
  const headers = readFileSync(join(ROOT, 'public/_headers'), 'utf8');
  const rules = new Map<string, string[]>();
  let current = '';
  for (const raw of headers.split('\n')) {
    if (raw.trim() === '' || raw.trim().startsWith('#')) continue;
    if (!/^\s/.test(raw)) {
      current = raw.trim();
      rules.set(current, []);
    } else rules.get(current)?.push(raw.trim());
  }

  it('lists the revalidated entry points by exact path, never under /*', () => {
    expect(rules.get('/*')?.some((l) => /^cache-control/i.test(l))).toBe(false);
    for (const path of ['/', '/index.html', '/sw.js', '/version.json', '/manifest.json']) expect(rules.get(path)).toEqual([`Cache-Control: ${REVALIDATE}`]);
  });

  it('marks only the hashed bundle output immutable', () => {
    expect(rules.get('/assets/*')).toEqual([`Cache-Control: ${IMMUTABLE}`]);
    const immutable = [...rules.entries()].filter(([, v]) => v.some((l) => /immutable/.test(l))).map(([k]) => k);
    expect(immutable).toEqual(['/assets/*']);
  });
});

describe('the policy server the redeploy smoke uses', () => {
  it('applies the two immutable rules and revalidates everything else', () => {
    expect(cacheControlFor('/assets/index-Bun3fl_3.js', '')).toBe(IMMUTABLE);
    expect(cacheControlFor('/assets/index-Bun3fl_3.js', '?v=abc')).toBe(IMMUTABLE);
    expect(cacheControlFor('/shaders/patternv0.50b.wgsl', '?v=cda6a94827')).toBe(IMMUTABLE);
    expect(cacheControlFor('/worklets/libopenmpt-worklet.wasm', '?v=b004830a08')).toBe(IMMUTABLE);
    expect(cacheControlFor('/shaders/patternv0.50b.wgsl', '')).toBe(REVALIDATE);
    expect(cacheControlFor('/index.html', '')).toBe(REVALIDATE);
    expect(cacheControlFor('/sw.js', '')).toBe(REVALIDATE);
    expect(cacheControlFor('/version.json', '?t=123')).toBe(REVALIDATE);
    expect(cacheControlFor('/icon-512.png', '')).toBe(REVALIDATE);
    expect(cacheControlFor('/x.js', '?v=')).toBe(REVALIDATE);
    expect(cacheControlFor('/x.js', '?v=not-hex')).toBe(REVALIDATE);
    expect(cacheControlFor('/x.js', '?other=1&v=ab12')).toBe(IMMUTABLE);
  });
});

describe('scripts/check-cache-headers.mjs', () => {
  const dirs: string[] = [];
  const servers: Server[] = [];
  afterAll(async () => {
    await Promise.all(servers.map((s) => new Promise((r) => s.close(() => r(undefined)))));
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  /** A tiny dist with every kind of file the check looks for. */
  function fakeDist(): string {
    const dir = mkdtempSync(join(tmpdir(), 'cache-policy-'));
    dirs.push(dir);
    for (const sub of ['assets', 'shaders', 'worklets']) mkdirSync(join(dir, sub));
    const pad = 'x'.repeat(2000);
    writeFileSync(
      join(dir, 'index.html'),
      `<!doctype html><html><head>
<script type="application/json" id="xasm-asset-versions">{"shaders/a.wgsl":"0123456789","bezel.jpg":"abcdef0123"}</script>
<script src="/worklets/libopenmpt-worklet.js?v=b004830a08"></script>
<script type="module" src="/assets/index-AbCd1234.js"></script>
<link rel="stylesheet" href="/assets/index-EfGh5678.css">
</head><body>${pad}</body></html>`,
    );
    writeFileSync(join(dir, 'version.json'), '{"sha":"deadbeef"}');
    writeFileSync(join(dir, 'sw.js'), `const BUILD_ID = 'x';${pad}`);
    writeFileSync(join(dir, 'manifest.json'), '{"name":"x"}');
    for (const icon of ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'bezel.jpg']) writeFileSync(join(dir, icon), Buffer.from([1, 2, 3]));
    writeFileSync(join(dir, 'assets/index-AbCd1234.js'), `console.log(1);${pad}`);
    writeFileSync(join(dir, 'assets/index-EfGh5678.css'), `body{margin:0}${pad}`);
    writeFileSync(join(dir, 'shaders/a.wgsl'), `fn main() {}${pad}`);
    writeFileSync(join(dir, 'worklets/libopenmpt-worklet.js'), `var m=1;${pad}`);
    writeFileSync(join(dir, 'worklets/libopenmpt-worklet.wasm'), Buffer.alloc(4096, 7));
    return dir;
  }

  it('passes on a host that follows the policy', async () => {
    const server = await startPolicyServer({ root: fakeDist() });
    try {
      const { results, failed } = await checkCacheHeaders(`${server.origin}/`);
      expect(results.filter((r: { failures: string[] }) => r.failures.length).map((r: { probe: { name: string }; failures: string[] }) => `${r.probe.name}: ${r.failures}`)).toEqual([]);
      expect(failed).toBe(0);
      // It really probed every kind of file, not just the entry points.
      const names = results.map((r: { probe: { name: string } }) => r.probe.name);
      for (const probe of ['index.html', 'version.json', 'sw.js', 'manifest.json', 'entry chunk (hashed)', 'WGSL shader (?v=)', 'libopenmpt wasm (?v=)', 'texture (?v=)', 'WGSL shader without ?v= (revalidates)']) {
        expect(names).toContain(probe);
      }
    } finally {
      await server.close();
    }
  });

  /** A host that gets it wrong in every way the check knows. */
  async function wrongHost(): Promise<string> {
    const root = fakeDist();
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      const path = url.pathname === '/' ? '/index.html' : url.pathname;
      let body: Buffer;
      try {
        body = readFileSync(join(root, path));
      } catch {
        // 404 marked immutable, which a CDN rule on the wrong glob would do.
        res.writeHead(404, { 'Cache-Control': IMMUTABLE }).end('no');
        return;
      }
      const hashed = /\/assets\//.test(path);
      res.writeHead(200, {
        // index.html cached for a year, hashed files not at all, no validators, no compression.
        'Cache-Control': path === '/index.html' ? 'public, max-age=31536000' : hashed ? 'no-cache' : 'no-cache',
        'Content-Type': path.endsWith('.html') ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'application/octet-stream',
        // COOP sent twice, as staging once did.
        'Cross-Origin-Opener-Policy': 'same-origin, same-origin',
      }).end(body);
    });
    servers.push(server);
    await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
    const addr = server.address();
    return `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/`;
  }

  it('fails, naming each defect, on a host that does not', async () => {
    const { results, failed } = await checkCacheHeaders(await wrongHost());
    expect(failed).toBeGreaterThan(5);
    const all = results.flatMap((r: { failures: string[] }) => r.failures).join('\n');
    expect(all).toMatch(/Cache-Control should be "no-cache"/); // index.html cached for a year
    expect(all).toMatch(/Cache-Control should be "public, max-age=31536000, immutable"/); // a hashed file revalidating
    expect(all).toMatch(/no ETag or Last-Modified/);
    expect(all).toMatch(/not compressed/);
    expect(all).toMatch(/sent more than once/); // duplicated COOP
    expect(all).toMatch(/cross-origin-embedder-policy: expected "require-corp", got null/);
    expect(all).toMatch(/an error response is marked immutable/);
  });

  it('judges single responses: validators, Expires, isolation', () => {
    const res = (status: number, headers: Record<string, string>) => ({ status, headers: new Headers(headers), bytes: 10 });
    const probe = { name: 'x', url: 'u', expect: 'revalidate' };
    expect(evaluateResponse(probe, res(200, { 'cache-control': 'no-cache', etag: '"a"' }))).toEqual([]);
    expect(evaluateResponse(probe, res(200, { 'cache-control': 'no-cache', 'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT' }))).toEqual([]);
    expect(evaluateResponse(probe, res(200, { 'cache-control': 'no-cache, immutable', etag: '"a"' })).join()).toMatch(/immutable/);
    expect(evaluateResponse(probe, res(200, { 'cache-control': 'no-cache', etag: '"a"', expires: 'Fri, 01 Jan 2100 00:00:00 GMT' })).join()).toMatch(/Expires is in the future/);
    expect(evaluateResponse({ ...probe, expect: 'immutable' }, res(200, { 'cache-control': 'public, max-age=60, immutable' })).join()).toMatch(/should be/);
    expect(evaluateResponse({ ...probe, expect: 'missing' }, res(404, { 'cache-control': 'no-cache' }))).toEqual([]);
    // JavaScript typed `application/x-javascript` (this host's default for .js) is text: sent uncompressed it fails — it once passed unchecked
    const compressedProbe = { ...probe, compressed: true };
    const js = { 'content-type': 'application/x-javascript; charset=utf-8', 'cache-control': 'no-cache', etag: '"a"' };
    expect(evaluateResponse(compressedProbe, res(200, js)).join()).toMatch(/not compressed/);
    expect(evaluateResponse(compressedProbe, res(200, { ...js, 'content-encoding': 'gzip' }))).toEqual([]);
    // a host whose ErrorDocument is an absolute URL answers a missing file with a redirect: fine; a 200 or an immutable error is not
    expect(evaluateResponse({ ...probe, expect: 'missing' }, res(302, { location: 'https://example.org/404' }))).toEqual([]);
    expect(evaluateResponse({ ...probe, expect: 'missing' }, res(200, { 'cache-control': 'no-cache' })).join()).toMatch(/expected 404/);
    expect(evaluateResponse({ ...probe, expect: 'missing' }, res(404, { 'cache-control': 'public, max-age=31536000, immutable' })).join()).toMatch(/immutable/);
    expect(evaluateResponse(probe, res(500, {}))).toEqual(['expected 200, got 500']);
    expect(evaluateIsolation(res(200, { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' }))).toEqual([]);
    expect(evaluateIsolation(res(200, { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'credentialless' })).join()).toMatch(/embedder/);
  });
});
