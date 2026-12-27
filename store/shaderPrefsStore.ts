import { create } from 'zustand';
import {
  ALL_SHADER_IDS,
  AVAILABLE_SHADERS,
  DEFAULT_SHADER,
  IS_PUBLIC_MODE,
  IS_SHADER_DEBUG,
  PICKER_SHADER_IDS,
  PUBLIC_DEFAULT_SHADER,
} from '../appConfig';
import { usesInstrumentPalette } from '../utils/shaderVersion';
import {
  BLOOM_PRESETS,
  DEFAULT_BLOOM_PRESET,
  DEFAULT_COLOR_SCHEME,
  DEFAULT_NIGHT_PRESET,
  NIGHT_PRESETS,
  type BloomPreset,
  type ColorScheme,
  type NightPreset,
} from '../types/bloomPresets';
import { readLocalStorage, writeLocalStorage } from '../utils/localStorageIO';
import {
  DEFAULT_DISPLAY_STEPS,
  DISPLAY_STEPS_STORAGE_KEY,
  parseDisplaySteps,
  type DisplaySteps,
} from '../utils/displaySteps';
import {
  clearLegacyThumbnailStorage,
  loadShaderThumbnailRecords,
  saveShaderThumbnailRecord,
} from '../utils/shaderThumbnails';
import { getLegacyModuleKey, getSongFingerprint, subscribeSongFingerprint } from '../utils/songIdentity';
import { readSongSession, updateSongSession, type SongSession } from '../utils/songSession';

const LEGACY_MODULE_SHADER_PREFIX = 'xasm1_module_shader_';

/**
 * One-time migration (#511) of the pre-fingerprint per-module shader memory,
 * `localStorage['xasm1_module_shader_' + first16BytesHex]`, into the song's
 * SongSession record. Copied only when the record has no shader yet, and the
 * record is marked migrated either way, so a later load never clobbers a
 * shader picked under the fingerprint. The legacy entry is left in place:
 * other songs with the same prefix may still need to migrate from it.
 *
 * What this cannot recover: every XM starts with "Extended Module: ", and
 * many MODs/S3Ms share their first 16 bytes too, so all of those shared one
 * legacy entry. Each such song inherits whatever shader was picked last for
 * any of them, until the user picks a new one for it. Those historical
 * collisions cannot be unpicked.
 */
async function migrateLegacyShader(fingerprint: string, legacyKey: string | null, session: SongSession | null) {
  if (session?.legacyShaderMigrated) return session;
  let legacy: string | null = null;
  if (legacyKey) {
    try {
      legacy = window.localStorage.getItem(LEGACY_MODULE_SHADER_PREFIX + legacyKey);
    } catch {
      /* storage unavailable */
    }
  }
  const copy = session?.shader == null && legacy !== null && ALL_SHADER_IDS.has(legacy);
  return updateSongSession(fingerprint, copy ? { shader: legacy, legacyShaderMigrated: true } : { legacyShaderMigrated: true });
}

function validateShader(shader: string): string {
  if (IS_PUBLIC_MODE && !IS_SHADER_DEBUG) {
    return PUBLIC_DEFAULT_SHADER;
  }
  if (PICKER_SHADER_IDS.has(shader)) {
    return shader;
  }
  return ALL_SHADER_IDS.has(shader) ? shader : DEFAULT_SHADER;
}

function initialStoredShader(): string {
  if (IS_PUBLIC_MODE && !IS_SHADER_DEBUG) {
    return PUBLIC_DEFAULT_SHADER;
  }
  return validateShader(readLocalStorage<string>('xasm1_last_shader', DEFAULT_SHADER));
}

