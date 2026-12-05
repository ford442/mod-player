/**
 * patternv0.55 indicator-cap check (#559): render the shipped WGSL for a fixture with one note-on cell, one
 * sustain cell and one expression-only cell at fixed uniforms, read the TOP-CAP region back with
 * `copyTextureToBuffer` + `mapAsync` (never through a canvas screenshot — headless WebGPU canvases come out
 * black), and assert the colours:
 *
 *   note-on   → blue family  (B > R)      shaders/patternv0.55.wgsl: mix(blueColor, noteColor, 0.45)
 *   sustain   → blue family  (B > R)      mix(blueColor, noteColor, 0.25)
 *   expr-only → amber family (R > B)      amberColor
 *
 * The bottom emitter also turns amber whenever a cell carries an expression, so the sample region is the
 * top-emitter zone only, and the fixture's note-on / sustain cells carry no effect or volume command.
 *
 * Pure geometry + judging live here (unit-tested); `renderFixtureInPage` runs inside the browser.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandShader } from '../sync-shaders.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const V055_SHADER_FILE = 'patternv0.55.wgsl';

/**
 * Fixture layout. v0.55 reserves channel 0 as the indicator ring (padTopChannel), so music cells are on
 * channel 1. Rows are chosen away from the playhead (row 5) and away from the bottom of the dial, where the
 * fragment shader discards everything below 88 % of the canvas height.
 */
export const FIXTURE = {
  canvas: 1536,
  numRows: 12,
  numChannels: 3,
  channel: 1,
  playheadRow: 5,
  cells: [
    { kind: 'noteOn', row: 1 },
    { kind: 'sustain', row: 11 },
    { kind: 'exprOnly', row: 9 },
    { kind: 'dead', row: 3 },
  ],
};

/** Packed cells in the high-precision layout (CLAUDE.md "Data Packing for GPU"). */
export function packFixtureCell(kind) {
  const NOTE = 49; // C-4: a mid-range pitch, away from the note-off range (>= 120)
  switch (kind) {
    case 'noteOn': // trigger flag set, rowOffset 0, duration 5 (note-off on the 5th row), no volume / effect command
      return [((NOTE << 24) | (1 << 16) | (5 << 8)) >>> 0, 0x8000];
    case 'sustain': // rowOffset 2 of 5, not a trigger
      return [((NOTE << 24) | (1 << 16) | (5 << 8)) >>> 0, (2 << 1) << 8];
    case 'exprOnly': // no note, bit 7 of inst set (EXPR-001), an effect command so it is a real expression
      return [((0 << 24) | (128 << 16)) >>> 0, ((1 << 24) | (0x10 << 16)) >>> 0];
    default:
      return [0, 0];
  }
}

/**
 * Where a point in a cell's quad UV space lands on the canvas — the vertex shader's math (`vs`) in plain JS.
 * uv.y = 0 is the radially outer edge of the cell, uv.y = 1 the inner edge.
 */
export function cellUvToPixel(uv, row, channel, f = FIXTURE) {
  const minDim = f.canvas;
  const maxRadius = minDim * 0.45;
  const minRadius = minDim * 0.15;
  const ringDepth = (maxRadius - minRadius) / f.numChannels;
  const ringIndex = f.numChannels - 1 - channel; // invertChannels = 0
  const radius = minRadius + ringIndex * ringDepth;
  const theta = -Math.PI / 2 + (row % f.numRows) * ((2 * Math.PI) / f.numRows);
  const arcLength = (2 * Math.PI * radius) / f.numRows;
  const btnW = arcLength * 0.95;
  const btnH = ringDepth * 0.95;
  const lx = (uv[0] - 0.5) * btnW;
  const ly = (uv[1] - 0.5) * btnH;
  const rot = theta + Math.PI / 2;
  const cA = Math.cos(rot);
  const sA = Math.sin(rot);
  const rotX = lx * cA - ly * sA;
  const rotY = lx * sA + ly * cA;
  const c = f.canvas / 2;
  return [c + Math.cos(theta) * radius + rotX, c + Math.sin(theta) * radius + rotY];
}

/**
 * Sample points covering the TOP emitter zone of a cell. In the shader's lens space (`btnUV - 0.5`, scaled by
 * `btnScale` 1.05) the top emitter sits at (0, -0.28); the sampled box is ±0.08 wide and spans y -0.31..-0.25.
 */
