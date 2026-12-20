/** Display steps persistence (utils/displaySteps.ts): default 64, saved choice, no legacy 32. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

function installBrowserStubs(): Map<string, string> {
  const store = new Map<string, string>();
  const memory = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  };
  Object.defineProperty(window, 'localStorage', { value: memory, configurable: true, writable: true });
  Object.defineProperty(window, 'dispatchEvent', { value: () => true, configurable: true, writable: true });
  Object.defineProperty(window, 'matchMedia', { value: () => ({ matches: false }), configurable: true, writable: true });
  if (typeof globalThis.StorageEvent !== 'function') {
    (globalThis as unknown as { StorageEvent: unknown }).StorageEvent = class {
      constructor(public type: string) {}
    };
  }
  return store;
}

async function loadStore() {
  vi.resetModules();
  const { useShaderPrefsStore } = await import('../../store/shaderPrefsStore');
  return useShaderPrefsStore;
}

describe('display steps preference', () => {
  let storage: Map<string, string>;
  beforeEach(() => {
    storage = installBrowserStubs();
  });

  it('defaults to 64 — and ignores the old xasm1_stepsLength, which the app forced to 32', async () => {
    storage.set('xasm1_stepsLength', '32');
    const store = await loadStore();
    expect(store.getState().stepsLength).toBe(64);
  });

  it('persists every option across a reload', async () => {
    for (const steps of [16, 32, 64, 128, 256] as const) {
      const store = await loadStore();
      store.getState().setStepsLength(steps);
      expect(storage.get('xasm1_display_steps')).toBe(String(steps));
      const reloaded = await loadStore();
      expect(reloaded.getState().stepsLength).toBe(steps);
    }
  });

  it('falls back to 64 for a corrupt stored value', async () => {
    storage.set('xasm1_display_steps', '48');
    expect((await loadStore()).getState().stepsLength).toBe(64);
    storage.set('xasm1_display_steps', '{not json');
    expect((await loadStore()).getState().stepsLength).toBe(64);
  });

  it('keeps the choice when the shader changes', async () => {
    const store = await loadStore();
    store.getState().setStepsLength(128);
    store.getState().selectShader('patternv0.21.wgsl');
    store.getState().selectShader('patternv0.30b.wgsl');
    expect(store.getState().stepsLength).toBe(128);
  });
});
