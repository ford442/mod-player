import { useBuildUpdate } from '../hooks/useBuildUpdate';
import { dismissBuildUpdate } from '../utils/buildUpdate';
import { usePlayerEngine } from '../hooks/usePlayerEngine';

/**
 * "A new version is available" (#564). Shown when `version.json` names a different build than the one
 * this tab runs (utils/buildUpdate.ts). A tab that stayed open across a deploy otherwise keeps old code
 * (and loses lazy chunks the server no longer has); Reload is a normal reload, not a hard refresh,
 * because index.html is served `no-cache`. It never reloads on its own, so playback is never cut.
 */
export function UpdateBanner() {
  const { available, dismissed } = useBuildUpdate();
  const isPlaying = usePlayerEngine((s) => s.isPlaying);
  if (!available || dismissed) return null;

  return (
    <div
      role="status"
      data-testid="update-banner"
      className="fixed inset-x-2 bottom-2 z-50 mx-auto flex max-w-xl flex-wrap items-center gap-2 rounded-lg border border-cyan-400/60 bg-gray-900/95 p-3 text-sm text-gray-50 shadow-lg"
    >
      <span className="min-w-0 flex-1">
        A new version is available.{isPlaying ? ' Reloading will stop the music.' : ''}
      </span>
      <button
        type="button"
        className="min-h-[44px] min-w-[44px] rounded border border-cyan-300 bg-cyan-700 px-3 py-2 font-medium hover:bg-cyan-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-200"
        onClick={() => window.location.reload()}
      >
        Reload
      </button>
      <button
        type="button"
        className="min-h-[44px] min-w-[44px] rounded border border-gray-500 px-3 py-2 hover:bg-gray-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-200"
        onClick={dismissBuildUpdate}
      >
        Later
      </button>
    </div>
  );
}
