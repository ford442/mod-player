import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILD_CHECK_MIN_GAP_MS,
  BUILD_META_NAME,
  checkForNewBuild,
  dismissBuildUpdate,
  fetchLiveBuildSha,
  getBuildUpdateState,
  installBuildUpdateWatcher,
  isChunkLoadError,
  isNewerBuild,
  requestServiceWorkerUpdate,
  resetBuildUpdateForTest,
  runningBuildSha,
  subscribeBuildUpdate,
} from '../../utils/buildUpdate';

/**
 * "A newer build is live" detection (#564): a tab that stayed open across a deploy learns about it
 * from version.json, without ever reloading by itself.
 */
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const NEWER = 'c'.repeat(40);

const live = (sha: unknown, ok = true) => vi.fn(async () => ({ ok, json: async () => ({ sha }) }));

beforeEach(() => {
  resetBuildUpdateForTest();
  vi.stubGlobal('window', { location: { pathname: '/' } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetBuildUpdateForTest();
});

describe('the build identity this page was served with', () => {
  it('reads the commit from <meta name="xasm-build">, dropping the -dirty suffix', () => {
    const doc = (content: string | null) => ({
      querySelector: (sel: string) => (sel === `meta[name="${BUILD_META_NAME}"]` && content !== null ? { getAttribute: () => content } : null),
    });
    expect(runningBuildSha(doc(OLD))).toBe(OLD);
    expect(runningBuildSha(doc(`${OLD}-dirty`))).toBe(OLD);
    expect(runningBuildSha(doc('unknown'))).toBeNull();
    expect(runningBuildSha(doc(''))).toBeNull();
    expect(runningBuildSha(doc(null))).toBeNull();
  });

  it('uses the same meta name the build plugin writes', () => {
    const plugin = readFileSync(join(ROOT, 'vite-plugins', 'buildVersion.ts'), 'utf8');
    expect(plugin).toContain(`BUILD_META_NAME = '${BUILD_META_NAME}'`);
  });

  it('calls only a different, well-formed commit "newer"; anything unreadable is "no update"', () => {
    expect(isNewerBuild(OLD, NEW)).toBe(true);
    expect(isNewerBuild(OLD, OLD)).toBe(false);
    expect(isNewerBuild(null, NEW)).toBe(false); // a dev server or hand-edited page has no identity to compare
    expect(isNewerBuild(OLD, 'unknown')).toBe(false);
    expect(isNewerBuild(OLD, undefined)).toBe(false);
    expect(isNewerBuild(OLD, 123)).toBe(false);
  });
});

describe('fetchLiveBuildSha', () => {
  it('asks the server, uncached, and returns the sha', async () => {
    const fetchImpl = live(NEW);
    expect(await fetchLiveBuildSha(fetchImpl)).toBe(NEW);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/^\/version\.json\?t=\d+$/);
    expect(init.cache).toBe('no-store');
  });

  it('is null — claims nothing — when the site is offline, 404s, or answers junk', async () => {
    expect(await fetchLiveBuildSha(live(NEW, false))).toBeNull();
    expect(await fetchLiveBuildSha(vi.fn(async () => { throw new TypeError('Failed to fetch'); }))).toBeNull();
    expect(await fetchLiveBuildSha(vi.fn(async () => ({ ok: true, json: async () => { throw new SyntaxError('bad'); } })))).toBeNull();
    expect(await fetchLiveBuildSha(live(42))).toBeNull();
  });
});

describe('checkForNewBuild', () => {
  it('raises the flag when the live commit differs, and notifies subscribers', async () => {
    const seen = vi.fn();
    subscribeBuildUpdate(seen);
    expect(getBuildUpdateState()).toEqual({ available: false, dismissed: false, liveSha: null });
    expect(await checkForNewBuild({ running: OLD, fetchImpl: live(NEW), now: () => 1_000_000 })).toBe(true);
    expect(getBuildUpdateState()).toEqual({ available: true, dismissed: false, liveSha: NEW });
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('stays quiet when the live commit is the running one', async () => {
    expect(await checkForNewBuild({ running: OLD, fetchImpl: live(OLD), now: () => 1_000_000 })).toBe(false);
    expect(getBuildUpdateState().available).toBe(false);
  });

  it('rate-limits bursts of visibility/online events, but a failed chunk (force) always checks', async () => {
    const fetchImpl = live(OLD);
    let t = 1_000_000;
    await checkForNewBuild({ running: OLD, fetchImpl, now: () => t });
    t += BUILD_CHECK_MIN_GAP_MS - 1;
    await checkForNewBuild({ running: OLD, fetchImpl, now: () => t });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await checkForNewBuild({ running: OLD, fetchImpl, now: () => t, force: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    t += BUILD_CHECK_MIN_GAP_MS;
    await checkForNewBuild({ running: OLD, fetchImpl, now: () => t });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('keeps "Later" dismissed for that build, and shows the banner again for a still newer one', async () => {
    await checkForNewBuild({ running: OLD, fetchImpl: live(NEW), now: () => 1, force: true });
    dismissBuildUpdate();
    expect(getBuildUpdateState().dismissed).toBe(true);
    await checkForNewBuild({ running: OLD, fetchImpl: live(NEW), now: () => 2, force: true });
    expect(getBuildUpdateState().dismissed).toBe(true);
    await checkForNewBuild({ running: OLD, fetchImpl: live(NEWER), now: () => 3, force: true });
    expect(getBuildUpdateState()).toEqual({ available: true, dismissed: false, liveSha: NEWER });
  });

  it('does not clear an update it already found when a later check cannot reach the server', async () => {
    await checkForNewBuild({ running: OLD, fetchImpl: live(NEW), now: () => 1, force: true });
    expect(await checkForNewBuild({ running: OLD, fetchImpl: live(NEW, false), now: () => 2, force: true })).toBe(true);
    expect(getBuildUpdateState().available).toBe(true);
  });

  it('dismiss is a no-op before an update exists', () => {
    const seen = vi.fn();
    subscribeBuildUpdate(seen);
    dismissBuildUpdate();
    expect(seen).not.toHaveBeenCalled();
    expect(getBuildUpdateState().dismissed).toBe(false);
  });
});

describe('asking the browser to update the service worker', () => {
  const stubWorker = (update: () => Promise<void>, hasRegistration = true) => {
    const getRegistration = vi.fn(async () => (hasRegistration ? { update, active: {} } : undefined));
    vi.stubGlobal('navigator', { serviceWorker: { getRegistration } });
    return getRegistration;
  };

  it('calls registration.update()', async () => {
    const update = vi.fn(async () => undefined);
    stubWorker(update);
    await requestServiceWorkerUpdate();
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('is a no-op without service workers or without a registration, and never throws', async () => {
    vi.stubGlobal('navigator', {});
    await expect(requestServiceWorkerUpdate()).resolves.toBeUndefined();
    stubWorker(vi.fn(), false);
    await expect(requestServiceWorkerUpdate()).resolves.toBeUndefined();
    stubWorker(async () => {
      throw new TypeError('Failed to update a ServiceWorker: network error');
    });
    await expect(requestServiceWorkerUpdate()).resolves.toBeUndefined();
  });

  it('does nothing on a first visit: a registration with no active worker has nothing to replace', async () => {
    const update = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { serviceWorker: { getRegistration: async () => ({ update, installing: {}, active: null }) } });
    await requestServiceWorkerUpdate();
    expect(update).not.toHaveBeenCalled();
  });

  it('happens when a newer build is found — and not when the build is current', async () => {
    const update = vi.fn(async () => undefined);
    stubWorker(update);
    await checkForNewBuild({ running: OLD, fetchImpl: live(OLD), now: () => 1, force: true });
    await Promise.resolve();
    expect(update).not.toHaveBeenCalled();
    await checkForNewBuild({ running: OLD, fetchImpl: live(NEW), now: () => 2, force: true });
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  });
});

describe('chunk-load failure detection', () => {
  it('recognises the messages each browser gives a failed dynamic import', () => {
    for (const message of [
      'Failed to fetch dynamically imported module: https://x/assets/SongMap-abc.js', // Chromium
      'error loading dynamically imported module: https://x/assets/SongMap-abc.js', // Firefox
      'Importing a module script failed.', // Safari
      'Unable to preload CSS for /assets/index-abc.css', // Vite
      'Loading chunk 12 failed.',
    ]) {
      expect(isChunkLoadError(new TypeError(message)), message).toBe(true);
    }
    expect(isChunkLoadError('Failed to fetch dynamically imported module: x')).toBe(true);
  });

  it('does not mistake an ordinary error for one', () => {
    expect(isChunkLoadError(new Error('Cannot read properties of undefined'))).toBe(false);
    expect(isChunkLoadError(new Error('Injected render fault (visualizer)'))).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
    expect(isChunkLoadError({ message: 'Failed to fetch dynamically imported module' })).toBe(false);
  });
});

describe('installBuildUpdateWatcher', () => {
  function fakeWindow() {
    const handlers = new Map<string, Set<(e: unknown) => void>>();
    const doc = { visibilityState: 'visible', ...eventTarget(handlers, 'doc:') };
    const sw = eventTarget(handlers, 'sw:');
    const intervals: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    const target = {
      document: doc,
      navigator: { serviceWorker: sw },
      ...eventTarget(handlers, 'win:'),
      setInterval: (fn: () => void, ms: number) => {
        intervals.push({ fn, ms, cleared: false });
        return intervals.length - 1;
      },
      clearInterval: (i: number) => {
        intervals[i]!.cleared = true;
      },
    };
    return { target: target as unknown as Window, doc, handlers, intervals, fire: (key: string, e: unknown = {}) => handlers.get(key)?.forEach((h) => h(e)) };
  }
  function eventTarget(handlers: Map<string, Set<(e: unknown) => void>>, prefix: string) {
    return {
      addEventListener: (type: string, h: (e: unknown) => void) => {
        const key = prefix + type;
        if (!handlers.has(key)) handlers.set(key, new Set());
        handlers.get(key)!.add(h);
      },
      removeEventListener: (type: string, h: (e: unknown) => void) => handlers.get(prefix + type)?.delete(h),
    };
  }

  it('registers every trigger, and removes every one on uninstall', () => {
    const w = fakeWindow();
    const uninstall = installBuildUpdateWatcher({ target: w.target, intervalMs: 1234 });
    for (const key of ['doc:visibilitychange', 'win:online', 'win:vite:preloadError', 'win:unhandledrejection', 'sw:message']) {
      expect(w.handlers.get(key)?.size, key).toBe(1);
    }
    expect(w.intervals).toHaveLength(1);
    expect(w.intervals[0]!.ms).toBe(1234);
    uninstall();
    for (const set of w.handlers.values()) expect(set.size).toBe(0);
    expect(w.intervals[0]!.cleared).toBe(true);
  });

  it('checks when a lazy chunk fails to preload, and on a chunk-load rejection — but not on other rejections', async () => {
    const fetchSpy = live(NEW);
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => OLD }) });
    const w = fakeWindow();
    installBuildUpdateWatcher({ target: w.target });

    w.fire('win:unhandledrejection', { reason: new Error('something else') });
    expect(fetchSpy).not.toHaveBeenCalled();

    w.fire('win:unhandledrejection', { reason: new TypeError('Failed to fetch dynamically imported module: x') });
    await vi.waitFor(() => expect(getBuildUpdateState().available).toBe(true));
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    w.fire('win:vite:preloadError');
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
  });

  it('checks when the new service worker takes over, ignoring its other messages', async () => {
    const fetchSpy = live(OLD);
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => OLD }) });
    const w = fakeWindow();
    installBuildUpdateWatcher({ target: w.target });
    w.fire('sw:message', { data: { type: 'something-else' } });
    w.fire('sw:message', { data: null });
    expect(fetchSpy).not.toHaveBeenCalled();
    w.fire('sw:message', { data: { type: 'xasm-sw-activated' } });
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
  });

  it('checks on becoming visible, not on becoming hidden', async () => {
    const fetchSpy = live(OLD);
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => OLD }) });
    const w = fakeWindow();
    installBuildUpdateWatcher({ target: w.target });
    w.doc.visibilityState = 'hidden';
    w.fire('doc:visibilitychange');
    expect(fetchSpy).not.toHaveBeenCalled();
    w.doc.visibilityState = 'visible';
    w.fire('doc:visibilitychange');
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
  });
});
