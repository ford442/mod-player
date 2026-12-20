/**
 * Display steps — how many pattern rows a visualizer lays out at once.
 *
 * The user picks 16 / 32 / 64 / 128 / 256 (`DISPLAY_STEPS_OPTIONS`). A shader that
 * pages (`ShaderMeta.displayStepsPaging`) draws `slots = min(steps, numRows)` row
 * slots — the ring of a circular shader or the columns of a horizontal one — and,
 * when the pattern is longer than that, shows the page the playhead is on:
 * rows `[start, start + slots)` with `start` a multiple of `slots`. A short last
 * page keeps the same slot count (its tail slots are empty), so the geometry does
 * not jump between pages.
 *
 * The default, 64, shows the whole of a standard 64-row pattern (every MOD, most
 * XM/S3M/IT patterns) — the same rows the older deploys drew. 128 and 256 only
 * differ for patterns longer than 64 rows; a 64-row pattern never gets padding.
 *
 * Pure: no React, no registry. `utils/overlayLayout.ts` pairs it with the shader
 * registry for the renderers (WebGPU frameDraw / WebGPURenderer, the WebGL hybrid
 * overlay and the opt-in WebGL2 renderer), so every path shows the same rows.
 */

export const DISPLAY_STEPS_OPTIONS = [16, 32, 64, 128, 256] as const;

export type DisplaySteps = (typeof DISPLAY_STEPS_OPTIONS)[number];

export const DEFAULT_DISPLAY_STEPS: DisplaySteps = 64;

/**
 * localStorage key of the user's choice. Not `xasm1_stepsLength`: the app used to
 * force that key back to 32 whenever a shader without the old 32/64 toggle was on
 * screen (the default one included), so its stored value says nothing about what
 * the user picked and is not migrated.
 */
export const DISPLAY_STEPS_STORAGE_KEY = 'xasm1_display_steps';

/** `?steps=` on the page URL / share links. */
export const DISPLAY_STEPS_URL_PARAM = 'steps';

export function isDisplaySteps(value: unknown): value is DisplaySteps {
  return typeof value === 'number' && (DISPLAY_STEPS_OPTIONS as readonly number[]).includes(value);
}

/** A stored / URL value as one of the options, or null (anything else, including 48 or "64abc"). */
export function parseDisplaySteps(raw: unknown): DisplaySteps | null {
  if (isDisplaySteps(raw)) return raw;
  if (typeof raw !== 'string' || !/^\d{1,4}$/.test(raw.trim())) return null;
  const value = Number(raw.trim());
  return isDisplaySteps(value) ? value : null;
}

/** Keeps a fractional playhead strictly inside its last row (matches gpuPacking's clampPlayhead). */
const PLAYHEAD_EPSILON = 0.0001;

export interface DisplayRowWindow {
  /** First pattern row shown (a multiple of `slots`). */
  start: number;
  /** Row slots laid out: `min(steps, numRows)`, the same on every page of a pattern. */
  slots: number;
  /** Slots holding real rows — `slots`, except on a short last page. */
  filled: number;
  /** Playhead relative to `start`, in `[0, filled)`. */
  localPlayhead: number;
  /** The playhead in pattern rows, clamped to `[0, numRows)`. */
  playhead: number;
}

/**
 * The rows a display shows for `playhead` (pattern-relative, fractional rows).
 * With `paging` false the window is the whole pattern — what a shader that draws
 * its own fixed row view (v0.43 / v0.44 scrolling tracker, the video shaders) gets.
 */
export function resolveDisplayWindow(
  numRows: number,
  steps: number | undefined,
  playhead: number,
  paging = true,
): DisplayRowWindow {
  const rows = Number.isFinite(numRows) ? Math.max(1, Math.floor(numRows)) : 1;
  const ph = Number.isFinite(playhead) ? Math.min(Math.max(playhead, 0), rows - PLAYHEAD_EPSILON) : 0;
  const wanted = steps !== undefined && Number.isFinite(steps) && steps >= 1 ? Math.floor(steps) : DEFAULT_DISPLAY_STEPS;
  const slots = paging ? Math.min(wanted, rows) : rows;
  const start = Math.floor(ph / slots) * slots;
  const filled = Math.min(slots, rows - start);
  return { start, slots, filled, localPlayhead: ph - start, playhead: ph };
}

/** Identity of a window's content, for "re-upload only when the page changes" checks. */
export function displayWindowKey(window: Pick<DisplayRowWindow, 'start' | 'slots' | 'filled'>): string {
  return `${window.start}:${window.slots}:${window.filled}`;
}
