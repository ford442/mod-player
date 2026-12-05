import { usePlayerEngine } from '../hooks/usePlayerEngine';
import { usePlayerActions } from '../hooks/usePlayerView';

const BTN =
  'min-h-[44px] min-w-[44px] rounded border border-gray-400 bg-gray-800 px-4 py-2 text-sm font-semibold text-gray-50 hover:bg-gray-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 disabled:opacity-40';

/**
 * Play / Pause / Stop with no dependencies beyond the engine: what the transport boundary shows when
 * the full TransportBar fails to render, so audio stays controllable (#564). It reads the same
 * engine snapshot and sends the same commands as the real bar.
 */
export function MinimalTransport() {
  const isPlaying = usePlayerEngine((s) => s.isPlaying);
  const isPaused = usePlayerEngine((s) => s.isPaused);
  const isModuleLoaded = usePlayerEngine((s) => s.isModuleLoaded);
  const { play, pause, stopMusic } = usePlayerActions();

  return (
    <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="Playback controls (safe mode)" data-testid="minimal-transport">
      <button type="button" className={BTN} disabled={!isModuleLoaded || isPlaying} onClick={play} data-action="play">
        {isPaused ? 'Resume' : 'Play'}
      </button>
      <button type="button" className={BTN} disabled={!isPlaying} onClick={pause} data-action="pause">
        Pause
      </button>
      <button type="button" className={BTN} disabled={!isPlaying && !isPaused} onClick={() => stopMusic(false)} data-action="stop">
        Stop
      </button>
    </div>
  );
}
