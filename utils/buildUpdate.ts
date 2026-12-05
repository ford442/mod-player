import { withBase } from '../src/lib/paths';

/**
 * "A newer build is live" detection (#564).
 *
 * A tab that stays open across a deploy keeps running the old entry chunk. Its hashed lazy chunks may
 * be gone from the server, and the shaders it fetches are the new ones. This module notices — by
 * comparing `version.json` (always revalidated; `public/.htaccess`) with the SHA this page was built
 * from (`<meta name="xasm-build">`) — and raises a flag the UpdateBanner shows. It never reloads by
 * itself: a reload would stop the music and drop a module the user loaded.
 *
 * Checks run when the tab becomes visible or the network returns, every 10 minutes, when the new
 * service worker takes over, and when a lazy chunk fails to load (the strongest hint of all).
 *
 * It also asks the browser to update the service worker. The browser does that by itself on some
 * navigations, but not reliably (the redeploy smoke saw a returning visitor's worker never re-fetch
 * sw.js), and until the new worker activates the old cache generation lingers. So the page asks
 * explicitly: after registering, and whenever a newer build is found.
 */

/** The `<meta>` name written by vite-plugins/buildVersion.ts (`BUILD_META_NAME`); a test pins the match. */
export const BUILD_META_NAME = 'xasm-build';

export const BUILD_CHECK_INTERVAL_MS = 10 * 60 * 1000;
/** Visibility/focus/online events can fire in bursts; one check per window is enough. */
export const BUILD_CHECK_MIN_GAP_MS = 30 * 1000;

const SHA_RE = /^[0-9a-f]{40}$/;

export interface BuildUpdateState {
  /** A build other than the running one is live. */
  available: boolean;
  /** The user closed the banner for this live build. */
  dismissed: boolean;
  /** The live SHA, once seen. */
  liveSha: string | null;
}

let state: BuildUpdateState = { available: false, dismissed: false, liveSha: null };
const listeners = new Set<() => void>();

function set(next: BuildUpdateState): void {
  state = next;
  for (const listener of [...listeners]) listener();
}

export function getBuildUpdateState(): BuildUpdateState {
  return state;
}

export function subscribeBuildUpdate(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function dismissBuildUpdate(): void {
  if (state.available && !state.dismissed) set({ ...state, dismissed: true });
}

/** Test seam. */
export function resetBuildUpdateForTest(): void {
  state = { available: false, dismissed: false, liveSha: null };
  lastCheckAt = 0;
  listeners.clear();
}

/** The commit this page was built from, or null (dev server, a build without git, a hand-edited page). */
export function runningBuildSha(doc: Pick<Document, 'querySelector'> = document): string | null {
  const content = doc.querySelector(`meta[name="${BUILD_META_NAME}"]`)?.getAttribute('content');
  if (!content) return null;
  const sha = content.replace(/-dirty$/, '');
  return SHA_RE.test(sha) ? sha : null;
}

/** True when `live` is a real commit and not the one running. Anything unreadable is "no update". */
export function isNewerBuild(running: string | null, live: unknown): boolean {
  return running !== null && typeof live === 'string' && SHA_RE.test(live) && live !== running;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Pick<Response, 'ok' | 'json'>>;

/** The SHA `version.json` reports right now, or null when the site cannot be read (offline, blocked, a 404). */
export async function fetchLiveBuildSha(fetchImpl: FetchLike = (i, init) => fetch(i, init)): Promise<string | null> {
  try {
    // `no-store` + a cache-buster: this answer must come from the server, not an HTTP or service-worker cache.
    const res = await fetchImpl(`${withBase('version.json')}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    const sha = (body as { sha?: unknown } | null)?.sha;
    return typeof sha === 'string' ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Ask the browser to check `sw.js` now. A no-op without service workers, and without an active worker (a first
 * visit has nothing to replace); never throws (offline, a 404, a redundant worker).
 */
export async function requestServiceWorkerUpdate(): Promise<void> {
  try {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration?.active) return;
    await registration.update();
  } catch {
    // The page works without it; the browser retries on its own schedule.
  }
}

let lastCheckAt = 0;

export interface CheckOptions {
  /** Skip the minimum gap between checks (a failed chunk, a service-worker takeover). */
  force?: boolean;
  fetchImpl?: FetchLike;
  now?: () => number;
  running?: string | null;
}

/** Compare the live build with the running one; raises the update flag when they differ. */
export async function checkForNewBuild(options: CheckOptions = {}): Promise<boolean> {
  const now = (options.now ?? Date.now)();
  if (!options.force && now - lastCheckAt < BUILD_CHECK_MIN_GAP_MS) return state.available;
  lastCheckAt = now;
  const running = options.running !== undefined ? options.running : typeof document === 'undefined' ? null : runningBuildSha();
  const live = await fetchLiveBuildSha(options.fetchImpl);
  if (isNewerBuild(running, live)) {
    // A different live build than the one the user already dismissed brings the banner back.
    set({ available: true, dismissed: state.liveSha === live && state.dismissed, liveSha: live });
    void requestServiceWorkerUpdate();
    return true;
  }
  return state.available;
}

/**
 * Chunk-load failures: a dynamic `import()` that 404s or is blocked. Vite emits `vite:preloadError`
 * for its preload wrapper; the rest surface as rejections the boundaries catch. All we do here is ask
 * the server whether a newer build explains it — if the site is simply offline, `version.json` fails
 * too and nothing is claimed.
 */
const CHUNK_ERROR_RE =
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|Failed to load module script|ChunkLoadError|Loading chunk [\w-]+ failed/i;

export function isChunkLoadError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : typeof error === 'string' ? error : '';
  return CHUNK_ERROR_RE.test(text);
}

export interface BuildUpdateWatcherOptions {
  intervalMs?: number;
  target?: Window;
}

/** Start watching. Returns the uninstall. Production only (the caller decides). */
export function installBuildUpdateWatcher(options: BuildUpdateWatcherOptions = {}): () => void {
  const target = options.target ?? window;
  const doc = target.document;
  const check = () => {
    void checkForNewBuild();
  };
  const onVisible = () => {
    if (doc.visibilityState === 'visible') check();
  };
  const onPreloadError = () => {
    void checkForNewBuild({ force: true });
  };
  const onRejection = (event: Event) => {
    if (isChunkLoadError((event as PromiseRejectionEvent).reason)) void checkForNewBuild({ force: true });
  };
  const onServiceWorkerMessage = (event: MessageEvent) => {
    if ((event.data as { type?: unknown } | null)?.type === 'xasm-sw-activated') void checkForNewBuild({ force: true });
  };

  doc.addEventListener('visibilitychange', onVisible);
  target.addEventListener('online', check);
  target.addEventListener('vite:preloadError', onPreloadError);
  target.addEventListener('unhandledrejection', onRejection);
  target.navigator.serviceWorker?.addEventListener('message', onServiceWorkerMessage);
  const timer = target.setInterval(check, options.intervalMs ?? BUILD_CHECK_INTERVAL_MS);

  return () => {
    doc.removeEventListener('visibilitychange', onVisible);
    target.removeEventListener('online', check);
    target.removeEventListener('vite:preloadError', onPreloadError);
    target.removeEventListener('unhandledrejection', onRejection);
    target.navigator.serviceWorker?.removeEventListener('message', onServiceWorkerMessage);
    target.clearInterval(timer);
  };
}
