/**
 * Display steps on the WebGPU path (utils/displaySteps.ts): WebGPURenderer binds either the
 * whole packed pattern or a page-sized copy of the page the playhead is on, copied only on a
 * page flip, and frameDraw instances exactly that page. Drives the real WebGPURenderer +
 * frameDraw against the recording fake device.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeDevice, installGpuGlobals, type FakeBindGroup, type FakeBuffer } from '../helpers/fakeGpuDevice';

vi.hoisted(() => {
  const g = globalThis as Record<string, unknown>;
  g.GPUBufferUsage ??= { COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128, MAP_READ: 1, QUERY_RESOLVE: 512 };
  g.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
  g.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
});

const env = vi.hoisted(() => ({
  devices: [] as Array<ReturnType<typeof import('../helpers/fakeGpuDevice').createFakeDevice>>,
}));

vi.mock('../../src/renderers/webgpu/shaderSource', () => ({
  fetchShaderSource: vi.fn(async () => '// wgsl'),
}));

vi.mock('../../src/renderers/webgpu/textures', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/renderers/webgpu/textures')>()),
  loadBezelTexture: vi.fn(async () => ({ sampler: { kind: 'sampler' }, view: { kind: 'view' } })),
  ensureButtonTexture: vi.fn(async () => ({ sampler: { kind: 'sampler' }, view: { kind: 'view' } })),
}));

vi.mock('../../utils/webgpuDevice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/webgpuDevice')>();
  return {
    ...actual,
    requestWebGPUDevice: vi.fn(async () => ({
      adapter: {} as GPUAdapter,
      device: env.devices.at(-1)!.device,
      featureLevel: 'core',
      enabledFeatures: [],
      appliedLimits: {},
      preferredCanvasFormat: 'bgra8unorm',
    })),
    probeWebGPUCanvasPresentation: vi.fn(async () => ({ presents: true, extendedToneMapping: false })),
  };
});

import { WebGPURenderer } from '../../src/renderers/webgpu/WebGPURenderer';
import type { WebGPURenderParams } from '../../src/renderers/params';
import type { PatternMatrix } from '../../types';

const CHANNELS = 4;

function matrix(numRows: number): PatternMatrix {
  const rows = Array.from({ length: numRows }, () =>
    Array.from({ length: CHANNELS }, () => ({ note: 0, instrument: 0, volCmd: 0, volVal: 0, effCmd: 0, effVal: 0 })),
  );
  return { order: 0, patternIndex: 0, numRows, numChannels: CHANNELS, rows } as unknown as PatternMatrix;
}

function params(over: Partial<WebGPURenderParams> = {}): WebGPURenderParams {
  return {
    matrix: matrix(64), channels: [], padTopChannel: true, isPlaying: true, bpm: 125, timeSec: 1,
    tickOffset: 0, beatPhase: 0, grooveAmount: 0, kickTrigger: 0, activeChannels: [],
    isModuleLoaded: true, bloomIntensity: 1, bloomThreshold: 0.8, dimFactor: 1, volume: 0.5,
    pan: 0, isLooping: false, invertChannels: false, clickedButton: 0, cellWidth: 120,
    cellHeight: 24, playheadRow: 3, localTime: 0, isHorizontal: false, externalVideoSource: null,
    canvasMetrics: { width: 1024, height: 1024 }, stepsLength: 64, reactiveMode: false,
    ...over,
  } as unknown as WebGPURenderParams;
}

describe('WebGPU display-steps window', () => {
  const canvas = { width: 1024, height: 1024, getContext: () => env.devices.at(-1)!.context } as unknown as HTMLCanvasElement;
  const bindGroups: FakeBindGroup[] = [];

  beforeEach(() => {
    installGpuGlobals();
    vi.stubGlobal('GPUBuffer', { [Symbol.hasInstance]: (v: unknown) => (v as { kind?: string } | null)?.kind === 'buffer' });
    env.devices.length = 0;
    bindGroups.length = 0;
    (window as unknown as Record<string, unknown>).matchMedia = () => ({
      matches: false, addEventListener: () => {}, removeEventListener: () => {},
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, text: async () => '' })));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete (window as unknown as Record<string, unknown>).matchMedia;
  });

  async function setup(shaderFile: string, initial: WebGPURenderParams) {
    const fake = createFakeDevice();
    const createBindGroup = fake.device.createBindGroup.bind(fake.device);
    (fake.device as unknown as { createBindGroup: typeof createBindGroup }).createBindGroup = (desc) => {
      const group = createBindGroup(desc) as unknown as FakeBindGroup;
      bindGroups.push(group);
      return group as unknown as GPUBindGroup;
    };
    env.devices.push(fake);
    const renderer = new WebGPURenderer({ bloomProcessorRef: { current: null } });
    await renderer.initDevice(canvas, null, () => {}, { liteMode: true, isCancelled: () => false, deviceEpoch: 0, shaderFile });
    await renderer.initShader(shaderFile, initial, () => false);
    expect(renderer.isShaderReady()).toBe(true);
    return { fake, renderer };
  }

  /** The cells buffer (binding 0) of the newest main bind group. */
  const boundCells = () => {
    const main = [...bindGroups].reverse().find((g) => g.entries.some((e) => e.binding === 0 && 'buffer' in (e.resource as object)));
    return (main!.entries.find((e) => e.binding === 0)!.resource as unknown as { buffer: FakeBuffer }).buffer;
  };
  const copies = (fake: ReturnType<typeof createFakeDevice>) => fake.ops.filter((o) => o.op === 'copyBufferToBuffer');
  const lastInstances = (fake: ReturnType<typeof createFakeDevice>) =>
    [...fake.ops].reverse().find((o) => o.op === 'draw' && (o.instanceCount ?? 0) > 1) as { instanceCount: number };

  const ROW_BYTES = (CHANNELS + 1) * 8; // padTopChannel + 2 × u32 per cell

  it('binds the whole pattern, no copy, at the default 64 steps (the default shader included)', async () => {
    for (const shaderFile of ['patternv0.30b.wgsl', 'patternv0.50.wgsl']) {
      const { fake, renderer } = await setup(shaderFile, params());
      renderer.renderFrame(canvas, params({ playheadRow: 40.5 }));
      expect(copies(fake), shaderFile).toHaveLength(0);
      expect(boundCells().size, shaderFile).toBe(64 * ROW_BYTES);
      expect(lastInstances(fake).instanceCount, shaderFile).toBe(64 * (CHANNELS + 1));
    }
  });

  it('pages a 64-row pattern at 32 steps, copying only on a page flip', async () => {
    const { fake, renderer } = await setup('patternv0.50.wgsl', params({ stepsLength: 32 }));
    const full = boundCells();

    renderer.renderFrame(canvas, params({ stepsLength: 32, playheadRow: 3 }));
    renderer.renderFrame(canvas, params({ stepsLength: 32, playheadRow: 20 }));
    expect(copies(fake)).toHaveLength(1);
    expect(copies(fake)[0]).toMatchObject({ src: full, srcOffset: 0, size: 32 * ROW_BYTES, dstOffset: 0 });
    const page = boundCells();
    expect(page).not.toBe(full);
    expect(page.size).toBe(32 * ROW_BYTES);
    expect(lastInstances(fake).instanceCount).toBe(32 * (CHANNELS + 1));

    // Second half: the old cap pinned the playhead at row 31 and never drew rows 32–63.
    renderer.renderFrame(canvas, params({ stepsLength: 32, playheadRow: 47.5 }));
    expect(copies(fake)).toHaveLength(2);
    expect(copies(fake)[1]).toMatchObject({ src: full, srcOffset: 32 * ROW_BYTES, size: 32 * ROW_BYTES });
    expect(boundCells()).toBe(page);

    // Back to 64: the whole buffer is bound again, nothing copied.
    renderer.renderFrame(canvas, params({ stepsLength: 64, playheadRow: 47.5 }));
    expect(copies(fake)).toHaveLength(2);
    expect(boundCells()).toBe(full);
  });

  it('zeroes the empty tail of a short last page', async () => {
    const m = matrix(100);
    const { fake, renderer } = await setup('patternv0.30b.wgsl', params({ matrix: m }));
    renderer.updateMatrix(m, true, params({ matrix: m }));
    renderer.renderFrame(canvas, params({ matrix: m, stepsLength: 64, playheadRow: 80 }));
    expect(copies(fake).at(-1)).toMatchObject({ srcOffset: 64 * ROW_BYTES, size: 36 * ROW_BYTES });
    const clear = fake.ops.filter((o) => o.op === 'clearBuffer').at(-1);
    expect(clear).toMatchObject({ offset: 36 * ROW_BYTES, size: 28 * ROW_BYTES });
    expect(lastInstances(fake).instanceCount).toBe(64 * (CHANNELS + 1));
  });

  it('keeps the whole pattern for a shader with its own row view (v0.43)', async () => {
    const { fake, renderer } = await setup('patternv0.43.wgsl', params({ stepsLength: 16 }));
    renderer.renderFrame(canvas, params({ stepsLength: 16, playheadRow: 40 }));
    expect(copies(fake)).toHaveLength(0);
    expect(boundCells().size).toBe(64 * ROW_BYTES);
  });
});
