/**
 * Shared row-window + WebGL hybrid overlay layout — keeps every renderer on the same rows.
 * Used by frameDraw / WebGPURenderer (WebGPU), useWebGLOverlay and WebGL2PatternRenderer (GLSL).
 *
 * The display-steps window (utils/displaySteps.ts) is resolved here against the
 * shader registry: a paging shader sees `slots` rows starting at `start`, with a
 * page-relative playhead, on every backend.
 */
import { resolveShaderMeta } from './shaderRegistry';
import {
  LAYOUT_MODES,
  calculateHorizontalCellSize,
  getLayoutModeFromShader,
  type LayoutMode,
} from './geometryConstants';
import { usesDisplayStepsPaging } from './shaderVersion';
import { resolveDisplayWindow, type DisplayRowWindow } from './displaySteps';

export type OverlayLayoutInput = {
  shaderFile: string;
  canvasWidth: number;
  canvasHeight: number;
  matrixNumRows: number;
  /** Channel count including padTopChannel header slot when enabled. */
  numChannels: number;
  padTopChannel: boolean;
  /** Display steps (16–256); undefined = DEFAULT_DISPLAY_STEPS. */
  stepsLength?: number | undefined;
  /** Live pattern-relative playhead (fractional rows); picks the page. Defaults to 0. */
  playhead?: number | undefined;
};

export type OverlayHorizontalMetrics = {
  cellW: number;
  cellH: number;
  offsetX: number;
  offsetY: number;
  dataChannels: number;
  hasHeaderRow: boolean;
};

export type ResolvedOverlayLayout = {
  layoutMode: LayoutMode;
  /** Debug label: `${slots}-STEP` for horizontal shaders, `CIRCULAR` otherwise. */
  layoutLabel: string;
  /** Row slots per page (= window.slots). */
  stepsPerPage: number;
  /** Step slots instanced in the WebGL overlay pass. */
  overlayVisibleSteps: number;
  overlayTotalInstances: number;
  /** Value for u_rows / WGSL numRows: the window's slot count. */
  uniformRows: number;
  /** First pattern row of the window (u_rowOffset). */
  rowOffset: number;
  /** Playhead relative to the window (u_playhead / WGSL playheadRow). */
  localPlayhead: number;
  window: DisplayRowWindow;
  horizontal: OverlayHorizontalMetrics | null;
};

/** Header-row Y remap — only v0.40-style shaders (matches WGSL gridRect.y >= 0.15). */
export function horizontalPadRowRemapEnabled(shaderFile: string, padTopChannel: boolean): boolean {
  if (!padTopChannel) return false;
  return resolveShaderMeta(shaderFile).horizontalPadRowRemap;
}

/**
 * The rows `shaderFile` shows: a display-steps page for a paging shader, the whole
 * pattern for one that keeps its own row view (`displayStepsPaging: false`).
 */
export function resolveShaderDisplayWindow(
  shaderFile: string,
  matrixNumRows: number,
  stepsLength: number | undefined,
  playhead: number,
): DisplayRowWindow {
  return resolveDisplayWindow(matrixNumRows, stepsLength, playhead, usesDisplayStepsPaging(shaderFile));
}

export function resolveOverlayLayout(input: OverlayLayoutInput): ResolvedOverlayLayout {
  const window = resolveShaderDisplayWindow(
    input.shaderFile,
    input.matrixNumRows,
    input.stepsLength,
    input.playhead ?? 0,
  );
  const slots = window.slots;

  let layoutMode = getLayoutModeFromShader(input.shaderFile);
  const isHorizontal = layoutMode !== LAYOUT_MODES.CIRCULAR;
  if (isHorizontal) {
    // The GLSL only distinguishes horizontal from circular (u_rows carries the page size);
    // HORIZONTAL_64 is kept for the 64-slot page so existing debug readers stay meaningful.
    layoutMode = slots === 64 ? LAYOUT_MODES.HORIZONTAL_64 : LAYOUT_MODES.HORIZONTAL_32;
  }

  let horizontal: OverlayHorizontalMetrics | null = null;
  if (isHorizontal) {
    const hasHeaderRow = horizontalPadRowRemapEnabled(input.shaderFile, input.padTopChannel);
    const metrics = calculateHorizontalCellSize(
      input.canvasWidth,
      input.canvasHeight,
      slots,
      input.numChannels,
      hasHeaderRow,
    );
    horizontal = {
      cellW: metrics.cellW,
      cellH: metrics.cellH,
      offsetX: metrics.offsetX,
      offsetY: metrics.offsetY,
      dataChannels: metrics.dataChannels,
      hasHeaderRow,
    };
  }

  return {
    layoutMode,
    layoutLabel: isHorizontal ? `${slots}-STEP` : 'CIRCULAR',
    stepsPerPage: slots,
    overlayVisibleSteps: slots,
    overlayTotalInstances: slots * input.numChannels,
    uniformRows: slots,
    rowOffset: window.start,
    localPlayhead: window.localPlayhead,
    window,
    horizontal,
  };
}
