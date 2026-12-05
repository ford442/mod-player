import { useEffect } from 'react';
import { installBuildUpdateWatcher, requestServiceWorkerUpdate } from '../utils/buildUpdate';

/**
 * Register the PWA service worker and start watching for a newer build (production builds only).
 * The watcher does not need the worker: a browser without service workers still has to learn that
 * the tab it left open is out of date.
 */
export function usePwaRegistration(): void {
  useEffect(() => {
    // Only in production builds
    if (!import.meta.env.PROD) return;

    const stopWatching = installBuildUpdateWatcher();
    if (!('serviceWorker' in navigator)) return stopWatching;

    // Detect actual base path from current location for subdirectory deployments
    const pathSegments = window.location.pathname.split('/').filter(Boolean);
    const detectedBase = pathSegments.length > 0 ? `/${pathSegments[0]}/` : '/';
    const baseUrl = import.meta.env.BASE_URL !== '/' ? import.meta.env.BASE_URL : detectedBase;

    // Ensure consistent trailing slash for URL construction
    const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    const swUrl = `${normalizedBase}sw.js`;
    const scope = normalizedBase;

    // updateViaCache 'none': the update check for sw.js (and anything it imports) never reads the HTTP
    // cache, so a host that sends a long max-age on sw.js cannot delay a new worker (#564).
    navigator.serviceWorker.register(swUrl, { scope, updateViaCache: 'none' }).catch((err) => {
      console.error('[PWA] Service Worker registration failed:', err, `(url: ${swUrl})`);
    });
    // register() with an unchanged URL does not re-fetch sw.js, and the browser only checks on its own once a day
    // after a navigation: a returning visitor would keep the old worker (and its cache generation) after a deploy.
    // So ask once per page load. Not chained on register(): in Chromium that promise stayed pending for 30 s+ on a
    // page that started playback right after loading (redeploy smoke), while update() itself worked at once.
    void requestServiceWorkerUpdate();
    return stopWatching;
  }, []);
}
