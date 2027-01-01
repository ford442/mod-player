/** Per-song memory on the song fingerprint (#511): SongSession store, shader restore, legacy migration. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computeModuleHash } from '../../appConfig';

const xm = (title: string, body: number) => {
  const bytes = new Uint8Array(400).fill(body);
  bytes.set(new TextEncoder().encode(`Extended Module: ${title}`), 0);
  return bytes;
};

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

async function loadApp() {
  vi.resetModules();
  const session = await import('../../utils/songSession');
  const memoryStore = session.createMemorySongSessionStore();
  session.setSongSessionStore(memoryStore);
  const identity = await import('../../utils/songIdentity');
  const { useShaderPrefsStore } = await import('../../store/shaderPrefsStore');
  const { AVAILABLE_SHADERS } = await import('../../appConfig');
  /** Load a song and wait until its shader restore (async, IndexedDB-shaped) has settled. */
  const load = async (bytes: Uint8Array) => {
    await identity.publishSongBytes(bytes);
    await new Promise((r) => setTimeout(r, 0));
  };
  return { session, memoryStore, identity, store: useShaderPrefsStore, shaders: AVAILABLE_SHADERS.map((s) => s.id), load };
}

describe('SongSession store (#511)', () => {
  it('memory adapter: get / put / subscribe, records are copies', async () => {
    const { createMemorySongSessionStore, emptySongSession } = await import('../../utils/songSession');
    const s = createMemorySongSessionStore();
    const seen: string[] = [];
    const off = s.subscribe((r) => seen.push(r.fingerprint));
    expect(await s.get('sha256:a')).toBeNull();
    const rec = { ...emptySongSession('sha256:a'), shader: 'x.wgsl' };
    await s.put(rec);
    rec.shader = 'mutated';
    expect((await s.get('sha256:a'))?.shader).toBe('x.wgsl');
    off();
    await s.put(emptySongSession('sha256:b'));
    expect(seen).toEqual(['sha256:a']);
  });

  it('serialised patches keep each other\'s fields; lastPosition is recorded', async () => {
    const m = await import('../../utils/songSession');
    m.setSongSessionStore(m.createMemorySongSessionStore());
    await Promise.all([
      m.updateSongSession('fp', { shader: 's.wgsl' }),
      m.recordSongPosition('fp', { order: 3, row: 12, seconds: 41.5 }),
    ]);
    expect(await m.readSongSession('fp')).toEqual({
      fingerprint: 'fp',
      shader: 's.wgsl',
      lastPosition: { order: 3, row: 12, seconds: 41.5 },
      legacyShaderMigrated: false,
    });
  });
});

describe('shader memory on the fingerprint (#511)', () => {
  let ls: Map<string, string>;
  beforeEach(() => {
    ls = installBrowserStubs();
  });

  it('two XMs with the same 16-byte prefix restore two different shaders', async () => {
    const a = xm('Song A', 1);
    const b = xm('Song B', 2);
    expect(computeModuleHash(a)).toBe(computeModuleHash(b)); // the fixture collides on the old key
    const { store, shaders, load } = await loadApp();
    const [s1, s2] = [shaders[1]!, shaders[2]!];

    await load(a);
    store.getState().selectShader(s1);
    await load(b);
    store.getState().selectShader(s2);
    await load(a);
    expect(store.getState().storedShader).toBe(s1);
    await load(b);
    expect(store.getState().storedShader).toBe(s2);
    expect([...ls.keys()].some((k) => k.startsWith('xasm1_module_shader_'))).toBe(false); // no per-song localStorage key
  });

  it('a legacy key migrates once; a later load does not clobber the fingerprint entry', async () => {
    const a = xm('Song A', 1);
    const { store, shaders, load, session, identity } = await loadApp();
    const [legacy, picked] = [shaders[3]!, shaders[4]!];
    ls.set(`xasm1_module_shader_${computeModuleHash(a)}`, legacy);

    await load(a);
    expect(store.getState().storedShader).toBe(legacy);
    const fp = identity.getSongFingerprint()!;
    expect((await session.readSongSession(fp))?.legacyShaderMigrated).toBe(true);

    store.getState().selectShader(picked);
    await load(xm('other', 9));
    await load(a);
    expect(store.getState().storedShader).toBe(picked);
    expect((await session.readSongSession(fp))?.shader).toBe(picked);
  });

  it('an existing fingerprint shader wins over a legacy entry', async () => {
    const a = xm('Song A', 1);
    const { store, shaders, load, session } = await loadApp();
    const { computeSongFingerprint } = await import('../../utils/songFingerprint');
    const fp = await computeSongFingerprint(a);
    await session.updateSongSession(fp, { shader: shaders[5]! });
    ls.set(`xasm1_module_shader_${computeModuleHash(a)}`, shaders[3]!);
    await load(a);
    expect(store.getState().storedShader).toBe(shaders[5]);
  });

  it('a shader shared by link is not overridden by the song restore', async () => {
    const a = xm('Song A', 1);
    const { store, shaders, load } = await loadApp();
    await load(a);
    store.getState().selectShader(shaders[1]!);
    await load(xm('x', 7));
    store.getState().selectShader(shaders[2]!);
    store.getState().markSkipModuleShaderRestore();
    await load(a);
    expect(store.getState().storedShader).toBe(shaders[2]);
  });

  it('legacyModuleKey matches computeModuleHash (migration reads the right key)', async () => {
    const { legacyModuleKey } = await import('../../utils/songIdentity');
    const a = xm('Song A', 1);
    expect(legacyModuleKey(a)).toBe(computeModuleHash(a));
  });
});

