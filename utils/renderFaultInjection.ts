/**
 * Test hook for the error boundaries (#564): make one named boundary's subtree throw on render.
 *
 * Every `ErrorBoundary` renders a `RenderFaultProbe` as its first child. `injectRenderFault('visualizer')`
 * makes that probe throw, which is exactly what a real render error in the subtree does — the boundary
 * catches it, shows its recovery UI, and records a `react-error` fault. `injectRenderFault(null)` clears
 * the injection so "Try again" can succeed. The browser smoke (scripts/boundary-smoke.mjs) uses it on a
 * production build; the page console can too (`window.__injectRenderFault`).
 *
 * It lives outside `window.__TEST_HOOKS__` on purpose: those hooks belong to `App`, and the root
 * boundary unmounts `App` — the one case where the injection still has to be clearable.
 */

/** What a boundary is for; drives the wording and the actions of its fallback. */
export type BoundaryKind = 'root' | 'visualizer' | 'transport' | 'panel' | 'lazy';

type Listener = () => void;

let injected: string | null = null;
const listeners = new Set<Listener>();

export function getInjectedRenderFault(): string | null {
  return injected;
}

export function subscribeRenderFault(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Inject a render error into the boundary with this id (see `ErrorBoundary`'s `id`), or `null` to clear. */
export function injectRenderFault(id: string | null): void {
  injected = id;
  for (const listener of [...listeners]) listener();
}

if (typeof window !== 'undefined') {
  window.__injectRenderFault = injectRenderFault;
}