export function topCapSamplePoints(row, channel, f = FIXTURE, grid = 9) {
  const pts = [];
  for (let iy = 0; iy < grid; iy++) {
    for (let ix = 0; ix < grid; ix++) {
      const lx = -0.08 + (0.16 * ix) / (grid - 1);
      const ly = -0.31 + (0.06 * iy) / (grid - 1);
      const uv = [0.5 + lx / 1.05, 0.5 + ly / 1.05];
      const [px, py] = cellUvToPixel(uv, row, channel, f);
      pts.push([Math.round(px), Math.round(py)]);
    }
  }
  return pts;
}

/**
 * Reduce RGBA samples of one cap to a colour: the mean of the brightest quarter (the emitter and its glow, not
 * the dark housing around it).
 * @param {number[][]} rgba [r,g,b,a] linear float per sample (the fixture renders into rgba16float)
 */
export function capColor(rgba) {
  const lum = (p) => 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2];
  const sorted = [...rgba].sort((a, b) => lum(b) - lum(a));
  const k = Math.max(1, Math.ceil(sorted.length / 4));
  const top = sorted.slice(0, k);
  const mean = (i) => top.reduce((s, p) => s + p[i], 0) / top.length;
  return { r: mean(0), g: mean(1), b: mean(2), samples: rgba.length };
}

/**
 * @param {{ noteOn: {r:number,g:number,b:number}, sustain: {r:number,g:number,b:number},
 *           exprOnly: {r:number,g:number,b:number}, dead?: {r:number,g:number,b:number} }} c
 * @returns {{ pass: boolean, failures: string[], checks: { name: string, pass: boolean, detail: string }[] }}
 */
export function judgeCapColors(c) {
  const fmt = (x) => `R${x.r.toFixed(2)} G${x.g.toFixed(2)} B${x.b.toFixed(2)}`;
  // Chroma toward amber (+) or blue (−), normalised by brightness, so the HDR gain of a note-on cap does not matter.
  const amberness = (x) => (x.r - x.b) / Math.max(1e-6, x.r + x.g + x.b);
  const sum = (x) => x.r + x.g + x.b;
  const checks = [
    { name: 'note-on cap is blue (B > R)', pass: c.noteOn.b > c.noteOn.r, detail: fmt(c.noteOn) },
    { name: 'sustain cap is blue (B > R)', pass: c.sustain.b > c.sustain.r, detail: fmt(c.sustain) },
    { name: 'expression-only cap is amber (R > B)', pass: c.exprOnly.r > c.exprOnly.b, detail: fmt(c.exprOnly) },
    {
      name: 'expression-only is clearly amber, not glass tint (chroma > 0.15)',
      pass: amberness(c.exprOnly) > 0.15,
      detail: `chroma ${amberness(c.exprOnly).toFixed(2)}`,
    },
    {
      name: 'note-on is clearly blue (chroma < -0.02)',
      pass: amberness(c.noteOn) < -0.02,
      detail: `chroma ${amberness(c.noteOn).toFixed(2)}`,
    },
    {
      name: 'note-on lit above the dead-cell control',
      pass: !c.dead || sum(c.noteOn) > sum(c.dead) + 0.3,
      detail: c.dead ? `note-on ${fmt(c.noteOn)} vs dead ${fmt(c.dead)}` : 'no control',
    },
  ];
  const failures = checks.filter((x) => !x.pass).map((x) => `${x.name}: ${x.detail}`);
  return { pass: failures.length === 0, failures, checks };
}

/**
 * The served copy must be exactly what `npm run sync:shaders` would write, and must still contain the cap
 * logic (`dede702` once gutted the file; `af953cd` restored it).
 * @returns {{ pass: boolean, failures: string[] }}
 */
