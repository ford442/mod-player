import type { PatternMatrix } from '../../../types';
import type { WebGPURenderParams, DebugInfo } from '../params';
import {
  getLayoutType,
  shouldUseBackgroundPass,
  getBackgroundShaderFile,
  shouldEnableAlphaBlending,
  usesHighPrecisionPacking,
  usesOscilloscope,
  usesInstrumentPalette,
  usesAudioReactive,
  usesAudioReactiveBezel,
  usesGpuSpectrum,
  usesSpectrumBuffer,
  usesVideoPatternTexture,
  usesHdrOutput,
  getShaderEntryPoints,
  type LayoutType,
} from '../../../utils/shaderVersion';
import { getShaderMeta, getLiteRecommendedShader } from '../../../utils/shaderRegistry';
import { alignTo, DEFAULT_ROWS, DEFAULT_CHANNELS } from '../../../utils/gpuPacking';
import { displayWindowKey, type DisplayRowWindow } from '../../../utils/displaySteps';
import {
  initNoteDurationCompute,
  disposeNoteDurationCompute,
  type NoteDurationComputeState,
} from '../../../utils/computeNoteDuration';
import { BLOOM_SCENE_FORMAT, type BloomPostProcessor } from '../../../utils/bloomPostProcessor';
import type React from 'react';
import { GpuResourcePool } from '../../../utils/gpuResourcePool';
import { LruCache } from '../../../utils/lruCache';
import { GpuLifecycle } from '../../../utils/gpuLifecycle';
import { generateEmptyInstrumentPalette, MAX_INSTRUMENT_PALETTE_SIZE } from '../../../utils/instrumentPalette';
import {
  requestWebGPUDevice,
  configureCanvasContext,
  getWebGPUCanvasContext,
  attachDeviceLostHandler,
  probeWebGPUCanvasPresentation,
  resolveCanvasOutput,
  highDynamicRangeQuery,
  HDR_CANVAS_CONFIG,
  WebGPUInitError,
  type CanvasOutput,
  type WebGPUDeviceStatus,
} from '../../../utils/webgpuDevice';
import { markWebGPUSessionFailed } from '../../../utils/webgpuProbe';
import { recordFault } from '../../../utils/faultReport';
import { AUDIO_REACTIVE_UNIFORM_BYTES, OSC_SAMPLE_COUNT } from '../../../utils/audioReactive';
import { fetchShaderSource } from './shaderSource';
import {
  appendGpuError,
  attachUncapturedErrorHandler,
  createCheckedShaderModule,
  createRenderPipelineChecked,
  GPU_ERROR_PREFIX,
} from '../../../utils/gpuShaderCompile';
import {
  createMainBindGroupLayout,
  refreshMainBindGroup,
  SPECTRUM_BACKGROUND_BINDING,
  type BindGroupTextureResources,
} from './bindGroup';
import { loadBezelTexture, ensureButtonTexture, ensureVideoPlaceholder } from './textures';
import {
  uploadCellsBuffer,
  uploadExtendedBuffers,
  syncChannelBuffer,
  assertCellsBufferSize,
  cellsUsage,
  type ExtendedBuffersState,
  type CellsUploadTimings,
} from './matrixBuffers';
import {
  renderWebGPUFrame,
  resolveFrameDisplayWindow,
  PATTERN_PASS_LABEL,
  type FrameDrawScratch,
  type FrameDrawState,
} from './frameDraw';
import {
  ComputeAnalysis,
  COMPUTE_ANALYSIS_PASS_LABEL,
  SPECTRUM_BUFFER_BYTES,
} from './computeAnalysis';
import { GpuTimestampRecorder, deviceHasTimestampQuery } from './timestampQuery';
import {
  isPatternDiagEnabled,
  livePcmSubscribers,
  recordPatternBoundaryEvent,
} from '../../../utils/patternBoundaryDiag';
import { createLogger } from '../../../utils/log';

const log = createLogger('WebGPU');

export interface WebGPURendererCallbacks {
  onDeviceStatus?: (status: WebGPUDeviceStatus) => void;
  onDeviceAcquired?: (acquired: boolean) => void;
  onGpuReady?: (ready: boolean) => void;
  onDeviceLost?: (info: GPUDeviceLostInfo) => void;
  onDebugInfo?: (updater: (prev: DebugInfo) => DebugInfo) => void;
  onWebgpuAvailable?: (available: boolean) => void;
  onDeviceEpochBump?: () => void;
  /** After every canvas configure() (once per device and per output change). */
  onCanvasOutput?: (output: CanvasOutput) => void;
  /**
   * The active shader now wants a different canvas output (the display's
   * dynamic range flipped). The caller re-runs `initShader` for the same
   * shader: it rebuilds the canvas-format pipelines and reconfigures once.
   */
  onCanvasOutputStale?: () => void;
}

export interface WebGPURendererDeps {
  oscTextureRef?: React.MutableRefObject<GPUTexture | null> | undefined;
  bloomProcessorRef?: React.MutableRefObject<BloomPostProcessor | null> | undefined;
}

/**
 * Seconds of uninterrupted rendering after a device (re)init before the
 * device-lost recovery budget is refilled. A GPU that is lost again right after
 * every re-init therefore still exhausts the budget instead of looping forever.
 */
export const DEVICE_STABLE_RESET_MS = 10_000;

interface BuiltShaderPipelines {
  layoutType: LayoutType;
  pipeline: GPURenderPipeline;
  /** BLOOM_SCENE_FORMAT variant for the bloom scene pass; null in lite mode. */
  hdrPipeline: GPURenderPipeline | null;
  bezel: {
    pipeline: GPURenderPipeline;
    hdrPipeline: GPURenderPipeline | null;
    bindLayout: GPUBindGroupLayout;
  } | null;
}

/** Max distinct patterns to keep GPU buffers resident for (see WebGPURenderer.cellsCache). */
const CELLS_CACHE_LIMIT = 12;

/** Bytes per packed cell (PackedA + PackedB u32s) — the row stride of the cells buffer. */
const CELL_BYTES = 8;

/**
 * Key of a packed-cells GPU buffer in the renderer's LRU. It includes the matrix's edit revision:
 * an edit keeps the pattern index, rows and channels, so without it the cache handed back the
 * pre-edit cells until a shader switch or module load.
 */
export function patternCellsCacheKey(
  matrix: Pick<PatternMatrix, 'patternIndex' | 'revision'> | null | undefined,
  numRows: number,
  numChannels: number,
): string {
  return `${matrix?.patternIndex ?? -1}:${numRows}:${numChannels}:r${matrix?.revision ?? 0}`;
}

