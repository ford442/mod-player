import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Plugin } from 'vite';
import { ASSET_VERSIONS_ELEMENT_ID } from '../utils/assetUrl';
import { MODULE_FILE_EXTENSIONS } from '../utils/moduleFormats';
import { readBuildVersion, type BuildVersion } from './buildVersion';

/**
 * Content versions for the files the app fetches *by name* (#564).
 *
 * Vite hashes everything it bundles (`assets/<name>-<hash>.<ext>`), but the files under `public/`
 * keep their names. The ones that carry their own `?v=` already (libopenmpt, the two worklets, the
 * room IRs) are versioned from generated manifests; the rest — the WGSL shaders, the textures, the
 * demo video and the sample modules — used to be fetched with no version at all, under whatever
 * `max-age` the host applied. After a deploy a returning browser could then pair new TypeScript with
 * old WGSL (or the reverse).
 *
 * The build hashes those files and writes the table into `index.html` as
 * `<script type="application/json" id="xasm-asset-versions">`. `utils/assetUrl.ts` reads it and
 * appends `?v=<hash>`; `public/.htaccess` serves a URL that carries `?v=` as immutable and one that
 * does not as `no-cache` (revalidate). `index.html` itself is `no-cache`, so the table is always as
 * fresh as the entry chunk it ships with.
 */
/**
 * Root-level public files fetched by name: textures and video, plus every tracker-module type the
 * shipped libopenmpt loads (the one list, utils/moduleFormats.ts). Icons and the manifest are
 * fetched by the browser, not the app.
 */
const ROOT_EXTENSIONS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'webp', 'mp4', ...MODULE_FILE_EXTENSIONS]);
const ROOT_EXCLUDE = /^(icon-|favicon-)/;
/** Hex characters kept from the SHA-256: 40 bits is plenty to tell two builds of one file apart. */
const HASH_LENGTH = 10;

export type AssetVersions = Record<string, string>;

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
}

/** Paths (posix, relative to the site base) of the unhashed runtime assets under `publicDir`. */
export function versionedAssetPaths(publicDir: string): string[] {
  const out: string[] = [];
  if (existsSync(publicDir)) {
    for (const entry of readdirSync(publicDir, { withFileTypes: true })) {
      if (entry.isFile() && ROOT_EXTENSIONS.has(extensionOf(entry.name)) && !ROOT_EXCLUDE.test(entry.name)) {
        out.push(entry.name);
      }
    }
  }
  const shaderDir = join(publicDir, 'shaders');
  if (existsSync(shaderDir)) {
    for (const entry of readdirSync(shaderDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.wgsl')) out.push(posix.join('shaders', entry.name));
    }
  }
  return out.sort();
}

export function hashContent(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, HASH_LENGTH);
}

export function computeAssetVersions(publicDir: string): AssetVersions {
  const versions: AssetVersions = {};
  for (const rel of versionedAssetPaths(publicDir)) {
    versions[rel] = hashContent(readFileSync(join(publicDir, ...rel.split('/'))));
  }
  return versions;
}

/** The table as the `<script type="application/json">` body. `<` is escaped so no value can ever close the element. */
export function assetVersionsJson(versions: AssetVersions): string {
  return JSON.stringify(versions).replace(/</g, '\\u003c');
}

/**
 * The id `public/sw.js` ships with; `stampServiceWorker` replaces it. A raw (dev server) copy keeps
 * the token, which the worker reads as "development".
 */
export const SW_BUILD_ID_TOKEN = '__XASM_BUILD_ID__';

/**
 * The service worker's cache generation: the commit, plus the profile (the same commit builds two
 * different apps) — and the build time for a dirty tree, which has no commit to name it.
 */
export function serviceWorkerBuildId(v: BuildVersion): string {
  const sha = v.sha === 'unknown' ? 'unknown' : v.sha.slice(0, 12);
  const stamp = v.dirty ? `-dirty${v.builtAt.replace(/\D/g, '').slice(0, 14)}` : '';
  return `${sha}${stamp}-${v.profile}`;
}

export function stampServiceWorkerSource(source: string, buildId: string): string {
  if (!source.includes(SW_BUILD_ID_TOKEN)) {
    throw new Error(`sw.js has no ${SW_BUILD_ID_TOKEN} token to stamp — the cache version would be hand-maintained again`);
  }
  return source.split(SW_BUILD_ID_TOKEN).join(buildId);
}

export function assetVersionsPlugin(base: string, publicDir = join(process.cwd(), 'public')): Plugin {
  let outDir = join(process.cwd(), 'dist');
  let version: BuildVersion | null = null;
  const get = (): BuildVersion => (version ??= readBuildVersion({ cwd: process.cwd(), base }));

  return {
    name: 'xasm-asset-versions',
    apply: 'build',
    configResolved(config) {
      outDir = join(config.root, config.build.outDir);
    },
    transformIndexHtml() {
      return [
        {
          tag: 'script',
          attrs: { type: 'application/json', id: ASSET_VERSIONS_ELEMENT_ID },
          children: assetVersionsJson(computeAssetVersions(publicDir)),
          injectTo: 'head',
        },
      ];
    },
    // `public/` is copied into outDir before the bundle is written, so by `closeBundle` sw.js is there.
    closeBundle() {
      const swPath = join(outDir, 'sw.js');
      if (!existsSync(swPath)) return;
      writeFileSync(swPath, stampServiceWorkerSource(readFileSync(swPath, 'utf8'), serviceWorkerBuildId(get())));
    },
  };
}
