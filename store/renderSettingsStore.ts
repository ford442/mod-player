/**
 * Owner of the live `RenderSettings` value (#586, src/renderers/renderSettings.ts).
 *
 * Derived, never written by hand: change a preference in `shaderPrefsStore` / `playerUiStore`, or
 * the backend through `src/renderers/rendererSelection.ts`, and the value follows. It keeps its
 * identity while nothing in it changed, so `useRenderSettings()` re-renders only for real changes.
 */
import { create } from 'zustand';
import { LIGHT_THEMES } from '../appConfig';
import {
  deriveRenderSettings,
  sameRenderSettings,
  type RenderSettings,
} from '../src/renderers/renderSettings';
import { resolvePatternRenderer, subscribeRendererPreference } from '../src/renderers/rendererSelection';
import type { PatternRendererBackend } from '../src/renderers/types';
import { wantsDrawingBufferReadback } from '../utils/webglContext';
import { usePlayerUiStore } from './playerUiStore';
import { useShaderPrefsStore } from './shaderPrefsStore';

function readSettings(backend: PatternRendererBackend): RenderSettings {
  const ui = usePlayerUiStore.getState();
  const prefs = useShaderPrefsStore.getState();
  return deriveRenderSettings({
    backend,
    storedShader: prefs.storedShader,
    liteMode: ui.liteMode,
    isDarkMode: !LIGHT_THEMES.has(ui.theme),
    chassisDark: ui.chassisDark,
    reactiveMode: ui.reactiveMode,
    stepsLength: prefs.stepsLength,
    bloomPreset: prefs.bloomPreset,
    colorPalette: prefs.colorPalette,
    cvdPalette: prefs.cvdPalette,
    paletteMode: prefs.paletteMode,
    nightModeEnabled: prefs.nightModeEnabled,
    nightModePreset: prefs.nightModePreset,
    crtEnabled: prefs.crtEnabled,
    reducedMotion: prefs.reducedMotion,
    highContrast: prefs.highContrast,
    readback: wantsDrawingBufferReadback(),
  });
}

const useRenderSettingsStore = create<{ settings: RenderSettings }>(() => ({
  settings: readSettings(resolvePatternRenderer()),
}));

function update(backend: PatternRendererBackend = getRenderSettings().backend): void {
  const next = readSettings(backend);
  if (!sameRenderSettings(next, getRenderSettings())) useRenderSettingsStore.setState({ settings: next });
}

export function getRenderSettings(): RenderSettings {
  return useRenderSettingsStore.getState().settings;
}

export function useRenderSettings(): RenderSettings {
  return useRenderSettingsStore((s) => s.settings);
}

/** Re-read the backend choice: `window.DEBUG_RENDERER` set from devtools raises no event. */
export function refreshRendererBackend(): void {
  update(resolvePatternRenderer());
}

usePlayerUiStore.subscribe(() => update());
useShaderPrefsStore.subscribe(() => update());
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  subscribeRendererPreference((backend) => update(backend));
}
