import type { ChannelShadowState, PatternMatrix } from '../../../types';
import type { WebGPURenderParams } from '../params';
import { resolveLiveChannels } from '../params';
import type { WebGL2DebugConfig } from '../types';
import { packPatternMatrixHighPrecision } from '../../../utils/gpuPacking';
import {
  GRID_RECT,
  calculateCapScale,
  getPolarRadii,
  LAYOUT_MODES,
  usesCircularRowPaging,
} from '../../../utils/geometryConstants';
import { resolveOverlayLayout, horizontalPadRowRemapEnabled } from '../../../utils/overlayLayout';
import { getShaderMeta, resolveShaderMeta } from '../../../utils/shaderRegistry';
import {
  usesStrictPlayheadSustainMode,
  usesWebGLOverlayHorizontal,
} from '../../../utils/shaderVersion';
import { versionedAssetUrl } from '../../../utils/assetUrl';
import { CHASSIS_VERTEX, CHASSIS_FRAGMENT } from './shaders/chassis';
import { buildVertexShader, buildPatternFragmentShader } from './shaders/pattern';
import { WebGL2Bloom } from './WebGL2Bloom';
import { debugModeToUniform, createDebugConfig } from './debugModes';
import { wantsDrawingBufferReadback, watchWebGLContextLoss } from '../../../utils/webglContext';

const DEFAULT_ROWS = 64;
const DEFAULT_CHANNELS = 4;

type GLProgram = {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
};

type PatternResources = {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  cellTexture: WebGLTexture;
  stateTexture: WebGLTexture;
  capTexture: WebGLTexture;
  uniforms: Record<string, WebGLUniformLocation | null>;
};

function compileShader(gl: WebGL2RenderingContext, type: number, src: string, label: string): WebGLShader {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s) ?? 'unknown';
    gl.deleteShader(s);
    throw new Error(`${label} shader error: ${log}`);
  }
  return s;
}

function linkProgram(gl: WebGL2RenderingContext, vs: WebGLShader, fs: WebGLShader, label: string): WebGLProgram {
  const p = gl.createProgram()!;
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(p) ?? 'unknown';
    gl.deleteProgram(p);
    throw new Error(`${label} link error: ${log}`);
  }
  return p;
}

export interface WebGL2RendererInitOptions {
  /**
   * Keep the drawing buffer after compositing, so a `readPixels()` from a later task sees the
   * last frame. Costs a full-buffer copy per frame — defaults to `wantsDrawingBufferReadback()`
   * (automation / `?debug=readback` only).
   */
  preserveDrawingBuffer?: boolean;
  /** The GL context was lost: frames are skipped (no GL calls) until it is restored. */
  onContextLost?: () => void;
  /**
   * The context was restored and every GL resource re-created (`error === null`), or the
   * re-creation threw (`error` set; the renderer stays idle).
   */
  onContextRestored?: (error: string | null) => void;
}

/** Context-loss bookkeeping (debug panel / tests). */
export interface WebGL2ContextState {
  lost: boolean;
  losses: number;
  restores: number;
  /** Frames actually drawn — skipped frames while the context is lost do not count. */
  frames: number;
}

/** GL errors drained after a restore, so the first frame does not report a stale one. */
const MAX_DRAINED_GL_ERRORS = 8;

function collectUniforms(gl: WebGL2RenderingContext, program: WebGLProgram, names: string[]): Record<string, WebGLUniformLocation | null> {
  const out: Record<string, WebGLUniformLocation | null> = {};
  for (const n of names) out[n] = gl.getUniformLocation(program, n);
  return out;
}

/**
 * Full-scene WebGL2 pattern renderer — reference implementation for WebGPU WGSL shaders.
 * Renders chassis background + instanced LED lens caps + optional bloom.
 *
 * Survives context loss (#492): on `webglcontextlost` it stops issuing GL calls and forgets
 * (never deletes) its GL objects; on `webglcontextrestored` it rebuilds programs, VAOs, buffers,
 * textures and the bloom FBOs on the same context and resumes. Loaded lazily: only the
 * `?webgl2=1` / failure-card opt-in constructs it (`useWebGL2PatternRender`).
 */