export function checkV055PublicCopy(root = ROOT) {
  const failures = [];
  const src = join(root, 'shaders', V055_SHADER_FILE);
  const pub = join(root, 'public', 'shaders', V055_SHADER_FILE);
  if (!existsSync(src)) failures.push(`missing ${src}`);
  if (!existsSync(pub)) failures.push(`missing ${pub}`);
  if (failures.length) return { pass: false, failures };
  const { flat } = expandShader(src);
  const onDisk = readFileSync(pub, 'utf8');
  if (onDisk.replace(/\s+$/, '') !== flat.replace(/\s+$/, '')) {
    failures.push('public/shaders/patternv0.55.wgsl differs from expandShader(shaders/patternv0.55.wgsl) — run npm run sync:shaders');
  }
  for (const needle of [
    'mix(blueColor, noteColor, 0.45)',
    'mix(blueColor, noteColor, 0.25)',
    'topColor = amberColor',
    'isExpressionOnly',
    '@vertex',
    '@fragment',
  ]) {
    if (!onDisk.includes(needle)) failures.push(`public copy lost cap logic: ${needle}`);
  }
  return { pass: failures.length === 0, failures };
}

/**
 * Runs inside the page (passed to `page.evaluate`; self-contained). Builds the v0.55 pipeline on its own
 * device, draws the fixture into an offscreen rgba16float texture (the app's HDR scene format, so hue is not lost to 8-bit clipping; no canvas, so no swapchain to composite),
 * copies the texture to a buffer and returns the RGBA of the requested sample points.
 *
 * @param {{ shaderUrl: string, fixture: typeof FIXTURE, packed: Record<string, number[]>,
 *           points: Record<string, number[][]> }} arg
 */