export class WebGPURenderer {
  device: GPUDevice | null = null;
  context: GPUCanvasContext | null = null;

  private pool: GpuResourcePool | null = null;
  private readonly lifecycle = new GpuLifecycle();
  private renderGeneration = 0;

  private pipeline: GPURenderPipeline | null = null;
  private hdrPipeline: GPURenderPipeline | null = null;
  private bindGroup: GPUBindGroup | null = null;
  private uniformBuffer: GPUBuffer | null = null;
  /** The cells the main bind group reads: `patternCellsBuffer`, or its display-steps page. */
  private cellsBuffer: GPUBuffer | null = null;
  /** Packed cells of the whole current pattern (durations/sustain computed over all its rows). */
  private patternCellsBuffer: GPUBuffer | null = null;
  /** Bumped whenever `patternCellsBuffer` is replaced: the page copy keys on it (pool buffers are recycled). */
  private patternCellsGeneration = 0;
  /** Page-sized copy of `patternCellsBuffer`'s rows, bound while the window is a strict sub-range. */
  private windowCellsBuffer: GPUBuffer | null = null;
  /** `${generation}|${window}|${channels}` of what `windowCellsBuffer` holds. */
  private windowCellsKey = '';
  private rowFlagsBuffer: GPUBuffer | null = null;
  private channelsBuffer: GPUBuffer | null = null;
  private layoutType: LayoutType = 'standard';
  private bezelTextureResources: BindGroupTextureResources | null = null;
  private textureResources: BindGroupTextureResources | null = null;
  private videoTexture: GPUTexture | null = null;
  private renderFrameCount = 0;
  private bezelPipeline: GPURenderPipeline | null = null;
  private bezelHdrPipeline: GPURenderPipeline | null = null;
  private computeState: NoteDurationComputeState | null = null;
  private bezelBindGroup: GPUBindGroup | null = null;
  private bezelBindLayout: GPUBindGroupLayout | null = null;
  private bezelUniformBuffer: GPUBuffer | null = null;
  private instrumentPaletteTexture: GPUTexture | null = null;
  private instrumentPaletteVersion: Uint8Array | null = null;
  private audioReactiveUniformBuffer: GPUBuffer | null = null;
  private preferredCanvasFormat: GPUTextureFormat = 'bgra8unorm';
  /** What the canvas is configured with on the current device; null = not yet. */
  private configuredOutput: CanvasOutput | null = null;
  /** The browser's canvas implements toneMapping (probe); HDR output is gated on it. */
  private toneMappingSupported = false;
  private displayHdr = false;
  private stopHdrWatch: (() => void) | null = null;
  private channelBufferData: ArrayBuffer | null = null;
  private channelDataView: DataView | null = null;
  private shaderFile = '';
  private liteMode = false;
  private detachDeviceLost: (() => void) | null = null;
  private recoveryAttempts = 0;
  /** performance.now() of the device init whose stability we are waiting on; null once the budget was refilled. */
  private deviceStableSince: number | null = null;
  private detachErrorHandler: (() => void) | null = null;
  private readonly maxDeviceLostRecoveries = 3;
  private oscTextureGeneration = 0;
  private boundOscTextureGeneration = -1;
  private computeAnalysis: ComputeAnalysis | null = null;
  private computeAnalysisInit: Promise<void> | null = null;
  /** Whether the active shader opted into GPU audio analysis (ShaderMeta flag). */
  private gpuSpectrumWanted = false;
  /**
   * Zeroed stand-in for the spectrum bins, bound while ComputeAnalysis has not
   * resolved (or never will: lite mode, kernel compile failure). Only exists
   * for `spectrumBuffer` shaders; lives in the pool's 'shader' scope.
   */
  private spectrumPlaceholder: GPUBuffer | null = null;
  /** Spectrum buffer the current bind groups were built over. */
  private boundSpectrumBuffer: GPUBuffer | null = null;
  /** Skip DURA/cells rebuild when the same pattern is already on the GPU. */
  private lastCellsKey = '';
  /**
   * Previously-built cells buffers, keyed by cellsKey, so revisiting a pattern
   * (loops, repeated verse/chorus order slots) skips the CPU repack + GPU DURA
   * compute dispatch that otherwise runs, unthrottled, on every order change.
   * Cleared on shader change (`releaseShaderResources` — same 'matrix' pool
   * scope as these buffers) and whenever a new module finishes loading, so a
   * coincidentally matching cellsKey from a previous song is never reused.
   */
  private readonly cellsCache = new LruCache<string, { buffer: GPUBuffer; timings: CellsUploadTimings }>(
    CELLS_CACHE_LIMIT,
    (_key, entry) => this.pool?.destroyTracked(entry.buffer),
  );
  private wasModuleLoaded = false;
  private timestamps: GpuTimestampRecorder | null = null;

  private readonly scratch: FrameDrawScratch = {
    uniformBufferData: new ArrayBuffer(144),
    uniformUint: new Uint32Array(144),
    uniformFloat: new Float32Array(144),
    bezelBufferData: new ArrayBuffer(128),
    bezelFloat: new Float32Array(128),
    bezelUint: new Uint32Array(128),
    audioReactiveUniformData: new Float32Array(16),
  };

  constructor(
    private readonly deps: WebGPURendererDeps,
    private readonly callbacks: WebGPURendererCallbacks = {},
  ) {
    this.scratch.uniformUint = new Uint32Array(this.scratch.uniformBufferData);
    this.scratch.uniformFloat = new Float32Array(this.scratch.uniformBufferData);
    this.scratch.bezelFloat = new Float32Array(this.scratch.bezelBufferData);
    this.scratch.bezelUint = new Uint32Array(this.scratch.bezelBufferData);
  }

  get renderGenerationRef(): number {
    return this.renderGeneration;
  }

  /** Shader whose pipelines are currently live (may lag a failed switch). */
  get activeShaderFile(): string {
    return this.shaderFile;
  }

  get lifecycleRef(): GpuLifecycle {
    return this.lifecycle;
  }

  private get canvasFormat(): GPUTextureFormat {
    return this.configuredOutput?.format ?? this.preferredCanvasFormat;
  }

  /** The canvas output `shaderFile` should get on this device and display. */
  private resolveCanvasOutputFor(shaderFile: string): CanvasOutput {
    return resolveCanvasOutput({
      preferredFormat: this.preferredCanvasFormat,
      shaderWantsHdr: usesHdrOutput(shaderFile),
      displayHdr: this.displayHdr,
      toneMappingSupported: this.toneMappingSupported,
      liteMode: this.liteMode,
    });
  }

