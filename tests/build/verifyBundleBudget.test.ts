import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SCRIPT = join(ROOT, 'scripts', 'verify-bundle-budget.mjs');

const tmp = mkdtempSync(join(tmpdir(), 'verify-bundle-budget-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const ENTRY = 'index-AAAA.js';
const VENDOR = 'react-vendor-BBBB.js';
const THREE = 'three-r3f-CCCC.js';
const LAZY = 'App3DView-DDDD.js';
const FX = 'fxRackController-EEEE.js';
const WEBGL2 = 'WebGL2PatternRenderer-FFFF.js';
const MIDI = 'midiOutController-GGGG.js';
const EXPORT_RUNNER = 'exportStudioRunner-IIII.js';
const ZIP = 'fflate-JJJJ.js';
/** The off-screen panels (components/LazyPanels.tsx) the budget script requires as lazy chunks. */
const PANELS = ['PatternEditor', 'LibraryPanel', 'LibraryBrowser', 'InstrumentPanel', 'InstrumentInspector', 'ExportPanel', 'HardwareMovingHead'];
const panelChunk = (name: string) => `${name}-HHHH.js`;

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const SHADER = 'shaders/patternv0.99.wgsl';
const TEXTURE = 'bezel.jpg';

/** A PNG header (signature + IHDR) of the given size, padded to `pad` bytes: all the budget script reads. */
function png(width: number, height: number, pad = 0): Buffer {
  const head = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  head[24] = 8;
  head[25] = 3;
  return pad > head.length ? Buffer.concat([head, Buffer.alloc(pad - head.length)]) : head;
}

const sha10 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex').slice(0, 10);

interface Fixture {
  /** Extra `<link rel="modulepreload">` hrefs in index.html. */
  preloads?: string[];
  /** Overrides for chunk file contents, keyed by file name; `null` omits the chunk. */
  chunks?: Partial<Record<string, string | null>>;
  /** Ship dist/ir/*.opus (default true). */
  irs?: boolean;
  /** Ship dist/ir/*.wav (default true). */
  fallbackIrs?: boolean;
}

/**
 * A minimal dist/ the budget script accepts: entry → react-vendor, 3D view lazily → three-r3f,
 * FX rack lazily (#453), the opt-in WebGL2 renderer lazily (#492), MIDI out lazily (#538), room IRs shipped.
 */
function makeDist({ preloads = [], chunks = {}, irs = true, fallbackIrs = true }: Fixture = {}): string {
  const dir = mkdtempSync(join(tmp, 'dist-'));
  const defaults: Record<string, string> = {
    [ENTRY]: `import{r as e}from"./${VENDOR}";const L=()=>import("./${LAZY}");const F=()=>import("./${FX}");const W=()=>import("./${WEBGL2}");const M=()=>import("./${MIDI}");const X=()=>import("./${EXPORT_RUNNER}");${PANELS.map((n, i) => `const P${i}=()=>import("./${panelChunk(n)}");`).join('')}export{L as lazy3d,F as fx,W as gl,M as midi};`,
    [FX]: `import{r as e}from"./${VENDOR}";export const g=c=>c.createConvolver();`,
    [WEBGL2]: `import{r as e}from"./${VENDOR}";export class R{};`,
    [MIDI]: `import{r as e}from"./${VENDOR}";export const getMidiOutController=()=>1;`,
    [EXPORT_RUNNER]: `const z=()=>import("./${ZIP}");export const runExportStudio=z;`,
    [ZIP]: 'export const Zip=1;',
    ...Object.fromEntries(PANELS.map((n) => [panelChunk(n), `import{r as e}from"./${VENDOR}";export const P=1;`])),
    [VENDOR]: 'export const r=1;',
    [THREE]: `import{r as e}from"./${VENDOR}";export const T=2;`,
    [LAZY]: `import{r as e}from"./${VENDOR}";import{T}from"./${THREE}";export default T;`,
  };
  const files = { ...defaults, ...chunks };

  const links = preloads.map((h) => `<link rel="modulepreload" crossorigin href="${h}">`).join('\n');
  // Runtime files fetched by name, and the table the build derives from them (vite-plugins/assetVersions.ts).
  const shader = 'struct U { a: f32 }\n';
  const texture = Buffer.from('jpeg-bytes');
  const table = JSON.stringify({ [TEXTURE]: sha10(texture), [SHADER]: sha10(shader) });
  writeFileSync(
    join(dir, 'index.html'),
    `<!doctype html><html><head>\n<meta name="xasm-build" content="${SHA}">\n` +
      `<link rel="icon" type="image/png" sizes="32x32" href="./favicon-32.png">\n` +
      `<link rel="apple-touch-icon" sizes="192x192" href="./icon-192.png">\n` +
      `<script type="application/json" id="xasm-asset-versions">${table}</script>\n` +
      `<script type="module" crossorigin src="/assets/${ENTRY}"></script>\n${links}\n</head><body></body></html>`,
  );
  // The real cache + isolation config, so these tests move with it.
  copyFileSync(join(ROOT, 'public', '.htaccess'), join(dir, '.htaccess'));
  copyFileSync(join(ROOT, 'public', '_headers'), join(dir, '_headers'));
  writeFileSync(join(dir, TEXTURE), texture);
  mkdirSync(join(dir, 'shaders'), { recursive: true });
  writeFileSync(join(dir, SHADER), shader);
  writeFileSync(join(dir, 'icon-192.png'), png(192, 192, 4000));
  writeFileSync(join(dir, 'icon-512.png'), png(512, 512, 9000));
  writeFileSync(join(dir, 'icon-maskable-512.png'), png(512, 512, 7000));
  writeFileSync(join(dir, 'favicon-32.png'), png(32, 32));
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      icons: [
        { src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    }),
  );
  writeFileSync(join(dir, 'version.json'), JSON.stringify({ sha: SHA, builtAt: '2026-12-04T00:00:00.000Z', profile: 'test', base: '/', dirty: false }));
  writeFileSync(join(dir, 'sw.js'), `const BUILD_ID = '${SHA.slice(0, 12)}-test';\nconst IS_DEV = BUILD_ID.startsWith('__');\n`);
  for (const [name, code] of Object.entries(files)) {
    if (typeof code !== 'string') continue; // null = deliberately omitted chunk
    const path = join(dir, 'assets', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, code);
  }
  mkdirSync(join(dir, 'worklets'), { recursive: true });
  writeFileSync(join(dir, 'worklets', 'openmpt-worklet.js'), '// stub');
  if (irs) {
    mkdirSync(join(dir, 'ir'), { recursive: true });
    writeFileSync(join(dir, 'ir', 'small.opus'), 'OggS');
  }
  if (fallbackIrs) {
    mkdirSync(join(dir, 'ir'), { recursive: true });
    writeFileSync(join(dir, 'ir', 'small.wav'), 'RIFF');
  }
  return dir;
}

function run(dist: string, env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, BUILD_DIR: dist, ...env },
  });
  return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

