import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  SW_BUILD_ID_TOKEN,
  assetVersionsJson,
  assetVersionsPlugin,
  computeAssetVersions,
  hashContent,
  serviceWorkerBuildId,
  stampServiceWorkerSource,
  versionedAssetPaths,
} from '../../vite-plugins/assetVersions';
import { ASSET_VERSIONS_ELEMENT_ID } from '../../utils/assetUrl';
import type { BuildVersion } from '../../vite-plugins/buildVersion';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const tmp = mkdtempSync(join(tmpdir(), 'asset-versions-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function publicDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmp, 'public-'));
  for (const [rel, text] of Object.entries(files)) {
    const path = join(dir, ...rel.split('/'));
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  }
  return dir;
}

const version = (over: Partial<BuildVersion> = {}): BuildVersion => ({
  sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
  builtAt: '2026-12-04T22:49:57.291Z',
  profile: 'test',
  base: '/',
  dirty: false,
  ...over,
});

describe('which files get a content version (#564)', () => {
  it('covers shaders, textures, the video and every module type libopenmpt loads; not icons or worklets', () => {
    const dir = publicDir({
      'shaders/a.wgsl': 'a',
      'shaders/readme.md': 'x',
      'bezel.jpg': 'j',
      'unlit.png': 'p',
      'clouds.mp4': 'v',
      'song.mod': 'm',
      'song.xm': 'x',
      'song.s3m': 's',
      'song.it': 'i',
      'song.mptm': 'p',
      'icon-192.png': 'i',
      'favicon-32.png': 'f',
      'manifest.json': '{}',
      'sw.js': '//',
      'worklets/openmpt-worklet.js': '//',
      'ir/small.wav': 'w',
    });
    expect(versionedAssetPaths(dir)).toEqual([
      'bezel.jpg',
      'clouds.mp4',
      'shaders/a.wgsl',
      'song.it',
      'song.mod',
      'song.mptm',
      'song.s3m',
      'song.xm',
      'unlit.png',
    ]);
  });

  it('hashes content, so a one-byte change changes the version and a rename does not', () => {
    const a = computeAssetVersions(publicDir({ 'shaders/a.wgsl': 'one' }));
    const b = computeAssetVersions(publicDir({ 'shaders/a.wgsl': 'one' }));
    const c = computeAssetVersions(publicDir({ 'shaders/a.wgsl': 'onf' }));
    expect(a['shaders/a.wgsl']).toMatch(/^[0-9a-f]{10}$/);
    expect(a).toEqual(b);
    expect(c['shaders/a.wgsl']).not.toBe(a['shaders/a.wgsl']);
    expect(hashContent(Buffer.from('one'))).toBe(a['shaders/a.wgsl']);
  });

  it('tolerates a public/ with no shaders directory, or no public/ at all', () => {
    expect(versionedAssetPaths(publicDir({ 'bezel.jpg': 'j' }))).toEqual(['bezel.jpg']);
    expect(versionedAssetPaths(join(tmp, 'does-not-exist'))).toEqual([]);
  });

  it('escapes `<` so no value can close the script element it is embedded in', () => {
    const json = assetVersionsJson({ '</script><b>': 'abcdef0123' });
    expect(json).not.toContain('<');
    expect(JSON.parse(json)).toEqual({ '</script><b>': 'abcdef0123' });
  });
});

describe('service worker build id (#564)', () => {
  it('names the commit and profile, so the same commit built twice for two apps differs', () => {
    expect(serviceWorkerBuildId(version())).toBe('a1b2c3d4e5f6-test');
    expect(serviceWorkerBuildId(version({ profile: 'public' }))).toBe('a1b2c3d4e5f6-public');
  });

  it('adds the build time for a dirty tree (it has no commit to name it) and handles no git', () => {
    expect(serviceWorkerBuildId(version({ dirty: true }))).toBe('a1b2c3d4e5f6-dirty20261204224957-test');
    expect(serviceWorkerBuildId(version({ sha: 'unknown', dirty: true }))).toBe('unknown-dirty20261204224957-test');
  });

  it('stamps every occurrence of the token and refuses a worker that has none', () => {
    const src = `const A = '${SW_BUILD_ID_TOKEN}';\nconst B = '${SW_BUILD_ID_TOKEN}';`;
    const out = stampServiceWorkerSource(src, 'abc-test');
    expect(out).toBe("const A = 'abc-test';\nconst B = 'abc-test';");
    expect(() => stampServiceWorkerSource('const BUILD_ID = "handwritten";', 'abc-test')).toThrow(/no __XASM_BUILD_ID__ token/);
  });

  it('public/sw.js carries exactly the token the plugin stamps, once, as BUILD_ID', () => {
    const sw = readFileSync(join(ROOT, 'public', 'sw.js'), 'utf8');
    expect(sw.match(new RegExp(`'${SW_BUILD_ID_TOKEN}'`, 'g'))).toHaveLength(1);
    expect(sw).toContain(`const BUILD_ID = '${SW_BUILD_ID_TOKEN}';`);
  });
});

describe('assetVersionsPlugin', () => {
  it('injects the table into <head> as a JSON script with the id the runtime reads', () => {
    const dir = publicDir({ 'shaders/a.wgsl': 'a', 'bezel.jpg': 'j' });
    const plugin = assetVersionsPlugin('/', dir);
    const hook = plugin.transformIndexHtml as () => Array<{ tag: string; attrs: Record<string, string>; children: string; injectTo: string }>;
    const [tag] = hook.call({} as never);
    expect(tag).toMatchObject({ tag: 'script', attrs: { type: 'application/json', id: ASSET_VERSIONS_ELEMENT_ID }, injectTo: 'head' });
    expect(JSON.parse(tag!.children)).toEqual(computeAssetVersions(dir));
  });

  it('stamps dist/sw.js at closeBundle, and is a no-op when the build has none', () => {
    const outRoot = mkdtempSync(join(tmp, 'out-'));
    const dist = join(outRoot, 'dist');
    mkdirSync(dist);
    writeFileSync(join(dist, 'sw.js'), `const BUILD_ID = '${SW_BUILD_ID_TOKEN}';`);
    const plugin = assetVersionsPlugin('/', publicDir({}));
    (plugin.configResolved as (c: unknown) => void)({ root: outRoot, build: { outDir: 'dist' } });
    (plugin.closeBundle as () => void).call({});
    const stamped = readFileSync(join(dist, 'sw.js'), 'utf8');
    expect(stamped).not.toContain(SW_BUILD_ID_TOKEN);
    expect(stamped).toMatch(/const BUILD_ID = '[0-9a-f]{12}-(?:dirty\d{14}-)?(?:test|public)';|const BUILD_ID = 'unknown-/);

    const empty = mkdtempSync(join(tmp, 'out-'));
    (plugin.configResolved as (c: unknown) => void)({ root: empty, build: { outDir: 'dist' } });
    expect(() => (plugin.closeBundle as () => void).call({})).not.toThrow();
  });
});
