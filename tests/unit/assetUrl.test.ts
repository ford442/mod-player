import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASSET_VERSIONS_ELEMENT_ID,
  assetQuery,
  assetVersion,
  resetAssetVersionsForTest,
  versionedAssetUrl,
} from '../../utils/assetUrl';

/**
 * `utils/assetUrl.ts` (#564): `?v=<content hash>` for the runtime files under public/ that the build
 * hashes into index.html. With no table the URL is simply unversioned; it never throws.
 */
function fakeDocument(text: string | null) {
  return {
    getElementById: (id: string) => (id === ASSET_VERSIONS_ELEMENT_ID && text !== null ? { textContent: text } : null),
  };
}

describe('assetUrl', () => {
  beforeEach(() => {
    resetAssetVersionsForTest();
    vi.stubGlobal('window', { location: { pathname: '/' } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetAssetVersionsForTest();
  });

  it('appends the content hash from the table the build wrote into index.html', () => {
    vi.stubGlobal('document', fakeDocument(JSON.stringify({ 'shaders/patternv0.30b.wgsl': '0123456789', 'bezel.jpg': 'abcdef0123' })));
    expect(versionedAssetUrl('shaders/patternv0.30b.wgsl')).toBe('/shaders/patternv0.30b.wgsl?v=0123456789');
    expect(versionedAssetUrl('bezel.jpg')).toBe('/bezel.jpg?v=abcdef0123');
    expect(assetQuery('bezel.jpg')).toBe('?v=abcdef0123');
    expect(assetVersion('bezel.jpg')).toBe('abcdef0123');
  });

  it('accepts a leading ./ or / on the key, like withBase', () => {
    vi.stubGlobal('document', fakeDocument(JSON.stringify({ 'bezel.jpg': 'abcdef0123' })));
    expect(assetVersion('./bezel.jpg')).toBe('abcdef0123');
    expect(assetVersion('/bezel.jpg')).toBe('abcdef0123');
  });

  it('leaves a file the table does not name unversioned', () => {
    vi.stubGlobal('document', fakeDocument(JSON.stringify({ 'bezel.jpg': 'abcdef0123' })));
    expect(versionedAssetUrl('clouds.mp4')).toBe('/clouds.mp4');
    expect(assetQuery('clouds.mp4')).toBe('');
  });

  it('is unversioned with no document (unit tests, workers) or no table (dev server)', () => {
    expect(versionedAssetUrl('bezel.jpg')).toBe('/bezel.jpg');
    vi.stubGlobal('document', fakeDocument(null));
    resetAssetVersionsForTest();
    expect(versionedAssetUrl('bezel.jpg')).toBe('/bezel.jpg');
  });

  it('degrades a malformed table to unversioned URLs instead of throwing', () => {
    for (const bad of ['{not json', 'null', '[]', '"str"', '']) {
      vi.stubGlobal('document', fakeDocument(bad));
      resetAssetVersionsForTest();
      expect(() => versionedAssetUrl('bezel.jpg')).not.toThrow();
      expect(versionedAssetUrl('bezel.jpg')).toBe('/bezel.jpg');
    }
  });

  it('ignores entries whose version is not a lowercase hex hash (nothing else may reach a URL)', () => {
    vi.stubGlobal(
      'document',
      fakeDocument(JSON.stringify({ a: '12', b: 'XYZ-not-hex', c: 5, d: 'abc123&evil=1', e: 'abcdef0123' })),
    );
    expect(assetVersion('a')).toBeUndefined();
    expect(assetVersion('b')).toBeUndefined();
    expect(assetVersion('c')).toBeUndefined();
    expect(assetVersion('d')).toBeUndefined();
    expect(assetVersion('e')).toBe('abcdef0123');
  });
});