describe('verify-bundle-budget: three.js must stay off the initial load', () => {
  it('accepts entry → react-vendor with three-r3f only behind the lazy 3D view', () => {
    const r = run(makeDist({ preloads: [`/assets/${VENDOR}`] }));
    expect(r.out).toContain('verify-bundle-budget OK');
    expect(r.status).toBe(0);
  });

  it('fails when index.html modulepreloads the three chunk', () => {
    const r = run(makeDist({ preloads: [`/assets/${VENDOR}`, `/assets/${THREE}`] }));
    expect(r.status).toBe(1);
    expect(r.out).toContain(`index.html modulepreloads ${THREE}`);
  });

  it('fails when the entry statically imports the three chunk, even without a modulepreload link', () => {
    const r = run(
      makeDist({ chunks: { [ENTRY]: `import{r as e}from"./${VENDOR}";import{T}from"./${THREE}";export{T};` } }),
    );
    expect(r.status).toBe(1);
    expect(r.out).toContain(`initial load statically imports ${THREE}`);
    expect(r.out).toContain(`via assets/${ENTRY}`);
  });

  it('fails when the three chunk is reached transitively through another eager chunk', () => {
    const r = run(makeDist({ chunks: { [VENDOR]: `import"./${THREE}";export const r=1;` } }));
    expect(r.status).toBe(1);
    expect(r.out).toContain(`initial load statically imports ${THREE} (via assets/${VENDOR})`);
  });

  it('treats a dynamic import() of the three chunk as lazy', () => {
    const r = run(
      makeDist({ chunks: { [ENTRY]: `import{r as e}from"./${VENDOR}";export const f=()=>import("./${THREE}");` } }),
    );
    expect(r.out).toContain('verify-bundle-budget OK');
    expect(r.status).toBe(0);
  });

  it('fails when the 3D view itself is imported eagerly', () => {
    const r = run(makeDist({ chunks: { [ENTRY]: `import{r as e}from"./${VENDOR}";import d from"./${LAZY}";export{d};` } }));
    expect(r.status).toBe(1);
    expect(r.out).toContain('3D view is not lazy');
  });

  it('fails when the FX rack chunk is missing, or loaded eagerly (#453)', () => {
    const missing = run(makeDist({ chunks: { [FX]: null } }));
    expect(missing.status).toBe(1);
    expect(missing.out).toContain('no fxRackController-*.js lazy chunk found');

    const eager = run(
      makeDist({ chunks: { [ENTRY]: `import{r as e}from"./${VENDOR}";import{g}from"./${FX}";export{g};` } }),
    );
    expect(eager.status).toBe(1);
    expect(eager.out).toContain('FX rack is not lazy');
  });

  it('fails when the MIDI out chunk is missing, or loaded eagerly (#538)', () => {
    const missing = run(makeDist({ chunks: { [MIDI]: null } }));
    expect(missing.status).toBe(1);
    expect(missing.out).toContain('no midiOutController-*.js lazy chunk found');

    const eager = run(
      makeDist({ chunks: { [ENTRY]: `import{r as e}from"./${VENDOR}";import{getMidiOutController as g}from"./${MIDI}";export{g};` } }),
    );
    expect(eager.status).toBe(1);
    expect(eager.out).toContain('MIDI out is not lazy');
  });

  it('fails when the Export Studio runner or its zip chunk is missing, or loaded eagerly (#551)', () => {
    for (const chunk of [EXPORT_RUNNER, ZIP]) {
      const missing = run(makeDist({ chunks: { [chunk]: null } }));
      expect(missing.status, chunk).toBe(1);
      expect(missing.out).toContain(`no ${chunk.split('-')[0]}-*.js lazy chunk found`);
    }
    const eagerZip = run(
      makeDist({ chunks: { [ENTRY]: `import{r as e}from"./${VENDOR}";import{Zip as z}from"./${ZIP}";const X=()=>import("./${EXPORT_RUNNER}");export{z,X};` } }),
    );
    expect(eagerZip.status).toBe(1);
    expect(eagerZip.out).toContain('the Export Studio is not lazy');
  });

  it('fails when an off-screen panel is missing as a chunk, or imported eagerly (#564)', () => {
    for (const name of PANELS) {
      const missing = run(makeDist({ chunks: { [panelChunk(name)]: null } }));
      expect(missing.status, name).toBe(1);
      expect(missing.out).toContain(`no ${name}-*.js lazy chunk found`);

      const eager = run(
        makeDist({ chunks: { [ENTRY]: `import{r as e}from"./${VENDOR}";import{P}from"./${panelChunk(name)}";export{P};` } }),
      );
      expect(eager.status, name).toBe(1);
      expect(eager.out).toContain(`the ${name} panel is not lazy`);
    }
  });

  it('fails when the opt-in WebGL2 renderer chunk is missing, or loaded eagerly (#492)', () => {
    const missing = run(makeDist({ chunks: { [WEBGL2]: null } }));
    expect(missing.status).toBe(1);
    expect(missing.out).toContain('no WebGL2PatternRenderer-*.js lazy chunk found');

    const eager = run(
      makeDist({ chunks: { [ENTRY]: `import{r as e}from"./${VENDOR}";import{R}from"./${WEBGL2}";export{R};` } }),
    );
    expect(eager.status).toBe(1);
    expect(eager.out).toContain('the opt-in WebGL2 renderer is not lazy');
  });

  it('fails when the FX rack graph leaks into the initial load, or the IRs are missing (#453)', () => {
    const leaked = run(makeDist({ chunks: { [VENDOR]: 'export const r=c=>c.createDynamicsCompressor();' } }));
    expect(leaked.status).toBe(1);
    expect(leaked.out).toContain('contains FX rack graph code');

    const noIrs = run(makeDist({ irs: false }));
    expect(noIrs.status).toBe(1);
    expect(noIrs.out).toContain('dist/ir/*.opus missing');

    const noFallback = run(makeDist({ fallbackIrs: false }));
    expect(noFallback.status).toBe(1);
    expect(noFallback.out).toContain('dist/ir/*.wav missing');
  });

  it('fails when the shared react-vendor chunk is missing', () => {
    const r = run(
      makeDist({
        chunks: { [VENDOR]: null, [ENTRY]: 'export default 1;', [THREE]: 'export const T=2;', [LAZY]: 'export default 1;' },
      }),
    );
    expect(r.status).toBe(1);
    expect(r.out).toContain('no react-vendor-*.js chunk found');
  });

  it('enforces the gzipped initial-load budget across the whole eager graph', () => {
    const dist = makeDist();
    expect(run(dist, { MAX_INITIAL_GZIP_BYTES: '1000000' }).status).toBe(0);
    const tight = run(dist, { MAX_INITIAL_GZIP_BYTES: '10' });
    expect(tight.status).toBe(1);
    expect(tight.out).toContain('initial JS load is');
    expect(tight.out).toContain(`assets/${ENTRY}, assets/${VENDOR}`);
  });
});

