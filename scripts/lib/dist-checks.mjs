/**
 * dist/ checks for the release-hardening budgets (#564), run by scripts/verify-bundle-budget.mjs:
 * total size, per-file caps, icons and manifest, the content-version table, the stamped service
 * worker, and the cache policy files. Each check pushes human-readable lines onto `errors`.
 *
 * Every limit is an env-overridable constant with the reason it has that value next to it. Units are
 * decimal (1 kB = 1000 B, 1 MB = 1 000 000 B), the same as Vite's reporter and the issue's wording —
 * stricter than the binary units.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative } from 'node:path';

const num = (name, fallback) => Number(process.env[name] || fallback);

/** Whole dist/ (#564 acceptance: ≤ 8 MB). Was 27.8 MB before the icons (9.6 MB) and images were recompressed; 6.7 MB after. */
export const MAX_DIST_BYTES = num('MAX_DIST_BYTES', 8_000_000);
/** One icon (#564 acceptance: ≤ 200 KB). The largest, icon-512.png, is ~95 kB. */
export const MAX_ICON_BYTES = num('MAX_ICON_BYTES', 200_000);
/** Root textures (bezel/unlit buttons): the largest is 123 kB (unlit-button-2.png); 150 kB keeps a 2x regression from slipping in. */
export const MAX_IMAGE_BYTES = num('MAX_IMAGE_BYTES', 150_000);
/** The demo video: 297 kB after re-encoding (was 1.2 MB); cap leaves room for one re-encode, not for the original. */
export const MAX_VIDEO_BYTES = num('MAX_VIDEO_BYTES', 400_000);
/** A sample module shipped in the page root: the largest is 116 kB. */
export const MAX_MODULE_BYTES = num('MAX_MODULE_BYTES', 150_000);
/** One room impulse response: 192 kB for the large WAV fallback, 17 kB for its Opus. */
export const MAX_IR_BYTES = num('MAX_IR_BYTES', 250_000);
/** One WGSL shader: the largest is 27.6 kB. */
export const MAX_SHADER_BYTES = num('MAX_SHADER_BYTES', 40_000);
/** The stylesheet: 52 kB. */
export const MAX_CSS_BYTES = num('MAX_CSS_BYTES', 80_000);
/** The lazy three.js chunk: 823 kB. Everything else under assets/ is held to the entry cap by the driver. */
export const MAX_THREE_BYTES = num('MAX_THREE_BYTES', 900_000);
/** Catch-all for any other file (the libopenmpt wasm, 1.35 MB, has its own pair cap and is exempt). */
export const MAX_OTHER_FILE_BYTES = num('MAX_OTHER_FILE_BYTES', 1_000_000);

const RASTER = /\.(png|jpe?g|webp|gif|avif)$/i;
const VERSION_HASH_LENGTH = 10;

/** Every file under `dir` as `{ rel (posix), size }`. */
export function listFiles(dir) {
  const out = [];
  const walk = (abs) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const full = join(abs, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push({ rel: relative(dir, full).split(/[\\/]/).join('/'), size: statSync(full).size });
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

/** `{ width, height, bitDepth, colorType }` from a PNG's IHDR, or null when the bytes are not a PNG. */
export function readPngHeader(bytes) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 26 || sig.some((b, i) => bytes[i] !== b) || bytes.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), bitDepth: bytes[24], colorType: bytes[25] };
}

