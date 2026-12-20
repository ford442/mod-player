import * as z from 'zod/mini';
import { ALL_SHADER_IDS, IS_PUBLIC_MODE, IS_SHADER_DEBUG, PUBLIC_DEFAULT_SHADER } from '../appConfig';
import { detectRuntimeBase } from '../src/lib/paths';
import { toApiUrl } from './storageApi';
import {
  assertAllowedModuleUrl,
  isAllowedModuleHost,
  sanitizeRemoteUrl,
} from './remoteModuleSecurity';
import {
  DISPLAY_STEPS_OPTIONS,
  DISPLAY_STEPS_URL_PARAM,
  parseDisplaySteps,
  type DisplaySteps,
} from './displaySteps';

export interface PlayerShareState {
  mod?: string;
  shader?: string;
  order?: number;
  row?: number;
  /** Per-instrument vs pitch-hue palette mode */
  palette?: 'instrument' | 'pitch';
  lite?: 0 | 1;
  media?: string;
  colorPalette?: number;
  /** Display steps (utils/displaySteps.ts) — `?steps=16|32|64|128|256`. */
  steps?: DisplaySteps;
}

export interface ShareParseResult {
  state: PlayerShareState;
  warnings: string[];
  /** True when URL requests a remote module or short code */
  hasModuleIntent: boolean;
}

const ShareStateSchema = z.object({
  mod: z.optional(z.url()),
  shader: z.optional(z.string()),
  order: z.optional(z.int().check(z.nonnegative())),
  row: z.optional(z.int().check(z.nonnegative())),
  palette: z.optional(z.enum(['instrument', 'pitch'])),
  lite: z.optional(z.union([z.literal(0), z.literal(1)])),
  media: z.optional(z.url()),
  colorPalette: z.optional(z.int().check(z.gte(0), z.lte(5))),
  steps: z.optional(z.literal(DISPLAY_STEPS_OPTIONS)),
});

// Wrapped shapes first: every ShareStateSchema field is optional, so the bare schema matches any
// object (stripping `state` / `payload`) and, listed first, turned a wrapped response into {}.
const ShareCodeResponseSchema = z.union([
  z.object({ state: ShareStateSchema }),
  z.object({ payload: ShareStateSchema }),
  ShareStateSchema,
]);

function normalizeShaderId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  return trimmed.endsWith('.wgsl') ? trimmed : `${trimmed}.wgsl`;
}

function parsePalette(raw: string | null): 'instrument' | 'pitch' | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'instrument' || lower === 'inst' || lower === '1') return 'instrument';
  if (lower === 'pitch' || lower === 'hue' || lower === '0') return 'pitch';
  return undefined;
}

function parseLite(raw: string | null): 0 | 1 | undefined {
  if (raw === '0') return 0;
  if (raw === '1') return 1;
  return undefined;
}

function parseNonNegativeInt(raw: string | null, label: string, warnings: string[]): number | undefined {
  if (raw === null || raw === '') return undefined;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 0) {
    warnings.push(`Invalid ${label} "${raw}" — ignored`);
    return undefined;
  }
  return value;
}

