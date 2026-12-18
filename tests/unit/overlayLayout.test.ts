/**
 * WebGL hybrid overlay layout parity with WebGPU (#351), on the display-steps row window
 * (utils/displaySteps.ts): every backend draws the same page of rows.
 */
import { describe, expect, it } from 'vitest';
import { LAYOUT_MODES } from '../../utils/geometryConstants';
import {
  horizontalPadRowRemapEnabled,
  resolveOverlayLayout,
  resolveShaderDisplayWindow,
} from '../../utils/overlayLayout';

const base = {
  canvasWidth: 1024,
  canvasHeight: 1024,
  matrixNumRows: 64,
  numChannels: 5,
  padTopChannel: true,
};

describe('resolveOverlayLayout', () => {
  it('horizontal v0.21 lays out one page of display steps', () => {
    const at32 = resolveOverlayLayout({ ...base, shaderFile: 'patternv0.21.wgsl', stepsLength: 32 });
    const at64 = resolveOverlayLayout({ ...base, shaderFile: 'patternv0.21.wgsl', stepsLength: 64 });

    expect(at32.layoutMode).toBe(LAYOUT_MODES.HORIZONTAL_32);
    expect(at32.layoutLabel).toBe('32-STEP');
    expect(at32.overlayVisibleSteps).toBe(32);
    expect(at32.overlayTotalInstances).toBe(32 * 5);
    expect(at32.uniformRows).toBe(32);
    expect(at32.horizontal?.hasHeaderRow).toBe(false);

    expect(at64.layoutMode).toBe(LAYOUT_MODES.HORIZONTAL_64);
    expect(at64.overlayVisibleSteps).toBe(64);
    expect(at64.horizontal?.cellW).toBeCloseTo((1024 * 0.9) / 64, 4);
    expect(at32.horizontal?.cellW).toBeCloseTo((1024 * 0.9) / 32, 4);
  });

  it('16 steps is a 16-column page (the WGSL used to floor it to 32)', () => {
    const layout = resolveOverlayLayout({ ...base, shaderFile: 'patternv0.21.wgsl', stepsLength: 16, playhead: 40.5 });
    expect(layout.layoutLabel).toBe('16-STEP');
    expect(layout.overlayVisibleSteps).toBe(16);
    expect(layout.rowOffset).toBe(32);
    expect(layout.localPlayhead).toBeCloseTo(8.5, 6);
    expect(layout.horizontal?.cellW).toBeCloseTo((1024 * 0.9) / 16, 4);
  });

  it('128 / 256 steps never pad a 64-row pattern', () => {
    for (const stepsLength of [128, 256]) {
      const h = resolveOverlayLayout({ ...base, shaderFile: 'patternv0.21.wgsl', stepsLength });
      expect(h.overlayVisibleSteps).toBe(64);
      expect(h.horizontal?.cellW).toBeCloseTo((1024 * 0.9) / 64, 4);
      const c = resolveOverlayLayout({ ...base, shaderFile: 'patternv0.50b.wgsl', stepsLength });
      expect(c.uniformRows).toBe(64);
    }
  });

  it('v0.40 enables header-row remap for pad channel', () => {
    expect(horizontalPadRowRemapEnabled('patternv0.40.wgsl', true)).toBe(true);
    expect(horizontalPadRowRemapEnabled('patternv0.21.wgsl', true)).toBe(false);

    const layout = resolveOverlayLayout({ ...base, shaderFile: 'patternv0.40.wgsl', stepsLength: 32 });
    expect(layout.horizontal?.hasHeaderRow).toBe(true);
    expect(layout.horizontal?.dataChannels).toBe(4);
  });

  it('circular v0.50b pages a 64-row pattern at 32 steps instead of clipping it', () => {
    const firstHalf = resolveOverlayLayout({ ...base, shaderFile: 'patternv0.50b.wgsl', stepsLength: 32, playhead: 10 });
    expect(firstHalf.overlayVisibleSteps).toBe(32);
    expect(firstHalf.uniformRows).toBe(32);
    expect(firstHalf.overlayTotalInstances).toBe(32 * 5);
    expect(firstHalf.rowOffset).toBe(0);
    expect(firstHalf.horizontal).toBeNull();
    expect(firstHalf.layoutLabel).toBe('CIRCULAR');

    // The old cap drew rows 0–31 only and pinned the playhead to row 31 for rows 32–63.
    const secondHalf = resolveOverlayLayout({ ...base, shaderFile: 'patternv0.50b.wgsl', stepsLength: 32, playhead: 47.25 });
    expect(secondHalf.rowOffset).toBe(32);
    expect(secondHalf.localPlayhead).toBeCloseTo(15.25, 6);
  });

  it('circular shaders show the whole 64-row pattern at the default', () => {
    for (const shaderFile of ['patternv0.30b.wgsl', 'patternv0.46.wgsl', 'patternv0.50b.wgsl', 'patternv0.45b.wgsl']) {
      const layout = resolveOverlayLayout({ ...base, shaderFile, playhead: 63.9 });
      expect(layout.uniformRows, shaderFile).toBe(64);
      expect(layout.rowOffset, shaderFile).toBe(0);
      expect(layout.localPlayhead, shaderFile).toBeCloseTo(63.9, 6);
    }
  });
});

describe('resolveShaderDisplayWindow', () => {
  it('pages paging shaders and leaves fixed-view shaders the whole pattern', () => {
    expect(resolveShaderDisplayWindow('patternv0.50b.wgsl', 64, 32, 40)).toMatchObject({ start: 32, slots: 32 });
    expect(resolveShaderDisplayWindow('patternv0.42.wgsl', 64, 32, 40)).toMatchObject({ start: 32, slots: 32 });
    // v0.43 scrolls its own 32-row view over the whole pattern.
    expect(resolveShaderDisplayWindow('patternv0.43.wgsl', 64, 16, 40)).toMatchObject({
      start: 0,
      slots: 64,
      localPlayhead: 40,
    });
  });
});
