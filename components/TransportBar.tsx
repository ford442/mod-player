import { useShallow } from 'zustand/react/shallow';
import { Controls } from './Controls';
import { LiveSeekBar } from './LiveSeekBar';
import { SongMapLazy } from './SongMapLazy';
import { cn } from '../utils/cn';
import { DEMO_REMOTE_MEDIA_LIST } from '../utils/videoPatternSource';
import { FX_RACK_ENABLED, IS_PUBLIC_MODE, LIGHT_THEMES } from '../appConfig';
import { usePlayerEngine } from '../hooks/usePlayerEngine';
import { useDisplayShader, usePlayerActions } from '../hooks/usePlayerView';
import { usePlayerFeatures } from '../context/playerFeatures';
import { usePlayerUiStore } from '../store/playerUiStore';
import { useShaderPrefsStore } from '../store/shaderPrefsStore';

/** Full transport: `Controls`, `SeekBar`, and panel-visibility toggle buttons (chrome mode only). */
export function TransportBar() {
  const features = usePlayerFeatures();
  const {
    theme,
    chassisDark,
    setChassisDark,
    showChannelMeters,
    setShowChannelMeters,
    showMetadata,
    setShowMetadata,
    showInstruments,
    setShowInstruments,
    showPlaylist,
    setShowPlaylist,
    showLibraryBrowser,
    setShowLibraryBrowser,
    showLocalLibrary,
    setShowLocalLibrary,
    showFxRack,
    setShowFxRack,
    showSongMap,
    setShowSongMap,
  } = usePlayerUiStore(
    useShallow((s) => ({
      theme: s.theme,
      chassisDark: s.chassisDark,
      setChassisDark: s.setChassisDark,
      showChannelMeters: s.showChannelMeters,
      setShowChannelMeters: s.setShowChannelMeters,
      showMetadata: s.showMetadata,
      setShowMetadata: s.setShowMetadata,
      showInstruments: s.showInstruments,
      setShowInstruments: s.setShowInstruments,
      showPlaylist: s.showPlaylist,
      setShowPlaylist: s.setShowPlaylist,
      showLibraryBrowser: s.showLibraryBrowser,
      setShowLibraryBrowser: s.setShowLibraryBrowser,
      showLocalLibrary: s.showLocalLibrary,
      setShowLocalLibrary: s.setShowLocalLibrary,
      showFxRack: s.showFxRack,
      setShowFxRack: s.setShowFxRack,
      showSongMap: s.showSongMap,
      setShowSongMap: s.setShowSongMap,
    })),
    );
  const {
    bloomPreset,
    setBloomPreset,
    colorScheme,
    setColorScheme,
    nightModeEnabled,
    setNightModeEnabled,
    nightModePreset,
    setNightModePreset,
    crtEnabled,
    setCrtEnabled,
  } = useShaderPrefsStore(
    useShallow((s) => ({
      bloomPreset: s.bloomPreset,
      setBloomPreset: s.setBloomPreset,
      colorScheme: s.colorScheme,
      setColorScheme: s.setColorScheme,
      nightModeEnabled: s.nightModeEnabled,
      setNightModeEnabled: s.setNightModeEnabled,
      nightModePreset: s.nightModePreset,
      setNightModePreset: s.setNightModePreset,
      crtEnabled: s.crtEnabled,
      setCrtEnabled: s.setCrtEnabled,
    })),
    );

  const isDarkMode = !LIGHT_THEMES.has(theme);
  const showDevSurface = !IS_PUBLIC_MODE;
  const isReady = usePlayerEngine((s) => s.isReady);
  const isPlaying = usePlayerEngine((s) => s.isPlaying);
  const isPaused = usePlayerEngine((s) => s.isPaused);
  const isModuleLoaded = usePlayerEngine((s) => s.isModuleLoaded);
  const isLooping = usePlayerEngine((s) => s.isLooping);
  const volume = usePlayerEngine((s) => s.volume);
  const pan = usePlayerEngine((s) => s.pan);
  const { play, pause, stopMusic, setIsLooping, setVolume, setPan } = usePlayerActions();
  const { isNightShader } = useDisplayShader();
  const { handleMediaAdd, handleRemoteMediaSelect, handleFileSelected } = features;

  return (
    <>
      {/* Controls */}
      <Controls
        isReady={isReady}
        isPlaying={isPlaying}
        isPaused={isPaused}
        isModuleLoaded={isModuleLoaded}
        onFileSelected={handleFileSelected}
        onPlay={play}
        onPause={pause}
        onStop={() => stopMusic(false)}
        isLooping={isLooping}
        onLoopToggle={() => setIsLooping(!isLooping)}
        volume={volume}
        setVolume={setVolume}
        pan={pan}
        setPan={setPan}
        minimalSurface={IS_PUBLIC_MODE}
        {...(showDevSurface ? {
          onMediaAdd: handleMediaAdd,
          onRemoteMediaSelect: handleRemoteMediaSelect,
          remoteMediaList: DEMO_REMOTE_MEDIA_LIST,
          bloomPreset,
          onBloomPresetChange: setBloomPreset,
          colorScheme,
          onColorSchemeChange: setColorScheme,
          chassisDark,
          onToggleChassisDark: () => setChassisDark(!chassisDark),
          nightModeEnabled,
          nightModePreset,
          onNightModeToggle: () => setNightModeEnabled(!nightModeEnabled),
          onNightPresetChange: setNightModePreset,
          isNightShader,
          crtEnabled,
          onToggleCrt: () => setCrtEnabled(!crtEnabled),
        } : {})}
      />

      {/* Seek Bar */}
      {isModuleLoaded && (
        <div className="mt-4">
          <LiveSeekBar />
          {showSongMap && (
            <div className="mt-2">
              <SongMapLazy />
            </div>
          )}
        </div>
      )}

      {/* Panel Toggle Buttons */}
      <div className="mt-4 flex flex-wrap gap-2">
        {[
          { key: 'meters', label: '📊 VU Meters', state: showChannelMeters, toggle: setShowChannelMeters },
          { key: 'meta', label: 'ℹ️ Metadata', state: showMetadata, toggle: setShowMetadata },
          { key: 'songmap', label: '🗺️ Song Map', state: showSongMap, toggle: setShowSongMap },
          ...(showDevSurface ? [
            { key: 'instruments', label: '🎹 Instruments', state: showInstruments, toggle: setShowInstruments },
          ] : []),
          ...(FX_RACK_ENABLED ? [
            { key: 'fx', label: '🎛️ FX Rack', state: showFxRack, toggle: setShowFxRack },
          ] : []),
          { key: 'playlist', label: '📋 Playlist', state: showPlaylist, toggle: setShowPlaylist },
          ...(showDevSurface ? [
            { key: 'library', label: '☁️ Browse Library', state: showLibraryBrowser, toggle: setShowLibraryBrowser },
            { key: 'collection', label: '📁 Library', state: showLocalLibrary, toggle: setShowLocalLibrary },
          ] : []),
        ].map(({ key, label, state, toggle }) => (
          <button
            key={key}
            onClick={() => toggle(!state)}
            className={cn(
              'px-3 py-1 text-xs font-mono rounded-lg border transition-colors',
              state
                ? 'bg-[var(--panel-inset)] text-[var(--text-accent)] border-[var(--text-accent)]' // theme tokens: cyan-300 on the light surfaces was 1.3:1
                : isDarkMode
                  ? 'bg-gray-800 text-gray-500 border-gray-700 hover:text-gray-300'
                  : 'bg-gray-200 text-gray-500 border-gray-300 hover:text-gray-700',
            )}
          >
            {label}
          </button>
        ))}
      </div>
    </>
  );
}