/** Total size and per-file caps over the whole of dist/. `entryCap` = the budget for any ordinary JS chunk. */
export function checkSizes({ buildDir, errors, entryCap, files = listFiles(buildDir) }) {
  const total = files.reduce((n, f) => n + f.size, 0);
  if (total > MAX_DIST_BYTES) {
    const biggest = [...files].sort((a, b) => b.size - a.size).slice(0, 5).map((f) => `${f.rel} ${f.size}`).join(', ');
    errors.push(`dist/ is ${total} bytes (budget ${MAX_DIST_BYTES}); largest: ${biggest}`);
  }
  for (const { rel, size } of files) {
    const base = posix.basename(rel);
    const top = rel.split('/')[0];
    let cap = MAX_OTHER_FILE_BYTES;
    let kind = 'file';
    if (/^(icon-|favicon-)/.test(base) && RASTER.test(base)) [cap, kind] = [MAX_ICON_BYTES, 'icon'];
    else if (RASTER.test(base)) [cap, kind] = [MAX_IMAGE_BYTES, 'image'];
    else if (/\.mp4$/i.test(base)) [cap, kind] = [MAX_VIDEO_BYTES, 'video'];
    else if (top === 'ir') [cap, kind] = [MAX_IR_BYTES, 'room IR'];
    else if (top === 'shaders' && base.endsWith('.wgsl')) [cap, kind] = [MAX_SHADER_BYTES, 'shader'];
    else if (top === 'assets' && base.endsWith('.css')) [cap, kind] = [MAX_CSS_BYTES, 'stylesheet'];
    else if (top === 'assets' && /^three-r3f-.*\.js$/.test(base)) [cap, kind] = [MAX_THREE_BYTES, 'three.js chunk'];
    else if (top === 'assets' && base.endsWith('.js')) [cap, kind] = [entryCap, 'JS chunk'];
    else if (top === 'worklets' && /\.wasm$/.test(base)) continue; // the pair cap covers the wasm
    else if (!rel.includes('/') && /\.(mod|xm|s3m|it)$/i.test(base)) [cap, kind] = [MAX_MODULE_BYTES, 'sample module'];
    if (size > cap) errors.push(`${kind} ${rel} is ${size} bytes (budget ${cap})`);
  }
  return total;
}