export async function renderFixtureInPage(arg) {
  const { shaderUrl, fixture: F, packed, points } = arg;
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) return { error: 'no WebGPU adapter' };
  const device = await adapter.requestDevice();
  const errors = [];
  device.addEventListener('uncapturederror', (e) => errors.push(String(e.error?.message ?? e.error)));
  const code = await (await fetch(shaderUrl, { cache: 'no-store' })).text();
  const module = device.createShaderModule({ code });
  const info = await module.getCompilationInfo();
  const compileErrors = info.messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}:${m.linePos} ${m.message}`);
  if (compileErrors.length) return { error: `WGSL compile: ${compileErrors.slice(0, 3).join(' | ')}` };

  const W = F.canvas;
  const nCells = F.numRows * F.numChannels;
  const cells = new Uint32Array(nCells * 2);
  for (const c of F.cells) {
    const idx = (c.row * F.numChannels + F.channel) * 2;
    const p = packed[c.kind] ?? [0, 0];
    cells[idx] = p[0] >>> 0;
    cells[idx + 1] = p[1] >>> 0;
  }
  const mkBuf = (data, usage) => {
    const b = device.createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / 16) * 16), usage: usage | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(b, 0, data);
    return b;
  };
  const cellsBuf = mkBuf(cells, GPUBufferUsage.STORAGE);
  const rowFlags = mkBuf(new Uint32Array(F.numRows), GPUBufferUsage.STORAGE);
  // ChannelState: volume, pan, freq, trigger, noteAge, activeEffect, effectValue, isMuted (8 × 4 bytes)
  const channels = mkBuf(new Uint32Array(F.numChannels * 8), GPUBufferUsage.STORAGE);
  // Uniforms in WGSL declaration order (25 scalars); see shaders/patternv0.55.wgsl `struct Uniforms`.
  const u = new ArrayBuffer(112);
  const u32 = new Uint32Array(u);
  const f32 = new Float32Array(u);
  u32[0] = F.numRows; u32[1] = F.numChannels; f32[2] = F.playheadRow; u32[3] = 0;
  f32[4] = 1; f32[5] = 1; f32[6] = W; f32[7] = W;
  f32[8] = 0; f32[9] = 120; f32[10] = 0; f32[11] = 0;
  f32[12] = 0; f32[13] = 0; u32[14] = F.numChannels; u32[15] = 1;
  f32[16] = 0.5; f32[17] = 0.8; u32[18] = 0; f32[19] = 1;
  u32[24] = 0; // colorPalette
  const uniformBuf = mkBuf(new Uint8Array(u), GPUBufferUsage.UNIFORM);

  const btnTex = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: btnTex }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1]);
  // The host's oscilloscope texture: 2D, 2048 × 1, r32float (WebGPURenderer.createOscTexture).
  const oscTex = device.createTexture({ size: [2048, 1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: oscTex }, new Float32Array(2048), { bytesPerRow: 2048 * 4 }, { width: 2048, height: 1, depthOrArrayLayers: 1 });
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });

  // This layout mirrors the host's 'extended' layout (src/renderers/webgpu/bindGroup.ts) entry for entry, so a
  // shader whose declarations disagree with what the app really binds (a `texture_1d` where the host has a
  // 2D texture) fails pipeline creation here exactly as it does in the app.
  const bgl = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
    ],
  });
  const bindGroup = device.createBindGroup({
    layout: bgl,
    entries: [
      { binding: 0, resource: { buffer: cellsBuf } },
      { binding: 1, resource: { buffer: uniformBuf } },
      { binding: 2, resource: { buffer: rowFlags } },
      { binding: 3, resource: { buffer: channels } },
      { binding: 4, resource: sampler },
      { binding: 5, resource: btnTex.createView() },
      { binding: 6, resource: oscTex.createView() },
    ],
  });
  let pipeline;
  try {
    pipeline = await device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
      primitive: { topology: 'triangle-list' },
    });
  } catch (e) {
    return { error: `pipeline creation failed with the host's bind-group layout: ${String(e.message ?? e).split('\n')[0]}` };
  }

  const target = device.createTexture({ size: [W, W], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const enc = device.createCommandEncoder();
  const pass = enc.beginRenderPass({
    colorAttachments: [{ view: target.createView(), loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: 'store' }],
  });
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(6, nCells);
  pass.end();
  const bytesPerRow = W * 8; // 1536 * 8 = 12288 = 48 × 256, as copyTextureToBuffer requires
  const readBuf = device.createBuffer({ size: bytesPerRow * W, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  enc.copyTextureToBuffer({ texture: target }, { buffer: readBuf, bytesPerRow }, [W, W]);
  device.queue.submit([enc.finish()]);
  await readBuf.mapAsync(GPUMapMode.READ);
  const px = new Uint16Array(readBuf.getMappedRange());
  const half = (h) => {
    const e = (h >> 10) & 31;
    const m = h & 1023;
    const v = e === 0 ? m * 2 ** -24 : e === 31 ? (m ? NaN : Infinity) : (1 + m / 1024) * 2 ** (e - 15);
    return h & 0x8000 ? -v : v;
  };
  /** @type {Record<string, number[][]>} */
  const out = {};
  let litTotal = 0;
  for (const [name, pts] of Object.entries(points)) {
    out[name] = pts.map(([x, y]) => {
      const o = (Math.min(W - 1, Math.max(0, y)) * W + Math.min(W - 1, Math.max(0, x))) * 4;
      const v = [half(px[o] ?? 0), half(px[o + 1] ?? 0), half(px[o + 2] ?? 0), half(px[o + 3] ?? 0)];
      if (v[0] > 0.05 || v[1] > 0.05 || v[2] > 0.05) litTotal++;
      return v;
    });
  }
  readBuf.unmap();
  device.destroy();
  return { samples: out, litTotal, errors, adapter: adapter.info?.architecture ?? '', shaderChars: code.length };
}

/**
 * Node side: run the fixture in a page that is already on the app origin (a secure context).
 * @param {import('playwright').Page} page
 * @param {string} appRoot e.g. http://localhost:4173
 */
export async function runV055CapReadback(page, appRoot) {
  const points = {};
  const packed = {};
  for (const c of FIXTURE.cells) {
    points[c.kind] = topCapSamplePoints(c.row, FIXTURE.channel);
    packed[c.kind] = packFixtureCell(c.kind);
  }
  const res = await page.evaluate(renderFixtureInPage, {
    shaderUrl: `${appRoot}/shaders/${V055_SHADER_FILE}`,
    fixture: FIXTURE,
    packed,
    points,
  });
  if (res.error) return { pass: false, failures: [res.error], checks: [], colors: null, sync: checkV055PublicCopy() };
  const colors = Object.fromEntries(Object.entries(res.samples).map(([k, v]) => [k, capColor(v)]));
  const verdict = judgeCapColors(colors);
  const sync = checkV055PublicCopy();
  const failures = [...verdict.failures, ...res.errors.map((e) => `GPU error: ${e}`), ...sync.failures];
  return { pass: failures.length === 0, failures, checks: verdict.checks, colors, sync, adapter: res.adapter, shaderChars: res.shaderChars };
}