describe('the rest of the look on the fingerprint (#586)', () => {
  let ls: Map<string, string>;
  beforeEach(() => {
    ls = installBrowserStubs();
  });

  it('display steps, bloom, night mode and CRT come back with the song, in the one record', async () => {
    const [a, b] = [xm('Song A', 1), xm('Song B', 2)];
    const { store, load, session, identity } = await loadApp();
    const { BLOOM_PRESETS } = await import('../../types/bloomPresets');
    const look = () => {
      const { stepsLength, bloomPreset, nightModeEnabled, nightModePreset, crtEnabled } = store.getState();
      return [stepsLength, bloomPreset.name, nightModeEnabled, nightModePreset, crtEnabled];
    };
    const pick = (steps: 32 | 128, bloom: number, on: boolean, night: 'dusk' | 'deep') => {
      const s = store.getState();
      s.setStepsLength(steps);
      s.setBloomPreset(BLOOM_PRESETS[bloom]!);
      s.setNightModeEnabled(on);
      s.setNightModePreset(night);
      s.setCrtEnabled(on);
    };
    await load(a);
    pick(32, 2, true, 'dusk');
    await load(b);
    expect(look()).toEqual([32, 'Heavy', true, 'dusk', true]); // nothing saved for b: the look carries over
    pick(128, 0, false, 'deep');
    await load(a);
    expect(look()).toEqual([32, 'Heavy', true, 'dusk', true]);
    expect(ls.get('xasm1_display_steps')).toBe('32');
    await load(b);
    expect(look()).toEqual([128, 'Soft', false, 'deep', false]);
    expect(await session.readSongSession(identity.getSongFingerprint()!)).toMatchObject({ displaySteps: 128, bloomPreset: 'Soft' });
  });

  it('a pick while the song is hashing wins for that field only, and is saved', async () => {
    const a = xm('Song A', 1);
    const { store, shaders, load, session, identity } = await loadApp();
    await load(a);
    store.getState().selectShader(shaders[1]!);
    store.getState().setStepsLength(32);
    await load(xm('x', 7));
    store.getState().selectShader(shaders[2]!);
    const loading = load(a);
    store.getState().setStepsLength(256); // fingerprint is null here
    await loading;
    expect(store.getState().stepsLength).toBe(256);
    expect(store.getState().storedShader).toBe(shaders[1]);
    expect((await session.readSongSession(identity.getSongFingerprint()!))?.displaySteps).toBe(256);
  });

  it('a share link (skip mark) keeps its look; invalid stored values are ignored', async () => {
    const a = xm('Song A', 1);
    const { store, load, session, identity } = await loadApp();
    await load(a);
    const fp = identity.getSongFingerprint()!;
    store.getState().setStepsLength(32);
    await load(xm('x', 7));
    store.getState().setStepsLength(128);
    store.getState().markSkipModuleShaderRestore();
    await load(a);
    expect(store.getState().stepsLength).toBe(128);

    await session.updateSongSession(fp, { displaySteps: 48, bloomPreset: 'gone', nightModePreset: 'toString' });
    await load(xm('x', 7));
    const before = store.getState();
    await load(a);
    const after = store.getState();
    expect([after.stepsLength, after.bloomPreset, after.nightModePreset])
      .toEqual([before.stepsLength, before.bloomPreset, before.nightModePreset]);
  });
});