/** Parse share params from a query string (defaults to current location). */
export function parseShareParams(search?: string): ShareParseResult {
  const params = new URLSearchParams(search ?? window.location.search);
  const warnings: string[] = [];
  const state: PlayerShareState = {};

  const code = params.get('code')?.trim();
  const mod = params.get('mod')?.trim();
  const hasModuleIntent = Boolean(code || mod);

  if (mod) {
    const sanitized = sanitizeRemoteUrl(mod);
    if (!sanitized) {
      warnings.push('Module URL is invalid — using default module');
    } else if (!isAllowedModuleHost(sanitized)) {
      warnings.push('Module host is not allowed — using default module');
    } else {
      state.mod = sanitized;
    }
  }

  const shaderRaw = params.get('shader');
  if (shaderRaw) {
    const shader = normalizeShaderId(shaderRaw);
    if (IS_PUBLIC_MODE && !IS_SHADER_DEBUG && shader !== PUBLIC_DEFAULT_SHADER) {
      warnings.push(`Shader "${shaderRaw}" is not available in public mode — using ${PUBLIC_DEFAULT_SHADER}`);
      state.shader = PUBLIC_DEFAULT_SHADER;
    } else if (ALL_SHADER_IDS.has(shader)) {
      state.shader = shader;
    } else {
      warnings.push(`Unknown shader "${shaderRaw}" — using your saved shader`);
    }
  }

  const order = parseNonNegativeInt(params.get('order'), 'order', warnings);
  if (order !== undefined) state.order = order;

  const row = parseNonNegativeInt(params.get('row'), 'row', warnings);
  if (row !== undefined) state.row = row;

  const palette = parsePalette(params.get('palette'));
  if (palette) {
    state.palette = palette;
  } else if (params.get('palette')) {
    warnings.push(`Unknown palette "${params.get('palette')}" — ignored`);
  }

  const lite = parseLite(params.get('lite'));
  if (lite !== undefined) state.lite = lite;

  const colorPalette = parseNonNegativeInt(params.get('colorPalette'), 'colorPalette', warnings);
  if (colorPalette !== undefined && colorPalette <= 5) {
    state.colorPalette = colorPalette;
  } else if (params.get('colorPalette')) {
    warnings.push(`Invalid color palette "${params.get('colorPalette')}" — ignored`);
  }

  const stepsRaw = params.get(DISPLAY_STEPS_URL_PARAM);
  if (stepsRaw) {
    const steps = parseDisplaySteps(stepsRaw);
    if (steps !== null) state.steps = steps;
    else warnings.push(`Invalid display steps "${stepsRaw}" — use ${DISPLAY_STEPS_OPTIONS.join(', ')}`);
  }

  const mediaRaw = params.get('media');
  if (mediaRaw) {
    const media = validateShareMediaUrl(mediaRaw);
    if (media.ok) state.media = media.url;
    else warnings.push(media.warning);
  }

  if (code) {
    // Short code resolved asynchronously — no mod URL yet
    return { state, warnings, hasModuleIntent: true };
  }

  return { state, warnings, hasModuleIntent };
}

