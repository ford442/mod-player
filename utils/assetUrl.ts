import { withBase } from '../src/lib/paths';

/**
 * Content-versioned URLs for the files under `public/` that the app fetches by name (#564):
 * WGSL shaders, textures, the demo video, sample modules.
 *
 * `vite-plugins/assetVersions.ts` hashes them at build time and writes the table into index.html as
 * `<script type="application/json" id="xasm-asset-versions">`. A URL built here carries `?v=<hash>`,
 * which `public/.htaccess` serves as `immutable`; the same path without it is served `no-cache`. So a
 * returning browser, or a tab that stayed open across a deploy, can only ever pair this build's
 * TypeScript with this build's bytes, and an unchanged file is never downloaded twice.
 *
 * With no table (the dev server, unit tests, a hand-copied index.html) the URL is simply unversioned.
 */
export const ASSET_VERSIONS_ELEMENT_ID = 'xasm-asset-versions';

let table: Readonly<Record<string, string>> | null = null;

function readTable(): Readonly<Record<string, string>> {
  if (table) return table;
  const parsed: Record<string, string> = {};
  if (typeof document !== 'undefined') {
    const text = document.getElementById(ASSET_VERSIONS_ELEMENT_ID)?.textContent;
    if (text) {
      try {
        const raw: unknown = JSON.parse(text);
        if (raw && typeof raw === 'object') {
          for (const [path, version] of Object.entries(raw as Record<string, unknown>)) {
            if (typeof version === 'string' && /^[0-9a-f]{6,64}$/.test(version)) parsed[path] = version;
          }
        }
      } catch {
        // A malformed table degrades to unversioned URLs; it must never take the app down.
      }
    }
  }
  table = parsed;
  return table;
}

/** Test seam: forget the parsed table (a test changes the document between cases). */
export function resetAssetVersionsForTest(): void {
  table = null;
}

function clean(rel: string): string {
  return rel.replace(/^\.?\//, '');
}

/** The content hash of `rel` (a path relative to the site base, e.g. `shaders/patternv0.30b.wgsl`), if known. */
export function assetVersion(rel: string): string | undefined {
  return readTable()[clean(rel)];
}

/** `?v=<hash>` for `rel`, or `''` when it has no known version. For callers that build their own base. */
export function assetQuery(rel: string): string {
  const v = assetVersion(rel);
  return v ? `?v=${v}` : '';
}

/** `withBase(rel)` plus the file's content version. */
export function versionedAssetUrl(rel: string): string {
  return `${withBase(rel)}${assetQuery(rel)}`;
}
