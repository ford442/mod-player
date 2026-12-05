/**
 * AudioWorklet asset URLs and pre-flight probes (#492: moved out of the old `hooks/useWorkletLoader.ts`,
 * whose retrying `loadWorklet` hook had no caller, so the engine core has no React dependency).
 */
import { detectRuntimeBase, withBase } from '../../src/lib/paths';
import workletVersionData from '../../audio-worklet/js/worklet-version.generated.json';
import { createLogger } from '../../utils/log';

const log = createLogger('WorkletLoader');

export { withBase };

/**
 * The JS worklet URL with proper base path handling for Vite deployments (BASE_URL, subdirectory
 * hosting).
 *
 * Cache-busting: AudioWorklet modules are cached extremely aggressively by browsers. A version
 * query parameter forces a fresh load after deploys.
 */
export const getWorkletUrl = (): string => {
  const base = detectRuntimeBase();
  // Cache-bust with a content hash of the compiled processor (written by
  // scripts/build-js-worklet.mjs to worklet-version.generated.json) instead
  // of a hand-maintained version counter — it changes exactly when the
  // generated openmpt-worklet.js changes, no manual bump required.
  const WORKLET_VERSION = workletVersionData.version;
  return `${base}worklets/openmpt-worklet.js?v=${WORKLET_VERSION}`;
};

/** Absolute URL for the worklet (useful for cross-origin scenarios). */
export const getAbsoluteWorkletUrl = (): string => {
  return new URL(getWorkletUrl(), window.location.href).toString();
};

/** The AudioWorklet API exists in this browser. */
export const isAudioWorkletSupported = (): boolean => {
  return typeof window !== 'undefined' &&
         'AudioContext' in window &&
         'audioWorklet' in AudioContext.prototype;
};

/** Attempts before a probe that keeps failing at the network level is let through (see verifyWorkletFile). */
export const WORKLET_PROBE_ATTEMPTS = 3;
const WORKLET_PROBE_RETRY_MS = 400;

/**
 * Pre-flight: the compiled worklet answers a HEAD request (a missing deploy fails fast, with a reason).
 *
 * Only a definitive answer fails it: a 4xx other than 408 / 429 (the file is not there, or is refused). A request
 * that fails for any other reason — an aborted fetch while a new service worker takes over, a reset connection, a
 * 5xx, a throttling 429 — says nothing about the deploy, so it is retried, and if it keeps failing the engine is
 * let through ("unverified") to load the worklet for real, where a genuine problem gets its own error. It used to
 * return false for any failure, and the caller read that as "worklet file not found, check deployment", turning
 * AudioWorklet off for the session after one dropped request (#564: CI's returning-browser visit saw the probe
 * aborted during an upgrade).
 */
export async function verifyWorkletFile(
  fetchFn: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<boolean> {
  const workletUrl = getWorkletUrl();
  log.log('Verifying worklet file accessibility...');
  for (let attempt = 1; attempt <= WORKLET_PROBE_ATTEMPTS; attempt++) {
    try {
      const response = await fetchFn(workletUrl, { method: 'HEAD' });
      if (response.ok) {
        log.log('✅ Worklet file is accessible');
        return true;
      }
      const definitive = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
      if (definitive) {
        log.error(`❌ Worklet file returned status ${response.status}`);
        return false;
      }
      log.warn(`Worklet file probe answered ${response.status} (attempt ${attempt}/${WORKLET_PROBE_ATTEMPTS})`);
    } catch (error) {
      log.warn(`Worklet file probe failed (attempt ${attempt}/${WORKLET_PROBE_ATTEMPTS}):`, error);
    }
    if (attempt < WORKLET_PROBE_ATTEMPTS) await sleep(WORKLET_PROBE_RETRY_MS * attempt);
  }
  log.warn('Could not verify the worklet file; loading it anyway (a real problem will be reported by the load itself)');
  return true;
}
