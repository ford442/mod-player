/**
 * A static file server that applies the cache policy of public/.htaccess (#564), for the redeploy
 * smoke: the same two "immutable" rules, `no-cache` for everything else, validators (ETag / 304), and
 * COOP/COEP. `setRoot()` swaps the directory being served, which is what a deploy does to a host.
 *
 * It tests the browser against the policy, not Apache against the file: the `.htaccess` directives
 * themselves can only be exercised on a real Apache (scripts/check-cache-headers.mjs, against staging).
 * The two patterns are the literal text of the `expr=` conditions; tests/build/cachePolicy.test.ts
 * fails if they drift apart.
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';

/** `?v=<hex content hash>` anywhere in the query. */
export const IMMUTABLE_QUERY_PATTERN = '(^|&)v=[0-9a-f]+(&|$)';
/** Vite's hashed bundle output: assets/<name>-<hash>.<ext>. */
export const IMMUTABLE_PATH_PATTERN = '/assets/[^/]+-[A-Za-z0-9_-]+[.][A-Za-z0-9]+$';

const queryRe = new RegExp(IMMUTABLE_QUERY_PATTERN);
const pathRe = new RegExp(IMMUTABLE_PATH_PATTERN);

/** The types the `mod_deflate` rule in public/.htaccess compresses (text, JSON, the wasm, WGSL). */
const COMPRESSED_TYPE = /^(text\/|application\/(json|(x-)?javascript|ecmascript|wasm|manifest\+json)|image\/svg)/;

export const IMMUTABLE = 'public, max-age=31536000, immutable';
export const REVALIDATE = 'no-cache';

/** The Cache-Control value the policy gives a request. */
export function cacheControlFor(pathname, search) {
  return queryRe.test(search.replace(/^\?/, '')) || pathRe.test(pathname) ? IMMUTABLE : REVALIDATE;
}

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.wgsl': 'text/wgsl',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.mp4': 'video/mp4',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.md': 'text/plain',
};

/**
 * @param {{ root: string, port?: number, host?: string }} options
 * @returns {Promise<{ origin: string, setRoot: (dir: string, headersFor?: ((pathname: string) => Record<string, string>) | null) => void, log: Array<{ path: string, status: number, conditional: boolean, cacheControl: string | null }>, clearLog: () => void, close: () => Promise<void> }>}
 */
export async function startPolicyServer({ root, port = 0, host = '127.0.0.1' }) {
  let current = root;
  /** Response headers that differ from the policy, per root: an older deployment served its own. */
  let override = null;
  const log = [];

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const pathname = decodeURIComponent(url.pathname);
    const record = (status, cacheControl) => log.push({ path: pathname + url.search, status, conditional: Boolean(req.headers['if-none-match']), cacheControl });

    const isolation = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
    let file = normalize(join(current, pathname));
    if (!file.startsWith(current + sep) && file !== current) {
      res.writeHead(403, isolation).end();
      return record(403, null);
    }
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { ...isolation, 'Content-Type': 'text/plain' }).end('not found');
      return record(404, null);
    }
    const body = readFileSync(file);
    const etag = `"${createHash('sha1').update(body).digest('hex').slice(0, 16)}"`;
    const cacheControl = cacheControlFor(pathname, url.search);
    const headers = {
      ...isolation,
      'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
      'Cache-Control': cacheControl,
      ETag: etag,
      ...override?.(pathname),
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ...isolation, 'Cache-Control': cacheControl, ETag: etag, ...override?.(pathname) }).end();
      return record(304, cacheControl);
    }
    const type = headers['Content-Type'];
    if (COMPRESSED_TYPE.test(type) && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? '')) && body.length > 256) {
      const packed = gzipSync(body);
      res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding', 'Content-Length': packed.length }).end(packed);
      return record(200, cacheControl);
    }
    res.writeHead(200, { ...headers, 'Content-Length': body.length }).end(body);
    return record(200, cacheControl);
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  return {
    origin: `http://${host}:${typeof address === 'object' && address ? address.port : port}`,
    setRoot: (dir, headersFor = null) => {
      current = dir;
      override = headersFor;
    },
    log,
    clearLog: () => {
      log.length = 0;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