export class WebGL2PatternRenderer {
  private gl: WebGL2RenderingContext | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private chassis: GLProgram | null = null;
  private chassisVao: WebGLVertexArrayObject | null = null;
  private chassisBuffer: WebGLBuffer | null = null;
  private pattern: PatternResources | null = null;
  private bloom: WebGL2Bloom | null = null;
  private stateData = new Float32Array(0);
  private shaderFile = '';
  private debug: WebGL2DebugConfig = createDebugConfig();
  private scrollOffset = 0;
  private lastTimeSec = 0;
  /** Last matrix uploaded to the cell texture — repack only when it (or its shape) changes. */
  private uploadedCells: { matrix: PatternMatrix; padTop: boolean; cols: number; rows: number } | null = null;
  private options: WebGL2RendererInitOptions = {};
  private unwatchContext: (() => void) | null = null;
  private contextLost = false;
  private contextStats = { losses: 0, restores: 0, frames: 0 };
  /** Lens-cap image: loaded once, uploaded into every new cap texture (init and each restore). */
  private capImage: HTMLImageElement | null = null;

  init(canvas: HTMLCanvasElement, shaderFile: string, options: WebGL2RendererInitOptions = {}): boolean {
    this.destroy();
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      premultipliedAlpha: false,
      antialias: true,
      // Only automation reads pixels after the frame was composited (#346 smoke guard); everyone
      // else skips the per-frame copy.
      preserveDrawingBuffer: options.preserveDrawingBuffer ?? wantsDrawingBufferReadback(),
    });
    if (!gl) return false;

    this.gl = gl;
    this.canvas = canvas;
    this.shaderFile = shaderFile;
    this.options = options;
    this.unwatchContext = watchWebGLContextLoss(canvas, {
      onLost: () => this.handleContextLost(),
      onRestored: () => this.handleContextRestored(),
    });

    if (gl.isContextLost()) {
      // Every create* call would return null; the resources are built once the context is back.
      this.contextLost = true;
      return true;
    }
    this.createResources(gl, canvas);
    return true;
  }

  /** Build every GL object this renderer owns. Throws on a shader compile/link failure. */
  private createResources(gl: WebGL2RenderingContext, canvas: HTMLCanvasElement): void {
    this.initChassis(gl);
    this.initPattern(gl, this.shaderFile);
    this.bloom = new WebGL2Bloom(gl);
    this.bloom.resize(canvas.width, canvas.height);
    gl.enable(gl.BLEND);
    // The cell texture is new: repack the matrix on the next frame.
    this.uploadedCells = null;
  }

  private handleContextLost(): void {
    if (this.contextLost) return;
    this.contextLost = true;
    this.contextStats.losses += 1;
    // The objects died with the context; deleting them later would only raise GL errors.
    this.forgetResources();
    this.options.onContextLost?.();
  }

  private handleContextRestored(): void {
    const gl = this.gl;
    const canvas = this.canvas;
    if (!gl || !canvas || !this.contextLost) return;
    this.contextLost = false;
    for (let i = 0; i < MAX_DRAINED_GL_ERRORS && gl.getError() !== gl.NO_ERROR; i++) {
      /* drain CONTEXT_LOST_WEBGL & co. */
    }
    let error: string | null = null;
    try {
      this.createResources(gl, canvas);
      this.contextStats.restores += 1;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      this.deleteResources(gl);
      this.forgetResources();
    }
    this.options.onContextRestored?.(error);
  }

  isContextLost(): boolean {
    return this.contextLost;
  }

  getContextState(): WebGL2ContextState {
    return { lost: this.contextLost, ...this.contextStats };
  }

  private initChassis(gl: WebGL2RenderingContext): void {
    const vs = compileShader(gl, gl.VERTEX_SHADER, CHASSIS_VERTEX, 'chassis-vs');
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, CHASSIS_FRAGMENT, 'chassis-fs');
    const program = linkProgram(gl, vs, fs, 'chassis');
    this.chassis = {
      program,
      uniforms: collectUniforms(gl, program, [
        'u_resolution', 'u_timeSec', 'u_dimFactor', 'u_themeBlend',
        'u_vignetteStrength', 'u_filmGrain', 'u_invertMix', 'u_nightPreset',
        'u_innerRadius', 'u_outerRadius', 'u_layoutMode',
      ]),
    };
    this.chassisVao = gl.createVertexArray();
    this.chassisBuffer = gl.createBuffer();
    gl.bindVertexArray(this.chassisVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.chassisBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }

  private initPattern(gl: WebGL2RenderingContext, shaderFile: string): void {
    const useNoteSustainTailMode = usesStrictPlayheadSustainMode(shaderFile);
    const isV021 = usesWebGLOverlayHorizontal(shaderFile);
    const useCircularPaging = usesCircularRowPaging(shaderFile);
    const useHeaderRowRemap = horizontalPadRowRemapEnabled(shaderFile, resolveShaderMeta(shaderFile).padTopChannel);
    const vsSource = buildVertexShader(useNoteSustainTailMode, isV021, useCircularPaging, useHeaderRowRemap);
    const fsSource = buildPatternFragmentShader(useNoteSustainTailMode, isV021);

    const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource, 'pattern-vs');
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource, 'pattern-fs');
    const program = linkProgram(gl, vs, fs, 'pattern');

    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const buffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -0.5, -0.5, 0.5, -0.5, -0.5, 0.5,
      -0.5, 0.5, 0.5, -0.5, 0.5, 0.5,
    ]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const cellTexture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, cellTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

    const stateTexture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, stateTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

    const capTexture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, capTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    this.pattern = {
      program,
      vao,
      buffer,
      cellTexture,
      stateTexture,
      capTexture,
      uniforms: collectUniforms(gl, program, [
        'u_resolution', 'u_cellSize', 'u_offset', 'u_cols', 'u_rows', 'u_playhead', 'u_rowOffset',
        'u_layoutMode', 'u_invertChannels', 'u_cellData', 'u_channelState',
        'u_capTexture', 'u_bloomIntensity', 'u_timeSec', 'u_innerRadius', 'u_outerRadius',
        'u_debugMode',
      ]),
    };
    gl.bindVertexArray(null);
    this.loadCapImage();
    this.uploadCapTexture();
  }

  private loadCapImage(): void {
    if (this.capImage) return;
    const img = new Image();
    img.onload = () => this.uploadCapTexture();
    img.src = versionedAssetUrl('unlit-button.png');
    this.capImage = img;
  }

  /** Upload the cap image into the *current* cap texture (a restore replaced the old one). */
  private uploadCapTexture(): void {
    const gl = this.gl;
    const img = this.capImage;
    const texture = this.pattern?.capTexture;
    if (!gl || this.contextLost || !texture || !img || !img.complete || img.naturalWidth === 0) return;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
  }

  resize(width: number, height: number): void {
    this.bloom?.resize(width, height);
  }

  setDebugConfig(config: Partial<WebGL2DebugConfig>): void {
    this.debug = { ...this.debug, ...config };
  }

  getDebugConfig(): WebGL2DebugConfig {
    return { ...this.debug };
  }

  setCRT(enabled: boolean): void {
    this.bloom?.setCRT(enabled);
  }

  render(
    params: WebGPURenderParams,
    padTopChannel: boolean,
    liteMode: boolean,
    onDebug?: (info: { layoutMode: string; uniforms: Record<string, number | string>; errors: string[] }) => void,
  ): void {
    const gl = this.gl;
    const canvas = this.canvas;
    // Lost context: no GL calls at all until `webglcontextrestored` has rebuilt the resources.
    if (!gl || !canvas || this.contextLost || !this.chassis || !this.pattern) return;

    const errors: string[] = [];
    const uniformVals: Record<string, number | string> = {};

    const useBloom = !this.debug.skipBloom && !liteMode;
    const meta = getShaderMeta(this.shaderFile);
    const bloomProfile = meta?.bloomProfile;

    if (useBloom && bloomProfile && this.bloom) {
      this.bloom.setBloomParams(params.bloomIntensity, params.bloomThreshold);
      this.bloom.bindSceneTarget();
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvas.width, canvas.height);
    }

    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const { layoutMode, layoutLabel: layoutModeName } = resolveOverlayLayout({
      shaderFile: this.shaderFile,
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
      matrixNumRows: params.matrix?.numRows ?? DEFAULT_ROWS,
      numChannels: params.padTopChannel
        ? (params.matrix?.numChannels ?? DEFAULT_CHANNELS) + 1
        : (params.matrix?.numChannels ?? DEFAULT_CHANNELS),
      padTopChannel,
      stepsLength: params.stepsLength,
    });

    this.drawChassis(gl, params, layoutMode, uniformVals);
    this.drawPattern(gl, params, padTopChannel, layoutMode, layoutModeName, uniformVals, errors);

    if (useBloom && bloomProfile && this.bloom) {
      this.bloom.compositeToScreen();
    }

    this.contextStats.frames += 1;
    onDebug?.({ layoutMode: layoutModeName, uniforms: uniformVals, errors });
  }

  private drawChassis(
    gl: WebGL2RenderingContext,
    params: WebGPURenderParams,
    layoutMode: number,
    uniformVals: Record<string, number | string>,
  ): void {
    const chassis = this.chassis!;
    const canvas = this.canvas!;

    gl.useProgram(chassis.program);
    gl.bindVertexArray(this.chassisVao);

    const setF = (name: string, ...args: [number] | [number, number]) => {
      const loc = chassis.uniforms[name];
      if (!loc) return;
      if (args.length === 1) gl.uniform1f(loc, args[0]!);
      else gl.uniform2f(loc, args[0]!, args[1]!);
    };
    const setI = (name: string, v: number) => {
      const loc = chassis.uniforms[name];
      if (loc) gl.uniform1i(loc, v);
    };

    setF('u_resolution', canvas.width, canvas.height);
    setF('u_timeSec', params.timeSec || performance.now() / 1000);
    setF('u_dimFactor', params.dimFactor ?? 1);
    setF('u_themeBlend', params.themeBlend ?? 0);
    setF('u_vignetteStrength', params.vignetteStrength ?? 0);
    setF('u_filmGrain', params.filmGrain ?? 0);
    setF('u_invertMix', params.invertMix ?? 0);
    setI('u_nightPreset', params.nightPreset ?? 0);
    const { innerRadius, outerRadius } = getPolarRadii(canvas.width, canvas.height, this.shaderFile);
    setF('u_innerRadius', innerRadius);
    setF('u_outerRadius', outerRadius);
    setI('u_layoutMode', layoutMode === LAYOUT_MODES.CIRCULAR ? 1 : 0);

    uniformVals['chassis_themeBlend'] = (params.themeBlend ?? 0).toFixed(2);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.bindVertexArray(null);
  }

  private drawPattern(
    gl: WebGL2RenderingContext,
    params: WebGPURenderParams,
    padTopChannel: boolean,
    layoutMode: number,
    layoutModeName: string,
    uniformVals: Record<string, number | string>,
    errors: string[],
  ): void {
    const res = this.pattern!;
    const canvas = this.canvas!;
    const matrix = params.matrix;
    if (!matrix) return;

    const rawCols = matrix.numChannels || DEFAULT_CHANNELS;
    const cols = padTopChannel ? rawCols + 1 : rawCols;
    const rows = matrix.numRows || DEFAULT_ROWS;

    // Upload cell texture. Packing runs the CPU DURA pass and allocates per cell, so — like the
    // WebGPU path (`updateMatrix`) — only repack when the matrix identity or its shape changes.
    const up = this.uploadedCells;
    gl.bindTexture(gl.TEXTURE_2D, res.cellTexture);
    if (!up || up.matrix !== matrix || up.padTop !== padTopChannel || up.cols !== cols || up.rows !== rows) {
      const { packedData } = packPatternMatrixHighPrecision(matrix, padTopChannel);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32UI, cols, rows, 0, gl.RG_INTEGER, gl.UNSIGNED_INT, packedData);
      this.uploadedCells = { matrix, padTop: padTopChannel, cols, rows };
    }

    // Upload channel state
    const requiredSize = cols * 2 * 4;
    if (this.stateData.length !== requiredSize) {
      this.stateData = new Float32Array(requiredSize);
    }
    const chans = resolveLiveChannels(params);
    const startIdx = padTopChannel ? 1 : 0;
    if (startIdx === 1) {
      for (let j = 0; j < 4; j++) {
        this.stateData[j] = 0;
        this.stateData[cols * 4 + j] = 0;
      }
    }
    for (let i = 0; i < (matrix.numChannels || DEFAULT_CHANNELS); i++) {
      const ch: ChannelShadowState = chans[i] ?? {
        volume: 0, pan: 0.5, freq: 440, trigger: 0, noteAge: 1000,
        activeEffect: 0, effectValue: 0, isMuted: 0,
      };
      const colIdx = i + startIdx;
      const r0 = colIdx * 4;
      this.stateData[r0] = ch.volume ?? 0;
      this.stateData[r0 + 1] = ch.pan ?? 0.5;
      this.stateData[r0 + 2] = ch.freq ?? 440;
      this.stateData[r0 + 3] = ch.trigger ?? 0;
      const r1 = (cols + colIdx) * 4;
      this.stateData[r1] = ch.noteAge ?? 1000;
      this.stateData[r1 + 1] = ch.activeEffect ?? 0;
      this.stateData[r1 + 2] = ch.effectValue ?? 0;
      this.stateData[r1 + 3] = ch.isMuted ?? 0;
    }
    gl.bindTexture(gl.TEXTURE_2D, res.stateTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, cols, 2, 0, gl.RGBA, gl.FLOAT, this.stateData);

    gl.useProgram(res.program);
    gl.bindVertexArray(res.vao);

    const livePlayhead = this.resolvePlayhead(params);
    const overlayLayout = resolveOverlayLayout({
      shaderFile: this.shaderFile,
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
      matrixNumRows: rows,
      numChannels: cols,
      padTopChannel,
      stepsLength: params.stepsLength,
      playhead: livePlayhead,
    });
    // layoutMode passed from render() matches overlayLayout.layoutMode. The display-steps
    // page: u_playhead is relative to its first row (u_rowOffset).
    const pagePlayhead = overlayLayout.localPlayhead;
    uniformVals['u_playhead'] = pagePlayhead.toFixed(2);
    uniformVals['u_rowOffset'] = overlayLayout.rowOffset;

    let effectiveCellW = params.cellWidth;
    let effectiveCellH = params.cellHeight;
    let offsetX = 0;
    let offsetY = 0;

    if (overlayLayout.horizontal) {
      effectiveCellW = overlayLayout.horizontal.cellW;
      effectiveCellH = overlayLayout.horizontal.cellH;
      offsetX = overlayLayout.horizontal.offsetX;
      offsetY = overlayLayout.horizontal.offsetY;
    }

    const { innerRadius, outerRadius } = getPolarRadii(canvas.width, canvas.height, this.shaderFile);

    const u = res.uniforms;
    if (u.u_resolution) gl.uniform2f(u.u_resolution, canvas.width, canvas.height);
    if (u.u_cols) gl.uniform1f(u.u_cols, cols);
    if (u.u_rows) gl.uniform1f(u.u_rows, overlayLayout.uniformRows);
    if (u.u_playhead) gl.uniform1f(u.u_playhead, pagePlayhead);
    if (u.u_rowOffset) gl.uniform1f(u.u_rowOffset, overlayLayout.rowOffset);
    if (u.u_invertChannels) gl.uniform1i(u.u_invertChannels, params.invertChannels ? 1 : 0);
    if (u.u_bloomIntensity) gl.uniform1f(u.u_bloomIntensity, params.bloomIntensity ?? 1);
    if (u.u_timeSec) gl.uniform1f(u.u_timeSec, params.timeSec || performance.now() / 1000);
    if (u.u_innerRadius) gl.uniform1f(u.u_innerRadius, innerRadius);
    if (u.u_outerRadius) gl.uniform1f(u.u_outerRadius, outerRadius);
    if (u.u_offset) gl.uniform2f(u.u_offset, offsetX, offsetY);
    if (u.u_cellSize) gl.uniform2f(u.u_cellSize, effectiveCellW, effectiveCellH);
    if (u.u_layoutMode) gl.uniform1i(u.u_layoutMode, layoutMode);
    if (u.u_debugMode) gl.uniform1i(u.u_debugMode, debugModeToUniform(this.debug.mode));

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, res.cellTexture);
    if (u.u_cellData) gl.uniform1i(u.u_cellData, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, res.stateTexture);
    if (u.u_channelState) gl.uniform1i(u.u_channelState, 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, res.capTexture);
    if (u.u_capTexture) gl.uniform1i(u.u_capTexture, 2);

    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    uniformVals['capScale'] = calculateCapScale(effectiveCellW, effectiveCellH, pixelRatio).toFixed(1);
    uniformVals['GRID_RECT'] = `${GRID_RECT.x}, ${GRID_RECT.y}, ${GRID_RECT.w}, ${GRID_RECT.h}`;
    uniformVals['renderer'] = 'webgl2';
    uniformVals['debugMode'] = this.debug.mode;

    gl.blendFunc(gl.SRC_ALPHA, gl.ONE);

    const totalInstances = overlayLayout.overlayTotalInstances;
    uniformVals['totalInstances'] = totalInstances;
    uniformVals['layoutMode'] = layoutModeName;

    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, totalInstances);
    gl.bindVertexArray(null);

    const err = gl.getError();
    if (err !== gl.NO_ERROR) errors.push(`GL error 0x${err.toString(16)}`);
  }

  private resolvePlayhead(params: WebGPURenderParams): number {
    const base = params.playbackStateRef?.current?.playheadRow ?? params.playheadRow;
    if (this.debug.scrollSpeed === 1) return base;

    const now = performance.now() / 1000;
    if (this.lastTimeSec > 0) {
      const dt = (now - this.lastTimeSec) * this.debug.scrollSpeed;
      this.scrollOffset += dt * (params.bpm / 60) * 0.25;
    }
    this.lastTimeSec = now;
    const rows = params.matrix?.numRows ?? DEFAULT_ROWS;
    return (base + this.scrollOffset) % rows;
  }

  /**
   * RGBA readback of the default framebuffer (bottom-left origin). From a later task than the
   * frame (e.g. Playwright `page.evaluate`) this needs `preserveDrawingBuffer`: on under
   * automation / `?debug=readback`, see `wantsDrawingBufferReadback()`.
   */
  readPixels(): Uint8Array | null {
    const gl = this.gl;
    const canvas = this.canvas;
    if (!gl || !canvas || this.contextLost) return null;
    const buf = new Uint8Array(canvas.width * canvas.height * 4);
    gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    return buf;
  }

  getCanvas(): HTMLCanvasElement | null {
    return this.canvas;
  }

  /** Delete every GL object (live context only). */
  private deleteResources(gl: WebGL2RenderingContext): void {
    if (this.pattern) {
      gl.deleteProgram(this.pattern.program);
      gl.deleteVertexArray(this.pattern.vao);
      gl.deleteBuffer(this.pattern.buffer);
      gl.deleteTexture(this.pattern.cellTexture);
      gl.deleteTexture(this.pattern.stateTexture);
      gl.deleteTexture(this.pattern.capTexture);
    }
    if (this.chassis) gl.deleteProgram(this.chassis.program);
    if (this.chassisVao) gl.deleteVertexArray(this.chassisVao);
    if (this.chassisBuffer) gl.deleteBuffer(this.chassisBuffer);
    this.bloom?.destroy();
  }

  /** Drop every GL object reference without a GL call (lost context, or after deleting). */
  private forgetResources(): void {
    this.chassis = null;
    this.chassisVao = null;
    this.chassisBuffer = null;
    this.pattern = null;
    this.bloom = null;
    this.uploadedCells = null;
  }

  destroy(): void {
    this.unwatchContext?.();
    this.unwatchContext = null;
    const gl = this.gl;
    if (gl && !this.contextLost && !gl.isContextLost()) this.deleteResources(gl);
    this.forgetResources();
    if (this.capImage) this.capImage.onload = null;
    this.capImage = null;
    this.gl = null;
    this.canvas = null;
    this.options = {};
    this.contextLost = false;
  }
}
