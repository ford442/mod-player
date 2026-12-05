import { isChunkLoadError } from './buildUpdate';
import type { BoundaryKind } from './renderFaultInjection';

export interface BoundaryCopy {
  title: string;
  body: string;
  /** The primary action is a page reload (the whole app, or a stale build, is the problem). */
  reloadFirst: boolean;
  /**
   * Whether "Try again" can work. A failed `React.lazy` import is cached as rejected for the life of
   * the page (and the browser's module map remembers the failed URL), so retrying a chunk-load error
   * would fail instantly again: offering it would be a button that cannot work. Reload is the fix.
   */
  canRetry: boolean;
}

/** User-facing wording: what broke, what still works, and what to do next. No console talk. */
export function boundaryCopy(kind: BoundaryKind, label: string, error: Error): BoundaryCopy {
  if (isChunkLoadError(error)) {
    return {
      title: `${label} couldn't be loaded`,
      body: 'This page may be out of date: a newer version of the app was probably published after it opened. Reload to get the new version. Music that is playing keeps playing until you do.',
      reloadFirst: true,
      canRetry: false,
    };
  }
  switch (kind) {
    case 'root':
      return {
        title: 'The player ran into a problem',
        body: 'Something went wrong and the player had to stop. Reload to start it again. Copying the diagnostics first lets you include them in a bug report.',
        reloadFirst: true,
        canRetry: true,
      };
    case 'visualizer':
      return {
        title: 'The visualizer stopped',
        body: 'The picture crashed, but the audio is unaffected and the playback controls below still work. Try again, or reload the page.',
        reloadFirst: false,
        canRetry: true,
      };
    case 'transport':
      return {
        title: 'Transport controls are in safe mode',
        body: 'The full controls failed to draw. Play, pause and stop below still work.',
        reloadFirst: false,
        canRetry: true,
      };
    case 'lazy':
      return {
        title: `${label} couldn't be shown`,
        body: 'This part of the player failed to start. The rest of the player is unaffected. Try again, or reload the page.',
        reloadFirst: false,
        canRetry: true,
      };
    case 'panel':
      return {
        title: `${label} couldn't be shown`,
        body: 'This panel hit a problem. The rest of the player keeps working. Try again, or reload the page.',
        reloadFirst: false,
        canRetry: true,
      };
  }
}

/** True when the two lists differ (length or any entry, by `Object.is`). Drives ErrorBoundary's `resetKeys`. */
export function resetKeysChanged(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length !== right.length || left.some((value, i) => !Object.is(value, right[i]));
}