  /** The configured output differs from what the active/next shader wants. */
  private outputDiffers(output: CanvasOutput): boolean {
    const current = this.configuredOutput;
    return !current || current.format !== output.format || current.hdr !== output.hdr;
  }

  /**
   * The only configure() of the live canvas: once per device, then only when
   * the output format changes (HDR on/off). Never for a resize.
   */
  private applyCanvasOutput(output: CanvasOutput): void {
    const { device, context } = this;
    if (!device || !context || !this.outputDiffers(output)) return;
    configureCanvasContext({ device, context, format: output.format, ...(output.hdr ? HDR_CANVAS_CONFIG : {}) });
    this.configuredOutput = output;
    this.callbacks.onCanvasOutput?.(output);
  }

  private stopWatchingDisplay(): void {
    this.stopHdrWatch?.();
    this.stopHdrWatch = null;
  }

  /** True when pipeline, bind group, and oscilloscope texture (if required) are valid. */
  isShaderReady(): boolean {
    const pool = this.pool;
    if (!this.pipeline || !this.bindGroup || !pool || pool.isDisposed) return false;
    if (!this.uniformBuffer || !this.cellsBuffer) return false;
    if (!pool.isAlive(this.uniformBuffer) || !pool.isAlive(this.cellsBuffer)) return false;
    if (usesOscilloscope(this.shaderFile)) {
      const osc = this.deps.oscTextureRef?.current;
      if (!osc || !pool.isAlive(osc)) return false;
      if (this.boundOscTextureGeneration !== this.oscTextureGeneration) return false;
    }
    return true;
  }

  private nullOscTexture(): void {
    if (this.deps.oscTextureRef) {
      this.deps.oscTextureRef.current = null;
    }
    this.oscTextureGeneration += 1;
    this.boundOscTextureGeneration = -1;
  }

  private createOscTexture(device: GPUDevice, pool: GpuResourcePool): void {
    if (!this.deps.oscTextureRef) return;
    this.deps.oscTextureRef.current = pool.track(
      device.createTexture({
        size: [OSC_SAMPLE_COUNT, 1, 1],
        format: 'r32float',
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      }),
      'shader',
    );
    this.oscTextureGeneration += 1;
  }

  private get extendedState(): ExtendedBuffersState {
    return {
      rowFlagsBuffer: this.rowFlagsBuffer,
      channelsBuffer: this.channelsBuffer,
      channelBufferData: this.channelBufferData,
      channelDataView: this.channelDataView,
    };
  }

  private set extendedState(state: ExtendedBuffersState) {
    this.rowFlagsBuffer = state.rowFlagsBuffer;
    this.channelsBuffer = state.channelsBuffer;
    this.channelBufferData = state.channelBufferData;
    this.channelDataView = state.channelDataView;
  }

  private refreshBindGroup(): GPUBindGroup | null {
    const device = this.device;
    const pool = this.pool;
    if (!device || !pool || pool.isDisposed) return null;
    const group = refreshMainBindGroup(
      device,
      pool,
      {
        pipeline: this.pipeline,
        cellsBuffer: this.cellsBuffer,
        uniformBuffer: this.uniformBuffer,
        rowFlagsBuffer: this.rowFlagsBuffer,
        channelsBuffer: this.channelsBuffer,
        textureResources: this.textureResources,
        instrumentPaletteTexture: this.instrumentPaletteTexture,
        audioReactiveUniformBuffer: this.audioReactiveUniformBuffer,
        spectrumBuffer: this.currentSpectrumBuffer(),
        layoutType: this.layoutType,
      },
      this.shaderFile,
      this.deps.oscTextureRef?.current,
    );
    this.bindGroup = group;
    if (group && usesSpectrumBuffer(this.shaderFile)) {
      this.boundSpectrumBuffer = this.currentSpectrumBuffer();
    }
    if (group && usesOscilloscope(this.shaderFile)) {
      this.boundOscTextureGeneration = this.oscTextureGeneration;
    }
    if (import.meta.env.DEV && usesInstrumentPalette(this.shaderFile) && !group) {
      console.warn(
        '[WebGPU] refreshBindGroup: null bind group for instrument-palette shader',
        this.shaderFile,
        { hasPaletteTexture: !!this.instrumentPaletteTexture },
      );
    }
    if (import.meta.env.DEV && usesOscilloscope(this.shaderFile) && !group) {
      console.warn(
        '[WebGPU] refreshBindGroup: null bind group for oscilloscope shader',
        this.shaderFile,
        {
          hasOscTexture: !!this.deps.oscTextureRef?.current,
          oscAlive: this.deps.oscTextureRef?.current
            ? pool.isAlive(this.deps.oscTextureRef.current)
            : false,
        },
      );
    }
    return group;
  }

  /**
   * The spectrum bins a `spectrumBuffer` shader should read right now: the live
   * ComputeAnalysis buffer once it exists, else the zeroed placeholder. Never
   * a destroyed buffer — `ComputeAnalysis.spectrumBuffer` is null once disposed.
   */
  private currentSpectrumBuffer(): GPUBuffer | null {
    return this.computeAnalysis?.spectrumBuffer ?? this.spectrumPlaceholder;
  }

  /**
   * ComputeAnalysis resolves after the first bind groups are built (it compiles
   * asynchronously, off the critical path) and can disappear on teardown. When
   * the buffer a spectrum shader should be reading is no longer the one its bind
   * groups reference, rebuild them — the same pattern the oscilloscope texture
   * uses. No-op for every shader without the flag.
   */
  private syncSpectrumBinding(): void {
    if (!usesSpectrumBuffer(this.shaderFile) || !this.pipeline) return;
    if (this.currentSpectrumBuffer() === this.boundSpectrumBuffer) return;
    this.refreshBezelBindGroup();
    this.refreshBindGroup();
  }