export interface ShaderPrefsState {
  storedShader: string;
  shaderFavorites: string[];
  shaderRecents: string[];
  shaderThumbnails: Record<string, string>;
  /** Fingerprint of the loaded song (utils/songIdentity.ts); null while hashing / unloaded. */
  songFingerprint: string | null;
  skipNextModuleShaderRestore: boolean;
  bloomPreset: BloomPreset;
  colorScheme: ColorScheme;
  colorPalette: number;
  paletteMode: number;
  /** Rows a visualizer lays out at once (utils/displaySteps.ts); longer patterns page. */
  stepsLength: DisplaySteps;
  nightModeEnabled: boolean;
  nightModePreset: NightPreset;
  crtEnabled: boolean;
  /** Honour prefers-reduced-motion: damps bloom pulse / playhead animation. */
  reducedMotion: boolean;
  /** Raise LED on/off contrast: brighter cores, darker chassis floor. */
  highContrast: boolean;
  /** CVD-safe palette id (0=default, 1=deutan/protan, 2=tritan, 3=mono). */
  cvdPalette: number;
  /** Fed by subscribeSongFingerprint; restores the song's look from its SongSession. */
  setSongFingerprint: (fingerprint: string | null) => Promise<void>;
  selectShader: (shader: string) => void;
  toggleShaderFavorite: (shader: string) => void;
  randomizeShader: () => void;
  /**
   * Stores a captured thumbnail (utils/shaderThumbnails.ts: ≤160 px WebP in IndexedDB) and shows
   * it through an object URL. Replaces any earlier one for the shader.
   */
  addShaderThumbnail: (shaderId: string, blob: Blob) => void;
  /** Loads the stored thumbnails once per page and drops the old localStorage map. */
  hydrateShaderThumbnails: () => Promise<void>;
  setBloomPreset: (preset: BloomPreset) => void;
  setColorScheme: (scheme: ColorScheme) => void;
  setColorPalette: (palette: number) => void;
  setPaletteMode: (mode: number) => void;
  setStepsLength: (length: DisplaySteps) => void;
  setNightModeEnabled: (enabled: boolean) => void;
  setNightModePreset: (preset: NightPreset) => void;
  setCrtEnabled: (enabled: boolean) => void;
  setReducedMotion: (enabled: boolean) => void;
  setHighContrast: (enabled: boolean) => void;
  setCvdPalette: (id: number) => void;
  markSkipModuleShaderRestore: () => void;
}

/** The one hydration of the stored thumbnails (per page). */
let thumbnailsHydration: Promise<void> | null = null;

/** The visual settings a song remembers: one flat field each on its SongSession record. */
type SongLook = Pick<
  SongSession,
  'shader' | 'displaySteps' | 'bloomPreset' | 'nightModeEnabled' | 'nightModePreset' | 'crtEnabled'
>;

/** Bumped by every song change: a restore that finishes late must not touch the next song. */
let songEpoch = 0;
/** Picked while the new song was still hashing; saved to it once the fingerprint lands. */
let pickedWhileHashing: Partial<SongLook> = {};
/** Picked since the current song's restore began: the restore must not undo these. */
let pickedDuringSong: Partial<SongLook> = {};

/** The user changed part of the look: remember it for the loaded song. */
function rememberForSong(songFingerprint: string | null, patch: Partial<SongLook>): void {
  Object.assign(pickedDuringSong, patch);
  if (!songFingerprint) {
    Object.assign(pickedWhileHashing, patch);
    return;
  }
  updateSongSession(songFingerprint, patch).catch((e: unknown) => {
    console.warn('[xasm1] Failed to save the song look', e);
  });
}

/** Store state for the stored fields that are valid in this build; invalid ones are ignored. */
function lookToState(look: Partial<SongLook>): Partial<ShaderPrefsState> {
  const steps = parseDisplaySteps(look.displaySteps);
  const bloomPreset = BLOOM_PRESETS.find((preset) => preset.name === look.bloomPreset);
  const { shader, nightModeEnabled, nightModePreset, crtEnabled } = look;
  return {
    ...(shader && ALL_SHADER_IDS.has(shader) && !(IS_PUBLIC_MODE && !IS_SHADER_DEBUG) ? { storedShader: shader } : {}),
    ...(steps !== null ? { stepsLength: steps } : {}),
    ...(bloomPreset ? { bloomPreset } : {}),
    ...(typeof nightModeEnabled === 'boolean' ? { nightModeEnabled } : {}),
    ...(nightModePreset && Object.hasOwn(NIGHT_PRESETS, nightModePreset)
      ? { nightModePreset: nightModePreset as NightPreset }
      : {}),
    ...(typeof crtEnabled === 'boolean' ? { crtEnabled } : {}),
  };
}

