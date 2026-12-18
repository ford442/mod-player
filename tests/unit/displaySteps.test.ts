/**
 * Display steps (utils/displaySteps.ts): the option set, parsing, and the row window
 * every renderer draws.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DISPLAY_STEPS,
  DISPLAY_STEPS_OPTIONS,
  displayWindowKey,
  isDisplaySteps,
  parseDisplaySteps,
  resolveDisplayWindow,
} from '../../utils/displaySteps';

describe('display steps options', () => {
  it('offers 16 / 32 / 64 / 128 / 256 with 64 as the default', () => {
    expect(DISPLAY_STEPS_OPTIONS).toEqual([16, 32, 64, 128, 256]);
    expect(DEFAULT_DISPLAY_STEPS).toBe(64);
  });

  it('parses stored and URL values strictly', () => {
    expect(parseDisplaySteps(128)).toBe(128);
    expect(parseDisplaySteps('256')).toBe(256);
    expect(parseDisplaySteps(' 16 ')).toBe(16);
    for (const bad of [48, 0, -64, 64.5, '64abc', '', 'NaN', null, undefined, {}, '1e2', '0064x']) {
      expect(parseDisplaySteps(bad), String(bad)).toBeNull();
    }
    expect(isDisplaySteps(32)).toBe(true);
    expect(isDisplaySteps('32')).toBe(false);
  });
});

describe('resolveDisplayWindow', () => {
  it('shows a whole 64-row pattern at the default, whatever the playhead', () => {
    for (const playhead of [0, 31.5, 63.99]) {
      const w = resolveDisplayWindow(64, DEFAULT_DISPLAY_STEPS, playhead);
      expect(w).toMatchObject({ start: 0, slots: 64, filled: 64 });
      expect(w.localPlayhead).toBeCloseTo(playhead, 6);
    }
  });

  it('pages with the playhead when steps < rows', () => {
    expect(resolveDisplayWindow(64, 16, 0)).toMatchObject({ start: 0, slots: 16, filled: 16 });
    expect(resolveDisplayWindow(64, 16, 15.99)).toMatchObject({ start: 0 });
    expect(resolveDisplayWindow(64, 16, 16)).toMatchObject({ start: 16, localPlayhead: 0 });
    const last = resolveDisplayWindow(64, 16, 63.5);
    expect(last).toMatchObject({ start: 48, slots: 16, filled: 16 });
    expect(last.localPlayhead).toBeCloseTo(15.5, 6);
  });

  it('never pads: 128 / 256 on a 64-row pattern is the whole pattern', () => {
    expect(resolveDisplayWindow(64, 128, 40)).toMatchObject({ start: 0, slots: 64, filled: 64 });
    expect(resolveDisplayWindow(64, 256, 40)).toMatchObject({ start: 0, slots: 64, filled: 64 });
  });

  it('uses 128 / 256 for long patterns', () => {
    expect(resolveDisplayWindow(256, 256, 200)).toMatchObject({ start: 0, slots: 256, filled: 256 });
    expect(resolveDisplayWindow(256, 128, 200)).toMatchObject({ start: 128, slots: 128, filled: 128 });
    expect(resolveDisplayWindow(256, 64, 200)).toMatchObject({ start: 192, slots: 64 });
  });

  it('keeps the slot count on a short last page and marks the empty tail', () => {
    const w = resolveDisplayWindow(100, 64, 80);
    expect(w).toMatchObject({ start: 64, slots: 64, filled: 36 });
    expect(w.localPlayhead).toBeCloseTo(16, 6);
  });

  it('short patterns are shown whole', () => {
    expect(resolveDisplayWindow(20, 64, 19)).toMatchObject({ start: 0, slots: 20, filled: 20 });
    expect(resolveDisplayWindow(1, 16, 0)).toMatchObject({ start: 0, slots: 1, filled: 1 });
  });

  it('clamps bad playheads and row counts', () => {
    expect(resolveDisplayWindow(64, 32, -5)).toMatchObject({ start: 0, localPlayhead: 0 });
    expect(resolveDisplayWindow(64, 32, Number.NaN)).toMatchObject({ start: 0, localPlayhead: 0 });
    const past = resolveDisplayWindow(64, 32, 500);
    expect(past.start).toBe(32);
    expect(past.localPlayhead).toBeLessThan(32);
    expect(resolveDisplayWindow(0, 32, 3)).toMatchObject({ start: 0, slots: 1, filled: 1 });
    expect(resolveDisplayWindow(64, undefined, 0).slots).toBe(DEFAULT_DISPLAY_STEPS);
  });

  it('without paging is always the whole pattern', () => {
    expect(resolveDisplayWindow(128, 16, 100, false)).toMatchObject({ start: 0, slots: 128, filled: 128 });
  });

  it('page starts are multiples of 16, so beat / bar row flags keep their phase', () => {
    for (const rows of [48, 64, 100, 128, 192, 256]) {
      for (const steps of DISPLAY_STEPS_OPTIONS) {
        for (let playhead = 0; playhead < rows; playhead += 7) {
          const w = resolveDisplayWindow(rows, steps, playhead);
          if (w.start > 0) expect(w.start % 16, `${rows}/${steps}/${playhead}`).toBe(0);
          expect(w.start + w.filled).toBeLessThanOrEqual(rows);
          expect(w.localPlayhead).toBeLessThan(w.filled);
        }
      }
    }
  });

  it('keys change only when the page does', () => {
    const a = displayWindowKey(resolveDisplayWindow(64, 32, 1));
    expect(displayWindowKey(resolveDisplayWindow(64, 32, 30))).toBe(a);
    expect(displayWindowKey(resolveDisplayWindow(64, 32, 33))).not.toBe(a);
  });
});