  /**
   * (Re)build the background-pass bind group. Split out of `initShader` so the
   * spectrum binding can be swapped without recompiling the chassis pipeline.
   */
  private refreshBezelBindGroup(): void {
    const device = this.device;
    const pool = this.pool;
    if (!device || !pool || pool.isDisposed) return;
    if (!this.bezelBindLayout || !this.bezelUniformBuffer || !this.bezelTextureResources) return;

    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: this.bezelUniformBuffer } },
      { binding: 1, resource: this.bezelTextureResources.sampler },
      { binding: 2, resource: this.bezelTextureResources.view },
    ];
    if (usesAudioReactiveBezel(this.shaderFile) && this.audioReactiveUniformBuffer) {
      entries.push({ binding: 3, resource: { buffer: this.audioReactiveUniformBuffer } });
    }
    if (usesSpectrumBuffer(this.shaderFile)) {
      const spectrum = this.currentSpectrumBuffer();
      if (!spectrum) return;
      entries.push({
        binding: SPECTRUM_BACKGROUND_BINDING,
        resource: { buffer: spectrum, size: SPECTRUM_BUFFER_BYTES },
      });
    }
    this.bezelBindGroup = device.createBindGroup({ layout: this.bezelBindLayout, entries });
  }

  /** A new packed-pattern buffer: bind it whole until syncDisplayWindow picks the page. */
  private setPatternCells(buffer: GPUBuffer): void {
    this.patternCellsBuffer = buffer;
    this.patternCellsGeneration += 1;
    this.cellsBuffer = buffer;
  }

  /**
   * Bind the display-steps window (utils/displaySteps.ts) for this frame. The whole pattern
   * stays packed in `patternCellsBuffer` (cached per pattern, every note's duration and
   * sustain computed over all of its rows), so a page never truncates a note that started
   * on the previous one. When the window is a strict sub-range of the pattern its rows are
   * copied into a page-sized buffer — one GPU copy, only when the page, pattern or slot
   * count changes — and that buffer is bound; slots past the pattern's end are zeroed.
   * Shaders index cells from 0, so they draw the page with no WGSL change.
   */
  private syncDisplayWindow(params: WebGPURenderParams): DisplayRowWindow {
    const window = resolveFrameDisplayWindow(this.shaderFile, params);
    const device = this.device;
    const pool = this.pool;
    const source = this.patternCellsBuffer;
    if (!device || !pool || pool.isDisposed || !source || !pool.isAlive(source)) return window;

    const numRows = params.matrix?.numRows ?? DEFAULT_ROWS;
    const rawChannels = params.matrix?.numChannels ?? DEFAULT_CHANNELS;
    const numChannels = params.padTopChannel ? rawChannels + 1 : rawChannels;
    let target = source;
    if (numChannels > 0 && (window.start > 0 || window.slots < numRows)) {
      const rowBytes = numChannels * CELL_BYTES;
      const bytes = window.slots * rowBytes;
      let windowBuffer = this.windowCellsBuffer;
      if (!windowBuffer || !pool.isAlive(windowBuffer) || windowBuffer.size !== bytes) {
        pool.destroyTracked(windowBuffer);
        windowBuffer = pool.track(
          device.createBuffer({
            label: 'cells-display-window',
            size: bytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          }),
          'matrix',
        );
        this.windowCellsBuffer = windowBuffer;
        this.windowCellsKey = '';
      }
      const key = `${this.patternCellsGeneration}|${displayWindowKey(window)}|${numChannels}`;
      if (this.windowCellsKey !== key) {
        const srcOffset = window.start * rowBytes;
        // The matrix in params can briefly run ahead of the packed buffer (updateMatrix has
        // not swapped it yet): never read past the source — that slice is zeroed instead.
        const copyBytes = Math.max(0, Math.min(window.filled * rowBytes, source.size - srcOffset));
        const encoder = device.createCommandEncoder({ label: 'cells-display-window' });
        if (copyBytes > 0) encoder.copyBufferToBuffer(source, srcOffset, windowBuffer, 0, copyBytes);
        if (copyBytes < bytes) encoder.clearBuffer(windowBuffer, copyBytes, bytes - copyBytes);
        device.queue.submit([encoder.finish()]);
        this.windowCellsKey = key;
      }
      target = windowBuffer;
    }
    if (this.cellsBuffer !== target) {
      this.cellsBuffer = target;
      this.refreshBindGroup();
    }
    return window;
  }

  releaseShaderResources(): void {
    this.renderGeneration = this.lifecycle.bump();
    this.bindGroup = null;
    this.pipeline = null;
    this.hdrPipeline = null;
    this.bezelBindGroup = null;
    this.bezelBindLayout = null;
    this.bezelPipeline = null;
    this.bezelHdrPipeline = null;
    this.bezelTextureResources = null;
    this.textureResources = null;
    this.instrumentPaletteVersion = null;
    this.spectrumPlaceholder = null;
    this.boundSpectrumBuffer = null;

    const pool = this.pool;
    if (pool && !pool.isDisposed) {
      this.cellsCache.clear();
      if (this.patternCellsBuffer) {
        pool.releaseBuffer('cells', this.patternCellsBuffer, cellsUsage());
      }
      if (this.rowFlagsBuffer) {
        pool.releaseBuffer('rowFlags', this.rowFlagsBuffer, cellsUsage());
      }
      if (this.channelsBuffer) {
        pool.releaseBuffer('channels', this.channelsBuffer, cellsUsage());
      }
      pool.disposeScope('shader');
      pool.disposeScope('matrix');
    }

    this.cellsBuffer = null;
    this.patternCellsBuffer = null;
    this.patternCellsGeneration += 1;
    // Tracked in the 'matrix' scope: disposeScope above destroyed it.
    this.windowCellsBuffer = null;
    this.windowCellsKey = '';
    this.lastCellsKey = '';
    this.uniformBuffer = null;
    this.rowFlagsBuffer = null;
    this.channelsBuffer = null;
    this.bezelUniformBuffer = null;
    this.videoTexture = null;
    this.instrumentPaletteTexture = null;
    this.nullOscTexture();
    this.audioReactiveUniformBuffer = null;
  }

  async initDevice(
    canvas: HTMLCanvasElement,
    glCanvas: HTMLCanvasElement | null,
    syncCanvasSize: (canvas: HTMLCanvasElement, gl: HTMLCanvasElement | null) => void,
    options: {
      liteMode: boolean;
      isCancelled: () => boolean;
      deviceEpoch: number;
      /** Shader the canvas is first configured for (so its first initShader needs no reconfigure). */
      shaderFile?: string;
    },
  ): Promise<void> {
    const { liteMode, isCancelled, deviceEpoch } = options;
    this.liteMode = liteMode;
    this.callbacks.onDeviceStatus?.(deviceEpoch > 0 ? 'lost' : 'initializing');

    const { device, preferredCanvasFormat } = await requestWebGPUDevice({
      liteMode,
      isCancelled,
    });
    if (isCancelled()) {
      try { device.destroy(); } catch { /* ignore */ }
      return;
    }

    const { presents, extendedToneMapping } = await probeWebGPUCanvasPresentation(device, preferredCanvasFormat);
    if (isCancelled()) {
      try { device.destroy(); } catch { /* ignore */ }
      return;
    }
    if (!presents) {
      try { device.destroy(); } catch { /* ignore */ }
      markWebGPUSessionFailed(
        'canvas',
        'WebGPU canvas presentation failed (swapchain does not composite)',
      );
      throw new WebGPUInitError(
        'WebGPU canvas presentation failed (swapchain does not composite)',
        'device-failed',
        false,
      );
    }

    syncCanvasSize(canvas, glCanvas);
    const context = getWebGPUCanvasContext(canvas);

    this.detachDeviceLost?.();
    this.detachDeviceLost = attachDeviceLostHandler(device, {
      onLost: (info, intentional) => {
        if (isCancelled() || intentional) return;
        console.error(`[WebGPU] device lost (reason=${info.reason}): ${info.message}`);
        recordFault({
          kind: 'gpu-device-lost',
          source: 'webgpu',
          message: `device lost (reason=${info.reason}, recovery attempt ${this.recoveryAttempts + 1}): ${info.message}`,
        });
        this.stopWatchingDisplay();
        this.configuredOutput = null;
        this.callbacks.onGpuReady?.(false);
        this.callbacks.onDeviceAcquired?.(false);
        this.lifecycle.bump();
        this.pool?.disposeAll();
        this.pool = null;
        this.disposeAnalysis();
        disposeNoteDurationCompute(this.device);
        this.computeState = null;
        this.device = null;
        this.context = null;
        this.pipeline = null;
        this.hdrPipeline = null;
        this.bezelPipeline = null;
        this.bezelHdrPipeline = null;
        this.bindGroup = null;
        this.nullOscTexture();
        this.detachErrorHandler?.();
        this.detachErrorHandler = null;
        this.deviceStableSince = null;

        if (this.recoveryAttempts >= this.maxDeviceLostRecoveries) {
          markWebGPUSessionFailed(
            'lost',
            `DEVICE-LOST: ${info.reason} — recovery exhausted after ${this.maxDeviceLostRecoveries} attempts`,
          );
          this.callbacks.onDeviceStatus?.('device-failed');
          this.callbacks.onWebgpuAvailable?.(false);
          this.callbacks.onDebugInfo?.((prev) => ({
            ...prev,
            errors: [
              ...prev.errors.filter((e) => !e.startsWith('DEVICE-LOST')),
              `DEVICE-LOST: ${info.reason} — recovery exhausted after ${this.maxDeviceLostRecoveries} attempts`,
            ],
          }));
          return;
        }

        this.recoveryAttempts += 1;
        this.callbacks.onDeviceStatus?.('lost');
        this.callbacks.onDebugInfo?.((prev) => ({
          ...prev,
          errors: [
            ...prev.errors.filter((e) => !e.startsWith('DEVICE-LOST')),
            `DEVICE-LOST: ${info.reason} — recovering (${this.recoveryAttempts}/${this.maxDeviceLostRecoveries})…`,
          ],
        }));
        this.callbacks.onDeviceEpochBump?.();
        this.callbacks.onDeviceLost?.(info);
      },
    });

    this.pool?.disposeAll();
    this.pool = new GpuResourcePool(device);
    this.device = device;
    this.context = context;
    // recoveryAttempts is NOT reset here: renderFrame refills the budget only
    // after DEVICE_STABLE_RESET_MS of frames on this device.
    this.deviceStableSince = performance.now();

    // The one configure() per device (#492). Format changes later come from
    // initShader; resizes never configure.
    this.preferredCanvasFormat = preferredCanvasFormat;
    this.toneMappingSupported = extendedToneMapping;
    const hdrQuery = highDynamicRangeQuery();
    this.displayHdr = !!hdrQuery?.matches;
    this.configuredOutput = null;
    this.applyCanvasOutput(this.resolveCanvasOutputFor(options.shaderFile ?? this.shaderFile));
    // Window moved to a display with a different dynamic range: a format change
    // only if the active shader opted in to HDR output.
    const onDynamicRange = () => {
      this.displayHdr = !!hdrQuery?.matches;
      if (this.outputDiffers(this.resolveCanvasOutputFor(this.shaderFile))) this.callbacks.onCanvasOutputStale?.();
    };
    this.stopWatchingDisplay();
    hdrQuery?.addEventListener('change', onDynamicRange);
    this.stopHdrWatch = () => hdrQuery?.removeEventListener('change', onDynamicRange);

    this.detachErrorHandler?.();
    this.detachErrorHandler = attachUncapturedErrorHandler(device, (message) => {
      if (this.device !== device) return;
      this.callbacks.onDebugInfo?.((prev) => ({
        ...prev,
        errors: appendGpuError(prev.errors, message),
      }));
    });

    // Lite mode stays on the AnalyserNode path and never asks for timestamps.
    this.disposeAnalysis();
    this.callbacks.onDebugInfo?.((prev) => ({
      ...prev,
      gpuTimingStatus: liteMode
        ? 'lite'
        : (deviceHasTimestampQuery(device) ? 'ok' : 'unavailable'),
    }));
    if (!liteMode) {
      this.timestamps = GpuTimestampRecorder.create(device, [
        COMPUTE_ANALYSIS_PASS_LABEL,
        PATTERN_PASS_LABEL,
      ]);
      // Async, and deliberately not awaited: the first few frames run on the
      // CPU path while the compute pipeline compiles.
      this.computeAnalysisInit = ComputeAnalysis.create(device).then((analysis) => {
        if (this.device !== device) {
          analysis?.dispose();
          return;
        }
        this.computeAnalysis = analysis;
        // A shader may already have been selected while this was compiling.
        analysis?.setEnabled(this.gpuSpectrumWanted);
      });
      void this.computeAnalysisInit;
    }

    this.callbacks.onDeviceStatus?.('ready');
    this.callbacks.onDeviceAcquired?.(true);
    this.callbacks.onDebugInfo?.((prev) => ({
      ...prev,
      errors: prev.errors.filter((e) => !e.startsWith('DEVICE-LOST') && !e.startsWith(GPU_ERROR_PREFIX)),
    }));
  }

  /** Release the analysis compute pass and timestamp query set. */
  private disposeAnalysis(): void {
    this.computeAnalysisInit = null;
    this.gpuSpectrumWanted = false;
    this.computeAnalysis?.dispose();
    this.computeAnalysis = null;
    this.timestamps?.dispose();
    this.timestamps = null;
  }

  disposeDevice(): void {
    this.detachDeviceLost?.();
    this.detachDeviceLost = null;
    this.stopWatchingDisplay();
    this.configuredOutput = null;
    this.detachErrorHandler?.();
    this.detachErrorHandler = null;
    this.deviceStableSince = null;
    this.lifecycle.bump();
    this.releaseShaderResources();
    this.disposeAnalysis();
    disposeNoteDurationCompute(this.device);
    this.computeState = null;
    this.pool?.disposeAll();
    this.pool = null;
    if (this.device) {
      try { this.device.destroy(); } catch { /* ignore */ }
    }
    this.device = null;
    this.context = null;
    if (import.meta.env.DEV) {
      log.log('device disposed on unmount');
    }
  }

  /**
   * Compile the shader modules and build every pipeline a shader needs, without
   * touching the live state. Rejects with a readable error on WGSL or pipeline
   * validation failure, so the caller can keep drawing with the previous
   * pipeline. Returns null when cancelled.
   */
  private async buildShaderPipelines(
    device: GPUDevice,
    shaderFile: string,
    canvasFormat: GPUTextureFormat,
    isCancelled: () => boolean,
  ): Promise<BuiltShaderPipelines | null> {
    const shaderSource = await fetchShaderSource(shaderFile);
    if (isCancelled()) return null;
    const module = await createCheckedShaderModule(device, shaderSource, shaderFile);
    if (isCancelled()) return null;

    const layoutType = getLayoutType(shaderFile);
    const bindGroupLayout = createMainBindGroupLayout(device, shaderFile, layoutType);
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
    const entryPoints = getShaderEntryPoints(shaderFile);
    const enableAlphaBlend = shouldEnableAlphaBlending(shaderFile);
    const mainDescriptor = (format: GPUTextureFormat): GPURenderPipelineDescriptor => ({
      layout,
      vertex: { module, entryPoint: entryPoints.vertex },
      fragment: {
        module,
        entryPoint: entryPoints.fragment,
        targets: [{
          format,
          ...(enableAlphaBlend ? {
            blend: {
              color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            },
          } : {}),
        }],
      },
      primitive: { topology: 'triangle-list' },
    });
    // Bloom renders the scene into an HDR texture, so non-lite sessions also
    // get a BLOOM_SCENE_FORMAT variant of each scene pipeline — the same one
    // when the canvas itself is BLOOM_SCENE_FORMAT (HDR output).
    const wantsHdr = !this.liteMode;
    const sameHdr = canvasFormat === BLOOM_SCENE_FORMAT;
    const [pipeline, hdrPipeline] = await Promise.all([
      createRenderPipelineChecked(device, mainDescriptor(canvasFormat), shaderFile),
      wantsHdr && !sameHdr
        ? createRenderPipelineChecked(device, mainDescriptor(BLOOM_SCENE_FORMAT), `${shaderFile} (hdr)`)
        : Promise.resolve(null),
    ]);
    if (isCancelled()) return null;

    let bezel: BuiltShaderPipelines['bezel'] = null;
    if (shouldUseBackgroundPass(shaderFile)) {
      try {
        const backgroundShaderFile = getBackgroundShaderFile(shaderFile);
        const backgroundSource = await fetchShaderSource(backgroundShaderFile);
        if (isCancelled()) return null;
        const bezelModule = await createCheckedShaderModule(device, backgroundSource, backgroundShaderFile);
        if (isCancelled()) return null;
        const bezelBindEntries: GPUBindGroupLayoutEntry[] = [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        ];
        if (usesAudioReactiveBezel(shaderFile)) {
          bezelBindEntries.push({ binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } });
        }
        if (usesSpectrumBuffer(shaderFile)) {
          bezelBindEntries.push({
            binding: SPECTRUM_BACKGROUND_BINDING,
            visibility: GPUShaderStage.FRAGMENT,
            buffer: { type: 'read-only-storage' },
          });
        }
        const bindLayout = device.createBindGroupLayout({ entries: bezelBindEntries });
        const bezelLayout = device.createPipelineLayout({ bindGroupLayouts: [bindLayout] });
        const bezelDescriptor = (format: GPUTextureFormat): GPURenderPipelineDescriptor => ({
          layout: bezelLayout,
          vertex: { module: bezelModule, entryPoint: 'vs' },
          fragment: { module: bezelModule, entryPoint: 'fs', targets: [{ format }] },
          primitive: { topology: 'triangle-list' },
        });
        const [bezelPipeline, bezelHdrPipeline] = await Promise.all([
          createRenderPipelineChecked(device, bezelDescriptor(canvasFormat), backgroundShaderFile),
          wantsHdr && !sameHdr
            ? createRenderPipelineChecked(device, bezelDescriptor(BLOOM_SCENE_FORMAT), `${backgroundShaderFile} (hdr)`)
            : Promise.resolve(null),
        ]);
        bezel = {
          pipeline: bezelPipeline,
          hdrPipeline: wantsHdr && sameHdr ? bezelPipeline : bezelHdrPipeline,
          bindLayout,
        };
      } catch (e) {
        // The chassis is decorative: draw the pattern without it.
        console.warn('Failed to initialize bezel shader', e);
        this.reportShaderError(e);
      }
    }
    if (isCancelled()) return null;

    return { layoutType, pipeline, hdrPipeline: wantsHdr && sameHdr ? pipeline : hdrPipeline, bezel };
  }

  private reportShaderError(error: unknown): void {
    const reason = error instanceof Error ? error.message : String(error);
    this.callbacks.onDebugInfo?.((prev) => ({
      ...prev,
      errors: [...prev.errors.filter((e) => !e.startsWith('SHADER-INIT')), `SHADER-INIT: ${reason}`],
    }));
  }

  async initShader(
    shaderFile: string,
    params: WebGPURenderParams,
    isCancelled: () => boolean,
  ): Promise<void> {
    const device = this.device;
    const pool = this.pool;
    if (!device || !pool || pool.isDisposed) return;

    let activeShaderFile = shaderFile;
    if (!getShaderMeta(activeShaderFile)) {
      const fallbackShader = getLiteRecommendedShader();
      console.warn(`[WebGPU] Shader "${activeShaderFile}" is not registered; falling back to "${fallbackShader}".`);
      activeShaderFile = fallbackShader;
    }

    // Build first, commit second: if the new shader fails to compile or
    // validate, this throws with the previous pipeline, bind groups and
    // buffers still live, so the display keeps drawing instead of going black.
    const cancelledOrStale = () => isCancelled() || pool.isDisposed || this.device !== device;
    const output = this.resolveCanvasOutputFor(activeShaderFile);
    const built = await this.buildShaderPipelines(device, activeShaderFile, output.format, cancelledOrStale);
    if (!built || cancelledOrStale()) return;
    // A format change (HDR on/off) reconfigures here, once — before the old
    // pipelines are released; the same format is a no-op.
    this.applyCanvasOutput(output);

    this.textureResources = null;
    this.bezelTextureResources = null;
    this.releaseShaderResources();
    this.shaderFile = activeShaderFile;

    const layoutType = built.layoutType;
    this.layoutType = layoutType;
    this.pipeline = built.pipeline;
    this.hdrPipeline = built.hdrPipeline;

    const uniformSize = layoutType === 'extended' ? 144 : (layoutType === 'texture' ? 64 : 32);
    this.uniformBuffer = pool.track(
      device.createBuffer({ size: alignTo(uniformSize, 256), usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      'shader',
    );

    if (usesInstrumentPalette(activeShaderFile)) {
      const palette = params.instrumentPalette ?? generateEmptyInstrumentPalette();
      const texture = pool.track(
        device.createTexture({
          size: [MAX_INSTRUMENT_PALETTE_SIZE, 1, 1],
          format: 'rgba8unorm',
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
        }),
        'shader',
      );
      device.queue.writeTexture(
        { texture },
        palette.buffer as ArrayBuffer,
        { bytesPerRow: MAX_INSTRUMENT_PALETTE_SIZE * 4, offset: palette.byteOffset },
        { width: MAX_INSTRUMENT_PALETTE_SIZE, height: 1, depthOrArrayLayers: 1 },
      );
      this.instrumentPaletteTexture = texture;
      this.instrumentPaletteVersion = palette;
    }

    if (usesOscilloscope(activeShaderFile)) {
      this.createOscTexture(device, pool);
    }

    // Only subscribe to the PCM bus while a shader that consumes GPU analysis
    // is on screen — subscribing is what turns on the worklet's PCM stream.
    this.gpuSpectrumWanted = usesGpuSpectrum(activeShaderFile);
    this.computeAnalysis?.setEnabled(this.gpuSpectrumWanted);

    if (usesSpectrumBuffer(activeShaderFile)) {
      // Created before any bind group so the first frame always has something
      // valid to bind. WebGPU zero-initialises buffers: this reads as silence.
      this.spectrumPlaceholder = pool.track(
        device.createBuffer({
          label: 'spectrum-placeholder',
          size: SPECTRUM_BUFFER_BYTES,
          usage: GPUBufferUsage.STORAGE,
        }),
        'shader',
      );
    }

    if (usesAudioReactive(activeShaderFile) || usesAudioReactiveBezel(activeShaderFile)) {
      this.audioReactiveUniformBuffer = pool.track(
        device.createBuffer({
          size: alignTo(AUDIO_REACTIVE_UNIFORM_BYTES, 256),
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        }),
        'shader',
      );
    }

    if (built.bezel) {
      try {
        this.bezelUniformBuffer = pool.track(
          device.createBuffer({ size: alignTo(96, 256), usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
          'shader',
        );
        this.bezelTextureResources = await loadBezelTexture(device, pool, activeShaderFile);
        if (isCancelled() || pool.isDisposed) return;
        this.bezelBindLayout = built.bezel.bindLayout;
        this.bezelPipeline = built.bezel.pipeline;
        this.bezelHdrPipeline = built.bezel.hdrPipeline;
        this.refreshBezelBindGroup();
      } catch (e) {
        console.warn('Failed to initialize bezel shader', e);
      }
    }

    const isHighPrec = usesHighPrecisionPacking(activeShaderFile);
    if (isHighPrec && !this.computeState) {
      try {
        this.computeState = await initNoteDurationCompute(device);
      } catch (e) {
        console.warn('[DURA-001] Compute pipeline init failed, falling back to CPU:', e);
      }
    }

    const { buffer } = uploadCellsBuffer({
      device,
      pool,
      shaderFile: activeShaderFile,
      matrix: params.matrix,
      padTopChannel: params.padTopChannel,
      liteMode: this.liteMode,
      computeState: this.computeState,
      onParityError: (msg) => {
        this.callbacks.onDebugInfo?.((prev) => ({
          ...prev,
          errors: [...prev.errors.filter((e) => !e.startsWith('DURA-PARITY')), msg],
        }));
      },
    });
    this.setPatternCells(buffer);

    const extState = this.extendedState;
    uploadExtendedBuffers({
      device,
      pool,
      matrix: params.matrix,
      params,
      layoutType,
      initEmpty: true,
    }, extState);
    this.extendedState = extState;

    const needsTexture = layoutType === 'texture' || layoutType === 'extended';
    if (needsTexture) {
      if (usesVideoPatternTexture(activeShaderFile)) {
        const { texture, resources } = ensureVideoPlaceholder(device, pool);
        this.videoTexture = texture;
        this.textureResources = resources;
      } else {
        this.textureResources = await ensureButtonTexture(device, pool, activeShaderFile);
      }
    }

    if (isCancelled() || pool.isDisposed) return;
    this.refreshBindGroup();
    if (!this.isShaderReady()) {
      throw new WebGPUInitError(
        `Shader init failed: incomplete bind group for "${activeShaderFile}"`,
        'device-failed',
        true,
      );
    }
    this.renderGeneration = this.lifecycle.bump();
    if (import.meta.env.DEV) {
      pool.logStats('WebGPU shader init');
    }
  }

  updateMatrix(
    matrix: PatternMatrix | null,
    _padTopChannel: boolean,
    params: WebGPURenderParams,
  ): void {
    const device = this.device;
    const pool = this.pool;
    if (!device || !pool || pool.isDisposed) return;

    // A fresh module load invalidates every cached pattern buffer — a
    // coincidentally matching cellsKey from the previous song must never be
    // reused (different pattern content, same patternIndex/numRows/numChannels).
    if (params.isModuleLoaded && !this.wasModuleLoaded) {
      this.cellsCache.clear();
    }
    this.wasModuleLoaded = params.isModuleLoaded;

    const rawChannels = matrix?.numChannels ?? DEFAULT_CHANNELS;
    const numChannels = params.padTopChannel ? rawChannels + 1 : rawChannels;
    if (numChannels <= 0) return;
    const numRows = matrix?.numRows ?? DEFAULT_ROWS;
    const cellsKey = patternCellsCacheKey(matrix, numRows, numChannels);
    if (this.patternCellsBuffer && this.lastCellsKey === cellsKey) {
      return;
    }

    this.renderFrameCount = 0;
    this.renderGeneration = this.lifecycle.bump();

    const diagOn = isPatternDiagEnabled();
    const t0 = diagOn ? performance.now() : 0;

    // Note: the previous cellsBuffer is intentionally NOT released here — it
    // stays alive in cellsCache (keyed by its own cellsKey) so revisiting that
    // pattern later skips the repack/DURA-compute below. Eviction happens in
    // storeCellsCache (LRU cap) or clearCellsCache (shader change / new module).
    const cached = this.cellsCache.get(cellsKey);
    let buffer: GPUBuffer;
    let timings: CellsUploadTimings;
    if (cached && pool.isAlive(cached.buffer)) {
      buffer = cached.buffer;
      timings = { ...cached.timings, packMs: 0, computeMs: 0 };
      this.cellsCache.touch(cellsKey);
    } else {
      const uploaded = uploadCellsBuffer({
        device,
        pool,
        shaderFile: this.shaderFile,
        matrix: params.matrix,
        padTopChannel: params.padTopChannel,
        liteMode: this.liteMode,
        computeState: this.computeState,
        onParityError: (msg) => {
          this.callbacks.onDebugInfo?.((prev) => ({
            ...prev,
            errors: [...prev.errors.filter((e) => !e.startsWith('DURA-PARITY')), msg],
          }));
        },
      });
      buffer = uploaded.buffer;
      timings = uploaded.timings;
      this.cellsCache.set(cellsKey, { buffer, timings: uploaded.timings });
    }
    this.setPatternCells(buffer);
    this.lastCellsKey = cellsKey;

    assertCellsBufferSize(buffer, numRows, numChannels);

    const extState = this.extendedState;
    uploadExtendedBuffers({
      device,
      pool,
      matrix,
      params,
      layoutType: this.layoutType,
      initEmpty: false,
      numChannelsOverride: numChannels,
    }, extState);
    this.extendedState = extState;

    this.renderGeneration = this.lifecycle.bump();
    const refreshed = this.refreshBindGroup();
    if (!refreshed && import.meta.env.DEV) {
      console.warn('[WebGPU] updateMatrix: refreshBindGroup returned null', this.shaderFile);
    }
    if (import.meta.env.DEV) {
      pool.logStats('WebGPU matrix update');
    }

    if (diagOn) {
      recordPatternBoundaryEvent({
        kind: 'gpu-matrix',
        ms: performance.now() - t0,
        at: t0,
        order: matrix?.order,
        rows: numRows,
        channels: numChannels,
        shader: this.shaderFile,
        path: timings.path,
        packMs: timings.packMs,
        computeMs: timings.computeMs,
        liteMode: this.liteMode,
        gpuSpectrum: this.gpuSpectrumWanted,
        pcmSubscribers: livePcmSubscribers(),
        parityReadback: Boolean(import.meta.env.DEV),
      });
    }
  }

  syncChannels(params: WebGPURenderParams): boolean {
    const device = this.device;
    const pool = this.pool;
    if (!device || !pool || pool.isDisposed) return false;
    if (this.layoutType !== 'extended') return false;

    const extState = this.extendedState;
    const recreated = syncChannelBuffer(device, pool, params, extState);
    this.extendedState = extState;
    if (recreated || this.channelsBuffer) {
      this.refreshBindGroup();
    }
    return recreated;
  }

  renderFrame(canvas: HTMLCanvasElement, params: WebGPURenderParams): void {
    const frameGen = this.renderGeneration;
    if (!this.lifecycle.isCurrent(frameGen)) return;

    const device = this.device;
    const pool = this.pool;
    const context = this.context;
    if (!device || !pool || pool.isDisposed || !context || !canvas) return;

    if (this.deviceStableSince !== null && performance.now() - this.deviceStableSince >= DEVICE_STABLE_RESET_MS) {
      this.recoveryAttempts = 0;
      this.deviceStableSince = null;
    }

    // Before the frame snapshot: swap the spectrum placeholder for the live
    // compute buffer the moment it exists (and back if it goes away).
    this.syncSpectrumBinding();
    // ...and bind the display-steps page the playhead is on (a GPU copy on a page flip only).
    const displayWindow = this.syncDisplayWindow(params);

    const frameState: FrameDrawState = {
      pipeline: this.pipeline,
      hdrPipeline: this.hdrPipeline,
      bindGroup: this.bindGroup,
      uniformBuffer: this.uniformBuffer,
      cellsBuffer: this.cellsBuffer,
      channelsBuffer: this.channelsBuffer,
      channelBufferData: this.channelBufferData,
      channelDataView: this.channelDataView,
      layoutType: this.layoutType,
      bezelPipeline: this.bezelPipeline,
      bezelHdrPipeline: this.bezelHdrPipeline,
      bezelBindGroup: this.bezelBindGroup,
      bezelUniformBuffer: this.bezelUniformBuffer,
      instrumentPaletteTexture: this.instrumentPaletteTexture,
      instrumentPaletteVersion: this.instrumentPaletteVersion,
      audioReactiveUniformBuffer: this.audioReactiveUniformBuffer,
      canvasFormat: this.canvasFormat,
      hdrCanvas: this.configuredOutput?.hdr ?? false,
      videoState: {
        videoTexture: this.videoTexture,
        textureResources: this.textureResources,
      },
      renderFrameCount: this.renderFrameCount,
    };

    renderWebGPUFrame({
      device,
      pool,
      lifecycle: this.lifecycle,
      frameGen,
      context,
      canvas,
      shaderFile: this.shaderFile,
      params,
      state: frameState,
      scratch: this.scratch,
      bloomProcessor: this.deps.bloomProcessorRef?.current ?? null,
      oscTextureRef: this.deps.oscTextureRef,
      computeAnalysis: this.computeAnalysis,
      timestamps: this.timestamps,
      displayWindow,
      onRefreshBindGroup: () => {
        this.instrumentPaletteTexture = frameState.instrumentPaletteTexture;
        // updateVideoTexture just destroyed the 1x1 placeholder and made real texture resources. Rebind from
        // those: `this.textureResources` is only copied back after the frame, so refreshing without this built
        // the group on the destroyed placeholder and every later submit failed ("Destroyed texture") — v0.23 /
        // v0.24 drew black (found by the release visual audit, #559).
        this.videoTexture = frameState.videoState.videoTexture;
        this.textureResources = frameState.videoState.textureResources;
        this.refreshBindGroup();
        frameState.bindGroup = this.bindGroup;
      },
      onDebugInfo: (updater) => this.callbacks.onDebugInfo?.(updater),
    });

    this.renderFrameCount = frameState.renderFrameCount;
    this.bindGroup = frameState.bindGroup;
    this.instrumentPaletteTexture = frameState.instrumentPaletteTexture;
    this.instrumentPaletteVersion = frameState.instrumentPaletteVersion;
    this.videoTexture = frameState.videoState.videoTexture;
    this.textureResources = frameState.videoState.textureResources;
  }
}
