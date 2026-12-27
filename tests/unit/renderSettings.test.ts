/** #586 — one RenderSettings value: derivation, WebGL context attributes, store ownership. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deriveRenderSettings,
  effectivePixelRatio,
  type RenderSettingsInput,
} from '../../src/renderers/renderSettings';
import { nextCanvasGeneration, type CanvasGeneration } from '../../src/renderers/webgl2/useWebGLCanvasGeneration';
import { BLOOM_PRESETS, DEFAULT_BLOOM_PRESET, NIGHT_PRESETS } from '../../types/bloomPresets';
import { getLiteRecommendedShader } from '../../utils/shaderRegistry';
import { adapterRequestLadder, powerPreferenceForMode } from '../../utils/webgpuDevice';

const HYBRID = 'patternv0.40.wgsl';
const NIGHT = 'patternv0.35_bloom.wgsl';

const input = (over: Partial<RenderSettingsInput> = {}): RenderSettingsInput => ({
  backend: 'webgpu', storedShader: HYBRID, liteMode: false, isDarkMode: true, chassisDark: false,
  reactiveMode: true, stepsLength: 64, bloomPreset: DEFAULT_BLOOM_PRESET, colorPalette: 1, cvdPalette: 0,
  paletteMode: 0, nightModeEnabled: false, nightModePreset: 'midnight', crtEnabled: false,
  reducedMotion: false, highContrast: false, readback: false, ...over,
});
const derive = (over: Partial<RenderSettingsInput> = {}) => deriveRenderSettings(input(over));

describe('deriveRenderSettings', () => {
  it('the backend changes nothing the renderers draw from', () => {
    const [gpu, gl, html] = (['webgpu', 'webgl2', 'html'] as const).map((backend) => derive({ backend, stepsLength: 128 }));
    for (const other of [gl!, html!]) {
      expect(other).toEqual({ ...gpu!, backend: other.backend, overlayActive: false });
    }
    expect(gpu!.overlayActive).toBe(true);
  });

  it('lite mode: a lite shader, no overlay, no bloom, DPR capped at 1', () => {
    expect(derive({ liteMode: true })).toMatchObject({
      shaderFile: getLiteRecommendedShader(), overlayActive: false, bloomEnabled: false, frame: { dprCap: 1 },
    });
    expect(derive()).toMatchObject({ shaderFile: HYBRID, bloomEnabled: true, frame: { dprCap: null } });
  });

  it('night mode overrides bloom and dim only on a night shader', () => {
    const night = NIGHT_PRESETS.deep;
    const on = { nightModeEnabled: true, nightModePreset: 'deep', bloomPreset: BLOOM_PRESETS[2]! } as const;
    expect(derive({ ...on, storedShader: NIGHT })).toMatchObject({
      nightModeActive: true,
      frame: { bloomIntensity: night.bloomIntensity, dimFactor: night.dimFactor, nightPreset: night.presetIndex, bloomThreshold: 0.45 },
    });
    expect(derive(on)).toMatchObject({ nightModeActive: false, frame: { bloomIntensity: 2.2, dimFactor: 0.3 } });
    expect(derive({ isDarkMode: false }).frame.dimFactor).toBe(1);
  });

  it('a colour-blind palette wins over the colour palette', () => {
    expect(derive().frame.colorPalette).toBe(1);
    expect(derive({ cvdPalette: 3 }).frame.colorPalette).toBe(3);
  });
});

describe('WebGL2 context attributes (#527)', () => {
  it('WebGPU, the WebGL2 session and the overlay agree on powerPreference in both modes', () => {
    for (const liteMode of [false, true]) {
      const { webgl } = derive({ liteMode });
      const gpu = adapterRequestLadder(powerPreferenceForMode(liteMode))[0]!.powerPreference;
      expect(gpu).toBe(liteMode ? 'low-power' : 'high-performance');
      expect(webgl.pattern.powerPreference).toBe(gpu);
      expect(webgl.overlay.powerPreference).toBe(gpu);
    }
  });

  it('names every attribute; only the pattern canvas keeps its buffer, only for readback', () => {
    const shared = { antialias: false, desynchronized: false, powerPreference: 'high-performance' };
    expect(derive().webgl).toEqual({
      pattern: { ...shared, alpha: false, premultipliedAlpha: false, preserveDrawingBuffer: false },
      overlay: { ...shared, alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: false },
    });
    const readback = derive({ readback: true }).webgl;
    expect(readback.pattern.preserveDrawingBuffer).toBe(true);
    expect(readback.overlay.preserveDrawingBuffer).toBe(false);
  });

  it('a new canvas only for changed attributes in a WebGL2 session, never for a backend swap', () => {
    const [full, lite] = [derive().webgl.pattern, derive({ liteMode: true }).webgl.pattern];
    let g: CanvasGeneration = { attributes: null, generation: 0 };
    const step = (active: boolean, attributes: WebGLContextAttributes) => (g = nextCanvasGeneration(g, active, attributes)).generation;
    expect(step(false, full)).toBe(0);
    expect(step(false, lite)).toBe(0); // WebGPU owns the canvas
    expect(step(true, lite)).toBe(0); // the swap in place
    expect(step(true, { ...lite })).toBe(0);
    expect(step(true, full)).toBe(1);
    expect(step(false, full)).toBe(1);
    expect(step(true, full)).toBe(1);
  });
});

describe('effectivePixelRatio', () => {
  it('caps, passes native through, and survives a missing ratio', () => {
    expect([effectivePixelRatio(3, null), effectivePixelRatio(3, 1), effectivePixelRatio(0, null)]).toEqual([3, 1, 1]);
  });
});

describe('renderSettingsStore', () => {
  let events: EventTarget;
  beforeEach(() => {
    events = new EventTarget();
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    });
    vi.stubGlobal('window', {
      location: { search: '?lite=0', href: 'https://p.example/', origin: 'https://p.example', pathname: '/' },
      localStorage,
      matchMedia: () => ({ matches: false }),
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
    });
    vi.stubGlobal('StorageEvent', class extends Event {});
    vi.resetModules();
    return () => vi.unstubAllGlobals();
  });

  it('follows the preference stores and keeps settings across runtime backend toggles', async () => {
    const { getRenderSettings } = await import('../../store/renderSettingsStore');
    const { useShaderPrefsStore } = await import('../../store/shaderPrefsStore');
    const { usePlayerUiStore } = await import('../../store/playerUiStore');
    const { setRendererOverride, activateWebGL2FromFailureCard } = await import('../../src/renderers/rendererSelection');
    const prefs = useShaderPrefsStore.getState();
    prefs.selectShader(HYBRID);
    prefs.setStepsLength(128);
    prefs.setBloomPreset(BLOOM_PRESETS[2]!);
    prefs.setCrtEnabled(true);
    const before = getRenderSettings();
    expect(before).toMatchObject({ backend: 'webgpu', shaderFile: HYBRID, crtEnabled: true, frame: { stepsLength: 128, bloomIntensity: 2.2 } });

    usePlayerUiStore.getState().setCheatsheetOpen(true); // nothing the renderers use
    expect(getRenderSettings()).toBe(before);

    setRendererOverride('html');
    expect(getRenderSettings()).toEqual({ ...before, backend: 'html', overlayActive: false });
    setRendererOverride('webgpu');
    expect(getRenderSettings()).toEqual(before);
    activateWebGL2FromFailureCard('no-adapter');
    expect(getRenderSettings()).toEqual({ ...before, backend: 'webgl2', overlayActive: false });

    usePlayerUiStore.getState().setLiteMode(true);
    expect(getRenderSettings()).toMatchObject({ liteMode: true, webgl: { pattern: { powerPreference: 'low-power' } } });
  });
});

describe('one source of truth (source guards)', () => {
  const read = (rel: string) => readFileSync(join(__dirname, '../..', rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');

  it('PatternDisplay takes no render setting as a prop, and neither renderer reads storage or the URL', () => {
    const display = read('components/PatternDisplay.tsx');
    const props = display.slice(display.indexOf('interface PatternDisplayProps'), display.indexOf('export const PatternDisplay'));
    const settings = [...Object.keys(derive()), ...Object.keys(derive().frame)];
    for (const name of settings) expect(props).not.toMatch(new RegExp(`\\b${name}\\?:`));
    for (const rel of [
      'components/PatternDisplay.tsx', 'hooks/useWebGPURender.ts', 'hooks/useWebGLOverlay.ts',
      'src/renderers/webgl2/WebGL2PatternRenderer.ts', 'src/renderers/webgl2/useWebGL2PatternRender.ts',
      'src/renderers/webgpu/WebGPURenderer.ts', 'src/renderers/webgpu/frameDraw.ts',
      'src/renderers/hooks/usePatternBloom.ts', 'src/renderers/hooks/usePatternCanvasMetrics.ts',
    ]) {
      expect(read(rel)).not.toMatch(/localStorage|URLSearchParams|location\.search|wantsDrawingBufferReadback/);
    }
    for (const rel of ['hooks/useWebGLOverlay.ts', 'src/renderers/webgl2/WebGL2PatternRenderer.ts']) {
      expect(read(rel)).not.toMatch(/getContext\('webgl2',\s*\{/); // no attribute literal of its own
    }
  });
});