/** localStorage key of each look field that is also the last-used global preference. */
const LOOK_STORAGE_KEYS = {
  storedShader: 'xasm1_last_shader',
  stepsLength: DISPLAY_STEPS_STORAGE_KEY,
  nightModeEnabled: 'xasm1_nightMode_enabled',
  nightModePreset: 'xasm1_nightMode_preset',
  crtEnabled: 'xasm1-crt-enabled',
} as const;

export const useShaderPrefsStore = create<ShaderPrefsState>((set, get) => ({
  storedShader: initialStoredShader(),
  shaderFavorites: readLocalStorage<string[]>('xasm1-shader-favorites', []),
  shaderRecents: readLocalStorage<string[]>('xasm1-shader-recents', []),
  /** Shader id → object URL of its live thumbnail (session only; the blobs live in IndexedDB). */
  shaderThumbnails: {},
  songFingerprint: getSongFingerprint(),
  skipNextModuleShaderRestore: false,
  bloomPreset: DEFAULT_BLOOM_PRESET,
  colorScheme: DEFAULT_COLOR_SCHEME,
  colorPalette: readLocalStorage<number>('xasm1_colorPalette', 0),
  paletteMode: readLocalStorage<number>('xasm1_paletteMode', 0),
  stepsLength: parseDisplaySteps(readLocalStorage<unknown>(DISPLAY_STEPS_STORAGE_KEY, null)) ?? DEFAULT_DISPLAY_STEPS,
  nightModeEnabled: readLocalStorage<boolean>('xasm1_nightMode_enabled', false),
  nightModePreset: readLocalStorage<NightPreset>('xasm1_nightMode_preset', DEFAULT_NIGHT_PRESET),
  crtEnabled: readLocalStorage<boolean>('xasm1-crt-enabled', false),
  reducedMotion: readLocalStorage<boolean>('xasm1-reduced-motion',
    typeof window !== 'undefined'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  ),
  highContrast: readLocalStorage<boolean>('xasm1-high-contrast', false),
  cvdPalette: readLocalStorage<number>('xasm1-cvd-palette', 0),
  setSongFingerprint: async (songFingerprint) => {
    if (songFingerprint === get().songFingerprint) return;
    const epoch = ++songEpoch;
    set({ songFingerprint });
    const picked = pickedWhileHashing;
    pickedWhileHashing = {};
    const pickedSince = (pickedDuringSong = { ...picked });
    if (songFingerprint === null) return;
    const skip = get().skipNextModuleShaderRestore;
    if (skip) set({ skipNextModuleShaderRestore: false });
    const legacyKey = getLegacyModuleKey();
    try {
      // Queued before anything is awaited, so a pick made from now on is written after it.
      if (Object.keys(picked).length > 0) await updateSongSession(songFingerprint, picked);
      const session = await migrateLegacyShader(songFingerprint, legacyKey, await readSongSession(songFingerprint));
      if (skip || epoch !== songEpoch) return;
      const saved: Partial<SongLook> = { ...session };
      for (const field of Object.keys(pickedSince) as (keyof SongLook)[]) delete saved[field];
      const restored = lookToState(saved);
      for (const [field, key] of Object.entries(LOOK_STORAGE_KEYS)) {
        const value = restored[field as keyof typeof LOOK_STORAGE_KEYS];
        if (value !== undefined) writeLocalStorage(key, value);
      }
      set(restored);
    } catch (e) {
      console.warn('[xasm1] Failed to read the song session', e);
    }
  },
  selectShader: (shader) => {
    const validated = validateShader(shader);
    writeLocalStorage('xasm1_last_shader', validated);
    set((state) => {
      const shaderRecents = [validated, ...state.shaderRecents.filter((s) => s !== validated)].slice(0, 5);
      writeLocalStorage('xasm1-shader-recents', shaderRecents);
      const paletteMode = usesInstrumentPalette(validated) ? state.paletteMode : 0;
      if (paletteMode !== state.paletteMode) {
        writeLocalStorage('xasm1_paletteMode', paletteMode);
      }
      rememberForSong(state.songFingerprint, { shader: validated });
      return { storedShader: validated, shaderRecents, paletteMode };
    });
  },
  toggleShaderFavorite: (shader) => {
    set((state) => {
      const shaderFavorites = state.shaderFavorites.includes(shader)
        ? state.shaderFavorites.filter((s) => s !== shader)
        : [shader, ...state.shaderFavorites];
      writeLocalStorage('xasm1-shader-favorites', shaderFavorites);
      return { shaderFavorites };
    });
  },
  randomizeShader: () => {
    const current = get().storedShader;
    const others = AVAILABLE_SHADERS.filter((shader) => shader.id !== current);
    const pool = others.length > 0 ? others : AVAILABLE_SHADERS;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    if (pick) get().selectShader(pick.id);
  },
  addShaderThumbnail: (shaderId, blob) => {
    const url = URL.createObjectURL(blob);
    const previous = get().shaderThumbnails[shaderId];
    set((state) => ({ shaderThumbnails: { ...state.shaderThumbnails, [shaderId]: url } }));
    if (previous) URL.revokeObjectURL(previous);
    saveShaderThumbnailRecord({ id: shaderId, blob, capturedAt: Date.now() }).catch((err: unknown) => {
      console.warn('[ShaderPrefs] Could not store shader thumbnail', err);
    });
  },
  hydrateShaderThumbnails: async () => {
    if (thumbnailsHydration) return thumbnailsHydration;
    clearLegacyThumbnailStorage();
    thumbnailsHydration = loadShaderThumbnailRecords()
      .then((records) => {
        if (records.length === 0) return;
        set((state) => {
          const loaded: Record<string, string> = {};
          for (const record of records) {
            // A capture made while loading wins over the stored one.
            if (state.shaderThumbnails[record.id] === undefined) loaded[record.id] = URL.createObjectURL(record.blob);
          }
          return { shaderThumbnails: { ...loaded, ...state.shaderThumbnails } };
        });
      })
      .catch((err: unknown) => {
        console.warn('[ShaderPrefs] Could not load shader thumbnails', err);
      });
    return thumbnailsHydration;
  },
  setBloomPreset: (bloomPreset) => {
    set({ bloomPreset });
    rememberForSong(get().songFingerprint, { bloomPreset: bloomPreset.name });
  },
  setColorScheme: (colorScheme) => set({ colorScheme }),
  setColorPalette: (colorPalette) => {
    writeLocalStorage('xasm1_colorPalette', colorPalette);
    set({ colorPalette });
  },
  setPaletteMode: (paletteMode) => {
    writeLocalStorage('xasm1_paletteMode', paletteMode);
    set({ paletteMode });
  },
  setStepsLength: (stepsLength) => {
    const value = parseDisplaySteps(stepsLength) ?? DEFAULT_DISPLAY_STEPS;
    writeLocalStorage(DISPLAY_STEPS_STORAGE_KEY, value);
    set({ stepsLength: value });
    rememberForSong(get().songFingerprint, { displaySteps: value });
  },
  setNightModeEnabled: (nightModeEnabled) => {
    writeLocalStorage('xasm1_nightMode_enabled', nightModeEnabled);
    set({ nightModeEnabled });
    rememberForSong(get().songFingerprint, { nightModeEnabled });
  },
  setNightModePreset: (nightModePreset) => {
    writeLocalStorage('xasm1_nightMode_preset', nightModePreset);
    set({ nightModePreset });
    rememberForSong(get().songFingerprint, { nightModePreset });
  },
  setCrtEnabled: (crtEnabled) => {
    writeLocalStorage('xasm1-crt-enabled', crtEnabled);
    set({ crtEnabled });
    rememberForSong(get().songFingerprint, { crtEnabled });
  },
  setReducedMotion: (reducedMotion) => {
    writeLocalStorage('xasm1-reduced-motion', reducedMotion);
    set({ reducedMotion });
  },
  setHighContrast: (highContrast) => {
    writeLocalStorage('xasm1-high-contrast', highContrast);
    set({ highContrast });
  },
  setCvdPalette: (cvdPalette) => {
    writeLocalStorage('xasm1-cvd-palette', cvdPalette);
    set({ cvdPalette });
  },
  markSkipModuleShaderRestore: () => set({ skipNextModuleShaderRestore: true }),
}));

subscribeSongFingerprint((fingerprint) => {
  void useShaderPrefsStore.getState().setSongFingerprint(fingerprint);
});