/** The manifest's icons exist, are square PNGs of their declared size and under the cap; maskable is separate. */
export function checkIcons({ buildDir, html, errors }) {
  const manifestPath = join(buildDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    errors.push('dist/manifest.json missing');
    return;
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    errors.push(`dist/manifest.json is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
  const dims = new Map(); // purpose-key -> Set of "WxH"
  const inspect = (src, label, declared) => {
    const path = join(buildDir, src.replace(/^\.\//, ''));
    if (!existsSync(path)) {
      errors.push(`${label} ${src} is not in dist/`);
      return null;
    }
    const bytes = readFileSync(path);
    const header = readPngHeader(bytes);
    if (!header) {
      errors.push(`${label} ${src} is not a PNG`);
      return null;
    }
    if (header.width !== header.height) errors.push(`${label} ${src} is ${header.width}x${header.height}, not square`);
    if (declared && declared !== `${header.width}x${header.height}`) {
      errors.push(`${label} ${src} is ${header.width}x${header.height} but declares sizes "${declared}"`);
    }
    if (bytes.length > MAX_ICON_BYTES) errors.push(`${label} ${src} is ${bytes.length} bytes (budget ${MAX_ICON_BYTES})`);
    return header;
  };
  for (const icon of icons) {
    const header = inspect(String(icon.src ?? ''), 'manifest icon', icon.sizes);
    if (!header) continue;
    for (const purpose of String(icon.purpose || 'any').split(/\s+/)) {
      if (!dims.has(purpose)) dims.set(purpose, new Set());
      dims.get(purpose).add(`${header.width}x${header.height}`);
    }
  }
  if (!dims.get('any')?.has('192x192')) errors.push('manifest has no purpose "any" 192x192 icon');
  if (!dims.get('any')?.has('512x512')) errors.push('manifest has no purpose "any" 512x512 icon');
  if (!dims.get('maskable')?.has('512x512')) errors.push('manifest has no purpose "maskable" 512x512 icon');
  // A maskable icon must be its own file: reusing the "any" art crops it on round launchers.
  const anySrc = new Set(icons.filter((i) => /(^|\s)any(\s|$)/.test(i.purpose || 'any')).map((i) => i.src));
  for (const icon of icons) {
    if (/(^|\s)maskable(\s|$)/.test(icon.purpose || '') && anySrc.has(icon.src)) {
      errors.push(`manifest icon ${icon.src} is both "any" and "maskable" — maskable art needs its own file`);
    }
  }
  // The <link rel=icon> / apple-touch-icon the page names must exist and be square, small PNGs.
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    if (!/\brel=["'](?:icon|apple-touch-icon|shortcut icon)["']/i.test(tag)) continue;
    const href = tag.match(/\bhref=["']([^"']+)["']/i)?.[1];
    if (!href || href.startsWith('data:')) continue; // a data: icon is also fine: it costs nothing to fetch
    inspect(href, 'page icon', tag.match(/\bsizes=["']([^"']+)["']/i)?.[1]);
  }
}

/** `<script type="application/json" id="xasm-asset-versions">` parsed, and checked against the files. */
export function checkAssetVersions({ buildDir, html, errors, files = listFiles(buildDir) }) {
  const m = html.match(/<script[^>]*\bid=["']xasm-asset-versions["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!m) {
    errors.push('index.html has no xasm-asset-versions table (shaders / textures would be fetched unversioned)');
    return;
  }
  let table;
  try {
    table = JSON.parse(m[1]);
  } catch (e) {
    errors.push(`xasm-asset-versions is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  const keys = Object.keys(table);
  if (keys.length === 0) errors.push('xasm-asset-versions is empty');
  for (const rel of keys) {
    const path = join(buildDir, ...rel.split('/'));
    if (!existsSync(path)) {
      errors.push(`xasm-asset-versions names ${rel}, which is not in dist/`);
      continue;
    }
    const actual = createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, VERSION_HASH_LENGTH);
    if (table[rel] !== actual) errors.push(`xasm-asset-versions[${rel}] is ${table[rel]} but the file hashes to ${actual}`);
  }
  // Coverage: the fetched-by-name files must be in the table, or they ship with no version.
  for (const { rel } of files) {
    const top = rel.split('/')[0];
    const base = posix.basename(rel);
    const isShader = top === 'shaders' && base.endsWith('.wgsl');
    const isRootMedia = !rel.includes('/') && (/\.(png|jpe?g|webp|mp4)$/i.test(base)) && !/^(icon-|favicon-)/.test(base);
    if ((isShader || isRootMedia) && !(rel in table)) errors.push(`${rel} is missing from xasm-asset-versions`);
  }
}

/** dist/sw.js is stamped from the build and agrees with version.json. */
export function checkServiceWorker({ buildDir, errors }) {
  const swPath = join(buildDir, 'sw.js');
  if (!existsSync(swPath)) {
    errors.push('dist/sw.js missing');
    return;
  }
  const sw = readFileSync(swPath, 'utf8');
  if (sw.includes('__XASM_BUILD_ID__')) {
    errors.push('dist/sw.js still carries the __XASM_BUILD_ID__ token — the build did not stamp it (it would run as "development" and cache nothing)');
    return;
  }
  const id = sw.match(/const BUILD_ID = '([^']+)'/)?.[1];
  if (!id) {
    errors.push("dist/sw.js has no `const BUILD_ID = '…'`");
    return;
  }
  const versionPath = join(buildDir, 'version.json');
  if (!existsSync(versionPath)) {
    errors.push('dist/version.json missing');
    return;
  }
  const v = JSON.parse(readFileSync(versionPath, 'utf8'));
  const sha = v.sha === 'unknown' ? 'unknown' : String(v.sha).slice(0, 12);
  if (!id.startsWith(sha) || !id.endsWith(`-${v.profile}`)) {
    errors.push(`dist/sw.js BUILD_ID "${id}" does not match version.json (${sha}…-${v.profile})`);
  }
  // The page and the update check compare against this: the meta must name the same commit.
  const html = readFileSync(join(buildDir, 'index.html'), 'utf8');
  const meta = html.match(/<meta\s+name=["']xasm-build["']\s+content=["']([^"']+)["']/i)?.[1];
  if (!meta) errors.push('index.html has no <meta name="xasm-build"> (the update banner could not tell builds apart)');
  else if (v.sha !== 'unknown' && !meta.startsWith(v.sha)) errors.push(`<meta name="xasm-build"> ${meta} does not match version.json sha ${v.sha}`);
}

/** The cache policy in dist/.htaccess and dist/_headers (static: scripts/check-cache-headers.mjs checks a live host). */
export function checkCachePolicy({ buildDir, errors }) {
  const htaccessPath = join(buildDir, '.htaccess');
  if (existsSync(htaccessPath)) {
    const text = readFileSync(htaccessPath, 'utf8')
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
    const need = (re, what) => {
      if (!re.test(text)) errors.push(`.htaccess cache policy: ${what}`);
    };
    need(/^\s*Header\s+set\s+Cache-Control\s+"no-cache"\s*$/m, 'no default `Header set Cache-Control "no-cache"` (index.html, sw.js, version.json must revalidate)');
    need(/Header\s+set\s+Cache-Control\s+"public, max-age=31536000, immutable"\s+"expr=%\{QUERY_STRING\}[^"]*v=/, 'no immutable rule for `?v=` content-hashed URLs');
    need(/Header\s+set\s+Cache-Control\s+"public, max-age=31536000, immutable"\s+"expr=%\{REQUEST_URI\}[^"]*\/assets\//, 'no immutable rule for hashed assets/ files');
    need(/ExpiresActive\s+Off/, 'mod_expires is not switched off (it would stack its own max-age on the policy)');
    need(/AddType\s+text\/wgsl\s+\.wgsl/, 'WGSL has no MIME type (`AddType text/wgsl .wgsl`)');
    need(/AddOutputFilterByType\s+DEFLATE[^\n]*text\/wgsl/, 'WGSL is not compressed');
    need(/AddOutputFilterByType\s+DEFLATE[^\n]*application\/wasm/, 'wasm is not compressed');
    need(/AddOutputFilterByType\s+DEFLATE[^\n]*application\/json/, 'JSON is not compressed');
    need(/AddOutputFilterByType\s+DEFLATE[^\n]*application\/x-javascript/, 'JavaScript typed `application/x-javascript` (the host\'s default for .js) is not compressed');
    // `Header always set Cache-Control` lands in a second table next to the onsuccess one → two headers on 2xx.
    if (/Header\s+always\s+(set|append|merge|add)\s+Cache-Control/i.test(text)) {
      errors.push('.htaccess cache policy: `Header always … Cache-Control` duplicates the header on 2xx responses and would mark errors cacheable — use `Header set`');
    }
  }
  const headersPath = join(buildDir, '_headers');
  if (existsSync(headersPath)) {
    const blocks = new Map();
    let current = null;
    for (const raw of readFileSync(headersPath, 'utf8').split('\n')) {
      if (!raw.trim() || raw.trim().startsWith('#')) continue;
      if (!/^\s/.test(raw)) {
        current = raw.trim();
        blocks.set(current, []);
      } else if (current) blocks.get(current).push(raw.trim());
    }
    const cache = (path) => (blocks.get(path) ?? []).find((l) => /^cache-control:/i.test(l));
    if (cache('/*')) errors.push('_headers: `/*` sets Cache-Control, which Pages/Netlify would join with the /assets/* value — list exact entry paths instead');
    if (!/immutable/.test(cache('/assets/*') ?? '')) errors.push('_headers: /assets/* is not immutable');
    for (const path of ['/index.html', '/sw.js', '/version.json']) {
      if (!/no-cache/.test(cache(path) ?? '')) errors.push(`_headers: ${path} is not no-cache`);
    }
  }
}