function isSameOriginMedia(url: string): boolean {
  try {
    return new URL(url, window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}

export type ShareMediaValidation = { ok: true; url: string } | { ok: false; warning: string };

/**
 * The one gate for a shared media overlay URL, whether it came from `?media=` or a share code's
 * stored state: http(s) only, no credentials, and an allowed module host or this page's origin.
 * (The share-code path used to trust the server's `media`, which zod's `.url()` accepts for any
 * scheme or host.)
 */
export function validateShareMediaUrl(raw: string): ShareMediaValidation {
  const media = sanitizeRemoteUrl(raw);
  if (!media) return { ok: false, warning: 'Media URL is invalid — overlay skipped' };
  if (!isAllowedModuleHost(media) && !isSameOriginMedia(media)) {
    return { ok: false, warning: 'Media host is not allowed — overlay skipped' };
  }
  return { ok: true, url: media };
}

/**
 * The media URL a share link may carry, or `undefined`. A local file's `blob:` URL (or any
 * object / data URL) only exists in this tab, so it never goes into og:url, a copied link or a
 * share-code POST.
 */
export function shareableMediaUrl(item: { url: string; isObjectUrl?: boolean } | null | undefined): string | undefined {
  if (!item || item.isObjectUrl) return undefined;
  if (/^(blob|data):/i.test(item.url.trim())) return undefined;
  return item.url;
}

export function hasShareModuleIntent(search?: string): boolean {
  const params = new URLSearchParams(search ?? window.location.search);
  return Boolean(params.get('mod')?.trim() || params.get('code')?.trim());
}

export function buildShareSearchParams(state: PlayerShareState & { code?: string }): URLSearchParams {
  const params = new URLSearchParams();
  if (state.code) {
    params.set('code', state.code);
    return params;
  }
  if (state.mod) params.set('mod', state.mod);
  if (state.shader) params.set('shader', state.shader);
  if (state.order !== undefined) params.set('order', String(state.order));
  if (state.row !== undefined) params.set('row', String(state.row));
  if (state.palette) params.set('palette', state.palette);
  if (state.lite !== undefined) params.set('lite', String(state.lite));
  if (state.media) params.set('media', state.media);
  if (state.colorPalette !== undefined) params.set('colorPalette', String(state.colorPalette));
  if (state.steps !== undefined) params.set(DISPLAY_STEPS_URL_PARAM, String(state.steps));
  return params;
}

export function buildShareUrl(state: PlayerShareState & { code?: string }, origin = window.location.origin): string {
  const base = detectRuntimeBase();
  const path = base.endsWith('/') ? base : `${base}/`;
  const params = buildShareSearchParams(state);
  const query = params.toString();
  return `${origin}${path}${query ? `?${query}` : ''}`;
}

export function paletteModeFromShare(palette: PlayerShareState['palette']): number | undefined {
  if (palette === 'instrument') return 1;
  if (palette === 'pitch') return 0;
  return undefined;
}

export function sharePaletteFromMode(mode: number): 'instrument' | 'pitch' {
  return mode === 1 ? 'instrument' : 'pitch';
}

/** Fetch a short code payload from the storage API. */
export async function resolveShareCode(code: string): Promise<PlayerShareState | null> {
  const trimmed = code.trim();
  if (!trimmed || !/^[a-zA-Z0-9_-]{4,64}$/.test(trimmed)) return null;

  try {
    const response = await fetch(toApiUrl(`/api/share/${encodeURIComponent(trimmed)}`), {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return null;
    const payload: unknown = await response.json();
    const parsed = ShareCodeResponseSchema.safeParse(payload);
    if (!parsed.success) return null;
    const raw = parsed.data as Record<string, unknown>;
    const inner = ('state' in raw && raw.state)
      ? raw.state
      : ('payload' in raw && raw.payload)
        ? raw.payload
        : parsed.data;
    const normalized = ShareStateSchema.parse(inner);
    const result: PlayerShareState = {};
    if (normalized.mod !== undefined) result.mod = normalized.mod;
    if (normalized.shader !== undefined) result.shader = normalized.shader;
    if (normalized.order !== undefined) result.order = normalized.order;
    if (normalized.row !== undefined) result.row = normalized.row;
    if (normalized.palette !== undefined) result.palette = normalized.palette;
    if (normalized.lite !== undefined) result.lite = normalized.lite;
    if (normalized.media !== undefined) {
      const media = validateShareMediaUrl(normalized.media);
      if (media.ok) result.media = media.url;
    }
    if (normalized.colorPalette !== undefined) result.colorPalette = normalized.colorPalette;
    if (normalized.steps !== undefined) result.steps = normalized.steps;
    return result;
  } catch {
    return null;
  }
}

/** Persist share state and return a short code (null when API unavailable). */
export async function createShareCode(state: PlayerShareState): Promise<string | null> {
  try {
    const response = await fetch(toApiUrl('/api/share'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(state),
    });
    if (!response.ok) return null;
    const payload: unknown = await response.json();
    const codeSchema = z.object({
      code: z.string().check(z.minLength(4), z.maxLength(64)),
    });
    const parsed = codeSchema.safeParse(payload);
    return parsed.success ? parsed.data.code : null;
  } catch {
    return null;
  }
}

export async function fetchShareModule(modUrl: string): Promise<Uint8Array> {
  const safeUrl = assertAllowedModuleUrl(modUrl);
  const response = await fetch(safeUrl);
  if (!response.ok) {
    throw new Error(`Failed to download module (${response.status})`);
  }
  return new Uint8Array(await response.arrayBuffer());
}
