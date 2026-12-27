/**
 * The one *visual* render-settings value (#586). Every pattern renderer — WebGPU, the hybrid WebGL
 * overlay and the opt-in WebGL2 session — draws from the same `RenderSettings`, so the backends
 * cannot disagree about display steps, bloom, the DPR cap or which shader is on screen.
 *
 * `store/renderSettingsStore.ts` owns the live value; this module is the pure derivation. User
 * choices are edited (and persisted) through `shaderPrefsStore` / `playerUiStore`, never here.
 *
 * Not the audio render parameters #526 calls "render settings" (interpolation, stereo separation).
 * Not the WebGPU swapchain either: its format depends on the adapter and on the display's dynamic
 * range at runtime (`resolveCanvasOutput` in utils/webgpuDevice.ts), and `alphaMode` is a constant.
 * Only the inputs of that decision, `shaderFile` and `liteMode`, come from here.
 */
import type { PatternRendererBackend } from './types';
import { NIGHT_PRESETS, type BloomPreset, type NightPreset } from '../../types/bloomPresets';
import type { DisplaySteps } from '../../utils/displaySteps';
import { getLiteRecommendedShader } from '../../utils/shaderRegistry';
import { isLiteRecommendedShader, usesNightModeBezel, WEBGL_HYBRID_SHADERS } from '../../utils/shaderVersion';
import { resolveWebGLContextAttributes } from '../../utils/webglContext';
import { powerPreferenceForMode } from '../../utils/webgpuDevice';

/** What the settings are derived from: the user's choices, plus the resolved backend. */
export interface RenderSettingsInput {
  backend: PatternRendererBackend;
  /** The shader the user picked; lite mode may show another one. */
  storedShader: string;
  liteMode: boolean;
  isDarkMode: boolean;
  chassisDark: boolean;
  reactiveMode: boolean;
  stepsLength: DisplaySteps;
  bloomPreset: BloomPreset;
  colorPalette: number;
  cvdPalette: number;
  paletteMode: number;
  nightModeEnabled: boolean;
  nightModePreset: NightPreset;
  crtEnabled: boolean;
  reducedMotion: boolean;
  highContrast: boolean;
  /** `wantsDrawingBufferReadback()`: automation or `?debug=readback`. */
  readback: boolean;
}

/** The settings that go to the renderers with every frame (a subset of `WebGPURenderParams`). */
export interface FrameSettings {
  stepsLength: DisplaySteps;
  bloomIntensity: number;
  bloomThreshold: number;
  dimFactor: number;
  colorPalette: number;
  paletteMode: number;
  chassisDark: boolean;
  nightPreset: number;
  vignetteStrength: number;
  filmGrain: number;
  invertMix: number;
  reactiveMode: boolean;
  reducedMotion: boolean;
  highContrast: boolean;
  /** Highest device-pixel ratio rendered at; null = native (the canvas is capped by pixel count). */
  dprCap: number | null;
}

export interface RenderSettings {
  backend: PatternRendererBackend;
  /** The shader on screen. Its layout is `resolveShaderMeta(shaderFile)`. */
  shaderFile: string;
  liteMode: boolean;
  /** The hybrid WebGL lens-cap overlay draws over the WebGPU canvas. */
  overlayActive: boolean;
  bloomEnabled: boolean;
  nightModeActive: boolean;
  crtEnabled: boolean;
  frame: FrameSettings;
  /**
   * Creation attributes of the two WebGL2 contexts. Fixed for the life of a canvas: a restored
   * context comes back with the attributes it was created with, so a change needs a new `<canvas>`
   * (`useWebGLCanvasGeneration`).
   */
  webgl: { pattern: WebGLContextAttributes; overlay: WebGLContextAttributes };
}

export function deriveRenderSettings(input: RenderSettingsInput): RenderSettings {
  const { backend, storedShader, liteMode } = input;
  const shaderFile =
    liteMode && !isLiteRecommendedShader(storedShader) ? getLiteRecommendedShader() : storedShader;
  const night = NIGHT_PRESETS[input.nightModePreset];
  const nightModeActive = input.nightModeEnabled && usesNightModeBezel(storedShader);
  const powerPreference = powerPreferenceForMode(liteMode);
  return {
    backend,
    shaderFile,
    liteMode,
    overlayActive: backend === 'webgpu' && !liteMode && WEBGL_HYBRID_SHADERS.has(shaderFile),
    bloomEnabled: !liteMode,
    nightModeActive,
    crtEnabled: input.crtEnabled,
    frame: {
      stepsLength: input.stepsLength,
      bloomIntensity: nightModeActive ? night.bloomIntensity : input.bloomPreset.intensity,
      bloomThreshold: input.bloomPreset.threshold,
      dimFactor: nightModeActive ? night.dimFactor : input.isDarkMode ? 0.3 : 1.0,
      colorPalette: input.cvdPalette > 0 ? input.cvdPalette : input.colorPalette,
      paletteMode: input.paletteMode,
      chassisDark: input.chassisDark,
      nightPreset: input.nightModeEnabled ? night.presetIndex : 0,
      vignetteStrength: night.vignetteStrength,
      filmGrain: night.filmGrain,
      invertMix: night.invertMix,
      reactiveMode: input.reactiveMode,
      reducedMotion: input.reducedMotion,
      highContrast: input.highContrast,
      dprCap: liteMode ? 1 : null,
    },
    webgl: {
      pattern: resolveWebGLContextAttributes('pattern', { powerPreference, readback: input.readback }),
      overlay: resolveWebGLContextAttributes('overlay', { powerPreference, readback: input.readback }),
    },
  };
}

/** Value equality — plain data, compared only when a preference changes. */
export function sameRenderSettings(a: RenderSettings, b: RenderSettings): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The ratio a canvas is rendered at under `dprCap`. */
export function effectivePixelRatio(devicePixelRatio: number, dprCap: number | null): number {
  const ratio = devicePixelRatio > 0 ? devicePixelRatio : 1;
  return dprCap === null ? ratio : Math.min(ratio, dprCap);
}