describe('verify-bundle-budget: release-hardening budgets (#564)', () => {
  const read = (dir: string, rel: string) => readFileSync(join(dir, rel), 'utf8');
  const fails = (dist: string, needle: string, env: Record<string, string> = {}) => {
    const r = run(dist, env);
    expect(r.out).toContain(needle);
    expect(r.status).toBe(1);
  };

  it('holds the initial JS to 250 kB gzip by default', () => {
    const src = readFileSync(SCRIPT, 'utf8');
    expect(src).toMatch(/MAX_INITIAL_GZIP_BYTES \|\| 250 \* 1000/);
  });

  it('fails when dist/ is over the total budget, naming the largest files', () => {
    fails(makeDist(), 'dist/ is', { MAX_DIST_BYTES: '1000' });
    fails(makeDist(), 'largest:', { MAX_DIST_BYTES: '1000' });
  });

  it('fails when one icon is over its cap', () => {
    fails(makeDist(), 'icon icon-512.png is', { MAX_ICON_BYTES: '5000' });
  });

  it('applies per-file caps by kind (image, shader, video, JS chunk)', () => {
    const dist = makeDist();
    fails(dist, `shader ${SHADER} is`, { MAX_SHADER_BYTES: '4' });
    fails(dist, `image ${TEXTURE} is`, { MAX_IMAGE_BYTES: '4' });
    writeFileSync(join(dist, 'clouds.mp4'), Buffer.alloc(2000));
    fails(dist, 'video clouds.mp4 is', { MAX_VIDEO_BYTES: '1000' });
    fails(dist, `JS chunk assets/${VENDOR} is`, { MAX_ENTRY_BYTES: '5' });
  });

  it('requires manifest icons to exist, be square PNGs of their declared size, and include maskable', () => {
    const notSquare = makeDist();
    writeFileSync(join(notSquare, 'icon-512.png'), png(512, 500));
    fails(notSquare, 'icon-512.png is 512x500, not square');
    fails(notSquare, 'declares sizes "512x512"');

    const missing = makeDist();
    rmSync(join(missing, 'icon-192.png'));
    fails(missing, 'icon-192.png is not in dist/');

    const notPng = makeDist();
    writeFileSync(join(notPng, 'icon-192.png'), 'GIF89a');
    fails(notPng, 'icon-192.png is not a PNG');

    const noMaskable = makeDist();
    const manifest = JSON.parse(read(noMaskable, 'manifest.json')) as { icons: Array<{ purpose: string }> };
    manifest.icons = manifest.icons.filter((i) => i.purpose !== 'maskable');
    writeFileSync(join(noMaskable, 'manifest.json'), JSON.stringify(manifest));
    fails(noMaskable, 'no purpose "maskable" 512x512 icon');

    const shared = makeDist();
    const m2 = JSON.parse(read(shared, 'manifest.json')) as { icons: Array<{ src: string; purpose: string }> };
    m2.icons = m2.icons.map((i) => (i.purpose === 'maskable' ? { ...i, src: 'icon-512.png' } : i));
    writeFileSync(join(shared, 'manifest.json'), JSON.stringify(m2));
    fails(shared, 'maskable art needs its own file');
  });

  it('checks the favicon and apple-touch-icon the page links', () => {
    const dist = makeDist();
    writeFileSync(join(dist, 'favicon-32.png'), png(32, 31));
    fails(dist, 'page icon ./favicon-32.png is 32x31, not square');
  });

  it('requires the content-version table to exist, match the files, and cover shaders and textures', () => {
    const none = makeDist();
    writeFileSync(join(none, 'index.html'), read(none, 'index.html').replace(/<script type="application\/json"[^]*?<\/script>\n/, ''));
    fails(none, 'no xasm-asset-versions table');

    const stale = makeDist();
    writeFileSync(join(stale, SHADER), 'struct U { b: f32 }\n');
    fails(stale, `xasm-asset-versions[${SHADER}]`);

    const uncovered = makeDist();
    writeFileSync(join(uncovered, 'shaders', 'extra.wgsl'), '// new');
    fails(uncovered, 'shaders/extra.wgsl is missing from xasm-asset-versions');

    const ghost = makeDist();
    rmSync(join(ghost, TEXTURE));
    fails(ghost, `xasm-asset-versions names ${TEXTURE}, which is not in dist/`);
  });

  it('requires a stamped service worker that agrees with version.json and the build meta', () => {
    const raw = makeDist();
    writeFileSync(join(raw, 'sw.js'), "const BUILD_ID = '__XASM_BUILD_ID__';\n");
    fails(raw, 'still carries the __XASM_BUILD_ID__ token');

    const other = makeDist();
    writeFileSync(join(other, 'sw.js'), "const BUILD_ID = 'ffffffffffff-test';\n");
    fails(other, 'does not match version.json');

    const meta = makeDist();
    writeFileSync(join(meta, 'index.html'), read(meta, 'index.html').replace(SHA, '0'.repeat(40)));
    fails(meta, '<meta name="xasm-build">');
  });

  it('checks the cache policy in .htaccess and _headers', () => {
    const noDefault = makeDist();
    writeFileSync(join(noDefault, '.htaccess'), read(noDefault, '.htaccess').replace(/^\s*Header set Cache-Control "no-cache"\s*$/m, ''));
    fails(noDefault, 'no default `Header set Cache-Control "no-cache"`');

    const noQuery = makeDist();
    writeFileSync(join(noQuery, '.htaccess'), read(noQuery, '.htaccess').replace(/^.*QUERY_STRING.*$/m, ''));
    fails(noQuery, 'no immutable rule for `?v=`');

    const noAssets = makeDist();
    writeFileSync(join(noAssets, '.htaccess'), read(noAssets, '.htaccess').replace(/^.*REQUEST_URI.*$/m, ''));
    fails(noAssets, 'no immutable rule for hashed assets/');

    const always = makeDist();
    writeFileSync(join(always, '.htaccess'), read(always, '.htaccess') + '\nHeader always set Cache-Control "no-cache"\n');
    fails(always, 'duplicates the header on 2xx responses');

    const expires = makeDist();
    writeFileSync(join(expires, '.htaccess'), read(expires, '.htaccess').replace('ExpiresActive Off', ''));
    fails(expires, 'mod_expires is not switched off');

    const wgsl = makeDist();
    writeFileSync(join(wgsl, '.htaccess'), read(wgsl, '.htaccess').replace(/text\/wgsl/g, 'text/plain'));
    fails(wgsl, 'WGSL has no MIME type');

    const joined = makeDist();
    writeFileSync(join(joined, '_headers'), read(joined, '_headers').replace('/*\n  Cross-Origin-Opener-Policy', '/*\n  Cache-Control: no-cache\n  Cross-Origin-Opener-Policy'));
    fails(joined, '`/*` sets Cache-Control');
  });
});
