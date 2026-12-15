/**
 * Release visual audit runner (#559 / #563). Started by `SMOKE_PROFILE=audit node scripts/visual-smoke.mjs`
 * (`npm run smoke:visual:audit`) — a mode of the visual smoke, sharing its launcher, env conventions and output
 * layout, not a second harness.
 *
 * Three phases (AUDIT_PHASES=cap,inventory,matrix, default all):
 *   cap        patternv0.55 indicator-cap readback (scripts/lib/v055-cap-fixture.mjs) + public-copy sync
 *   inventory  every shader in ALL_SHADER_IDS under both profiles: picker set asserted from appConfig.ts, then
 *              per shader compile / pattern render / playhead response / hit-testing (embedded controls only)
 *   matrix     viewport × DPR × theme × mode × surface (scripts/lib/visual-audit-config.mjs), DOM checks on every
 *              cell, screenshots saved under docs/planning/assets/release-visual-audit/
 *
 * Determinism: `page.clock.install()` then `setFixedTime()` before navigation, the pattern view pinned to a fixed
 * row by seeking while stopped, the renderer awaited, then two requestAnimationFrames before any capture. Headed
 * Chromium under Xvfb (see AUDIT_CHROME_ARGS): headless WebGPU canvases come out black.
 *
 * Env: BASE_URL (full-catalog build, default http://localhost:4173), BASE_URL_GO (a VITE_PUBLIC_MODE=1 build),
 *      AUDIT_SKIP_GO=1, AUDIT_OUT, AUDIT_PHASES, AUDIT_SHADERS (comma list), AUDIT_ONLY (substring of a capture id),
 *      TIMEOUT.
 */
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { launchBrowser } from './browser-launch.mjs';
import { loadAppConfig } from './load-app-config.mjs';
import { layoutFromShader, LUMA_THRESHOLD } from './coverage-assert.mjs';
import { CONSOLE_FAIL_PATTERNS, coverageConfigForShader } from './visual-smoke-config.mjs';
import {
  AUDIT_CHROME_ARGS,
  AUDIT_FIXED_ROW,
  AUDIT_FIXED_TIME,
  NO_HSCROLL_VIEWPORTS,
  MIN_LIT_FRACTION,
  buildAuditMatrix,
  classifyAuditConsole,
  diffShaderSets,
  expectedPickerShaders,
  judgeContextType,
  judgeLayoutMetrics,
} from './visual-audit-config.mjs';
import {
  collectCanvasInfo,
  collectContrastIssues,
  collectLayoutMetrics,
  readCanvasInPage,
  signatureDelta,
} from './visual-audit-checks.mjs';
import { runV055CapReadback } from './v055-cap-fixture.mjs';

const CANVAS_SEL = 'canvas[data-shader-preview-source="true"]';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── page helpers ─────────────────────────────────────────────────────────────

/**
 * One isolated page: fixed clock, theme / shader / renderer seeded before the app boots, console captured.
 * @returns {Promise<{ page: import('playwright').Page, ctx: import('playwright').BrowserContext, logs: string[] }>}
 */
async function openAuditPage(browser, { viewport, dpr = 1, theme = 'dark', shader = 'patternv0.30b.wgsl', clock = true }) {
  const ctx = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: dpr,
    serviceWorkers: 'block', // a service worker would also bypass route interception and add install noise
    permissions: ['midi'],
  });
  const page = await ctx.newPage();
  /** @type {string[]} */
  const logs = [];
  page.on('console', (msg) => logs.push(`[${msg.type()}] ${msg.text()}`));
  page.on('pageerror', (err) => logs.push(`[pageerror] ${err?.message ?? String(err)}`));
  if (clock) {
    await page.clock.install({ time: new Date(AUDIT_FIXED_TIME) });
    await page.clock.setFixedTime(new Date(AUDIT_FIXED_TIME));
  }
  await page.addInitScript(
    ({ theme: t, shader: s }) => {
      try {
        localStorage.setItem('xasm1_theme', JSON.stringify(t));
        localStorage.setItem('xasm1_last_shader', JSON.stringify(s));
        localStorage.setItem('xasm1_pattern_renderer', 'webgpu');
      } catch { /* storage blocked */ }
    },
    { theme, shader },
  );
  return { page, ctx, logs };
}

/** Navigate, wait for the module and the renderer, pin the row, then let two frames land. */
async function bootApp(page, url, timeout) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
  await page.waitForFunction(() => window.__TEST_HOOKS__?.isModuleLoaded?.() === true, undefined, { timeout });
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    const backend = await page.evaluate(() => window.__TEST_HOOKS__?.getActiveRenderer?.() ?? null);
    if (backend) break;
    await sleep(250);
  }
  await pinRow(page);
}

async function pinRow(page, row = AUDIT_FIXED_ROW) {
  await page.evaluate((r) => window.__TEST_HOOKS__?.seekToRow?.(r), row);
  await settle(page);
}

/** Wait for the adapter-backed renderer to have drawn: two requestAnimationFrames. */
async function settle(page) {
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))));
  await sleep(250);
}

/** In-page canvas readback (no compositor wait); see readCanvasInPage. */
function readCanvasInPage0(page, thumb = false) {
  return page.evaluate(readCanvasInPage, { lumaThreshold: LUMA_THRESHOLD, thumb });
}

async function contextType(page) {
  return page.evaluate(() => ({
    backend: window.__TEST_HOOKS__?.getActiveRenderer?.() ?? window.currentPatternRenderer?.backend ?? null,
    webgl2Badge: document.querySelector('[data-webgl2-fallback-badge]') != null,
    webgpuFailureCard: /WebGPU.*(failed|unavailable)/i.test(document.querySelector('[data-webgpu-failure]')?.textContent ?? ''),
  }));
}

// ── phase: v0.55 cap readback ───────────────────────────────────────────────

async function phaseCap(browser, appRoot, timeout) {
  const { page, ctx } = await openAuditPage(browser, { viewport: { width: 1366, height: 768 }, clock: false });
  try {
    await page.goto(`${appRoot}/?renderer=html`, { waitUntil: 'domcontentloaded', timeout });
    return await runV055CapReadback(page, appRoot);
  } finally {
    await ctx.close();
  }
}

// ── phase: shader inventory ─────────────────────────────────────────────────

/**
 * Labels the picker really lists in a built app, read from the gallery's `Select shader …` buttons.
 * `rendered` is false when the build has no gallery at all (GlobalControlsBar.tsx gates it on `!IS_PUBLIC_MODE`).
 */
async function readPickerLabels(browser, appRoot, timeout) {
  const { page, ctx } = await openAuditPage(browser, { viewport: { width: 1366, height: 768 }, clock: false });
  try {
    await bootApp(page, `${appRoot}/?renderer=webgpu`, timeout);
    await sleep(1500); // the control bar mounts after the module is in
    const gallery = page.getByRole('button', { name: /Shader Gallery/ }).first();
    if ((await gallery.count()) === 0) return { rendered: false, labels: [] };
    await gallery.click({ timeout });
    await sleep(500);
    const labels = await page.evaluate(() =>
      [...new Set([...document.querySelectorAll('button[aria-label^="Select shader "]')].map((b) => (b.getAttribute('aria-label') ?? '').replace(/^Select shader /, '')))],
    );
    return { rendered: true, labels };
  } finally {
    await ctx.close();
  }
}

/** Click the embedded Play and Stop zones of a v0.37+ shader (src/renderers/hooks/shaderCanvasHitTest.ts). */
async function probeHitTest(page, hitProfile) {
  const canvas = page.locator(CANVAS_SEL).first();
  const playY = hitProfile === 'square-ui' ? -0.45 : -0.4;
  const state = () => page.evaluate(() => window.__TEST_HOOKS__?.getTransportState?.() ?? null);
  await page.evaluate(() => window.__TEST_HOOKS__?.stopPlayback?.());
  await sleep(300);
  // The canvas is 1024 CSS px tall and the transport zones sit near its lower edge, so below the fold at 768 px:
  // scroll the zone into view first (a click outside the viewport does nothing, which is not a hit-test defect).
  const zoneAt = async (pX, pY) => {
    const box = await canvas.boundingBox();
    if (!box) return null;
    const wantY = box.y + (0.5 - pY) * box.height;
    const vh = await page.evaluate(() => window.innerHeight);
    if (wantY > vh - 40 || wantY < 40) {
      await page.evaluate((dy) => window.scrollBy(0, dy), Math.round(wantY - vh * 0.5));
      await sleep(150);
    }
    const b2 = await canvas.boundingBox();
    return b2 ? [b2.x + (pX + 0.5) * b2.width, b2.y + (0.5 - pY) * b2.height] : null;
  };
  const play = await zoneAt(-0.44, playY);
  if (!play) return { pass: false, detail: 'no canvas box' };
  await page.mouse.click(play[0], play[1]);
  let playing = false;
  for (let i = 0; i < 40 && !playing; i++) {
    await sleep(250);
    playing = (await state()) === 'playing';
  }
  const stop = await zoneAt(-0.35, playY);
  if (stop) await page.mouse.click(stop[0], stop[1]);
  let stopped = false;
  for (let i = 0; i < 16 && !stopped; i++) {
    await sleep(250);
    stopped = (await state()) !== 'playing';
  }
  await page.evaluate(() => window.__TEST_HOOKS__?.stopPlayback?.());
  await page.evaluate(() => window.scrollTo(0, 0));
  return { pass: playing && stopped, detail: `play-zone→${playing ? 'playing' : 'no effect'}, stop-zone→${stopped ? 'stopped' : 'no effect'}` };
}

async function inventoryOne(browser, appRoot, shader, meta, outDir, timeout) {
  const { page, ctx, logs } = await openAuditPage(browser, { viewport: { width: 1366, height: 768 }, shader, clock: false });
  const row = { shader, hitTestProfile: meta.hitTestProfile, compile: null, render: null, playhead: null, hitTest: null, context: null, errors: [] };
  try {
    await bootApp(page, `${appRoot}/?renderer=webgpu&lite=0`, timeout);
    const ct = await contextType(page);
    const cfg = coverageConfigForShader(shader);
    const failLines = logs.filter((l) => CONSOLE_FAIL_PATTERNS.some((re) => re.test(l)) || /SHADER-INIT|\[pageerror\]/.test(l));
    const m0 = await readCanvasInPage0(page, true);
    row.context = { backend: ct.backend, webgl2Badge: ct.webgl2Badge, litFraction: m0?.litFraction ?? null };
    const ctxVerdict = judgeContextType({ requested: 'webgpu', ...ct, litFraction: m0?.litFraction ?? null });
    row.compile = {
      pass: ct.backend === 'webgpu' && failLines.length === 0,
      detail: failLines.length ? failLines[0].slice(0, 160) : `backend ${ct.backend}`,
    };
    row.render = {
      pass: (m0?.litFraction ?? 0) >= cfg.globalFloor && ctxVerdict.pass,
      detail: `lit ${((m0?.litFraction ?? 0) * 100).toFixed(1)}% (floor ${(cfg.globalFloor * 100).toFixed(1)}%)${ctxVerdict.pass ? '' : ` — ${ctxVerdict.reason}`}`,
    };
    if (m0?.jpegB64) {
      const shotDir = join(outDir, 'inventory');
      mkdirSync(shotDir, { recursive: true });
      writeFileSync(join(shotDir, `${shader.replace(/\.wgsl$/, '')}.jpg`), Buffer.from(m0.jpegB64, 'base64'));
    }
    // Playhead: the canvas must answer a change of row (deterministic; no timing). Video shaders have no playhead.
    if (layoutFromShader(shader) === 'simple') {
      row.playhead = { pass: true, na: true, detail: 'n/a: video shader has no playhead' };
    } else {
      await pinRow(page, 0);
      const a = await readCanvasInPage0(page);
      await pinRow(page, 24);
      const b = await readCanvasInPage0(page);
      const d = signatureDelta(a?.sig, b?.sig);
      row.playhead = { pass: d > 0.02, detail: `row 0 → 24 changed the frame by ${d.toFixed(3)} (mean level, 0–255)` };
    }
    if (meta.hitTestProfile === 'none') {
      row.hitTest = { pass: true, na: true, detail: 'n/a: no embedded controls' };
    } else {
      row.hitTest = await probeHitTest(page, meta.hitTestProfile);
    }
    const after = classifyAuditConsole(logs.filter((l) => !/\[warning\] \[Renderer\] .*WebGL2/.test(l)));
    row.errors = after.errors;
  } catch (e) {
    row.errors.push(String(e.message ?? e).split('\n')[0]);
    for (const k of ['compile', 'render', 'playhead', 'hitTest']) if (row[k] == null) row[k] = { pass: false, detail: 'not reached' };
  } finally {
    await ctx.close();
  }
  row.pass = ['compile', 'render', 'playhead', 'hitTest'].every((k) => row[k]?.pass) && row.errors.length === 0;
  return row;
}

async function phaseInventory(browser, { baseUrl, baseUrlGo, skipGo, outDir, shaders, timeout }) {
  const xm = await loadAppConfig({ publicMode: false });
  const go = await loadAppConfig({ publicMode: true });
  const labelsOf = (cfg) => Object.values(cfg.SHADER_GROUPS).flatMap((g) => g.map((s) => s.label));
  const profiles = {};

  // 1. Picker contents, asserted from appConfig.ts, in the built app of each profile.
  const xmExpectedIds = expectedPickerShaders(xm, 'xm-player');
  const xmRead = await readPickerLabels(browser, baseUrl, timeout);
  const xmPicker = xmRead.rendered
    ? diffShaderSets(labelsOf(xm), xmRead.labels)
    : { pass: false, missing: ['the Shader Gallery is not rendered in the full-catalog build'], unexpected: [] };
  if (xmExpectedIds.length !== 31) xmPicker.pass = false, xmPicker.missing.push(`appConfig lists ${xmExpectedIds.length} shaders, expected 31`);
  profiles['xm-player'] = {
    expectedCount: xmExpectedIds.length,
    groups: Object.fromEntries(Object.entries(xm.SHADER_GROUPS).map(([k, v]) => [k, v.length])),
    pickerRendered: xmRead.rendered,
    picker: xmPicker,
  };
  if (skipGo || !baseUrlGo) {
    profiles.go = { skipped: true, reason: skipGo ? 'AUDIT_SKIP_GO=1' : 'BASE_URL_GO not set', expected: expectedPickerShaders(go, 'go') };
  } else {
    const goIds = expectedPickerShaders(go, 'go');
    const goRead = await readPickerLabels(browser, baseUrlGo, timeout);
    const exact = goIds.length === 1 && goIds[0] === 'patternv0.30b.wgsl' && go.PICKER_SHADER_IDS.size === 1;
    // The build either hides the picker (what GlobalControlsBar does today) or lists exactly the one public shader.
    const picker = goRead.rendered ? diffShaderSets(labelsOf(go), goRead.labels) : { pass: true, missing: [], unexpected: [] };
    if (!exact) picker.pass = false, picker.missing.push('appConfig go set is not exactly [patternv0.30b.wgsl]');
    profiles.go = {
      expected: goIds,
      expectedCount: goIds.length,
      pickerRendered: goRead.rendered,
      picker,
      ...(goRead.rendered ? {} : { note: 'the issue says the picker renders on go with one option; GlobalControlsBar.tsx gates the Shader Gallery on !IS_PUBLIC_MODE, so go has no picker UI (the single-shader set is enforced by appConfig + shaderPrefsStore)' }),
    };
  }

  // 2. Per shader (full catalog build). go's single shader is the same WGSL file, covered by that run.
  const list = (shaders?.length ? shaders : xmExpectedIds).slice();
  const rows = [];
  for (const shader of list) {
    const meta = xm.resolveShaderMeta(shader);
    process.stdout.write(`  inventory ${shader} … `);
    const r = await inventoryOne(browser, baseUrl, shader, meta, outDir, timeout);
    rows.push(r);
    console.log(r.pass ? 'PASS' : `FAIL ${['compile', 'render', 'playhead', 'hitTest'].filter((k) => !r[k]?.pass).join(',')}`);
  }
  return { profiles, rows };
}

// ── phase: viewport matrix ──────────────────────────────────────────────────

async function openSurface(page, surface) {
  switch (surface) {
    case 'main':
      return { ok: true };
    case 'songmap': {
      const nav = page.locator('nav[aria-label^="Song map"]').first();
      if ((await nav.count()) === 0) {
        await page.getByRole('button', { name: /Song Map/ }).first().click({ timeout: 5000 }).catch(() => {});
      }
      try {
        await nav.waitFor({ state: 'visible', timeout: 10000 });
        await page.locator('[aria-label="Mapping song"]').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
        return { ok: true };
      } catch {
        return { ok: false, reason: 'song map did not render' };
      }
    }
    case 'midi': {
      const panel = page.locator('[data-testid="midi-out-panel"]').first();
      try {
        await panel.waitFor({ state: 'attached', timeout: 8000 });
        return { ok: true };
      } catch {
        return { ok: false, reason: 'MIDI out panel not mounted' };
      }
    }
    case 'diagnostics': {
      try {
        await page.getByRole('button', { name: 'Open debug panel' }).click({ timeout: 5000 });
        await page.getByRole('button', { name: /Copy diagnostics/i }).first().waitFor({ state: 'visible', timeout: 5000 });
        return { ok: true };
      } catch {
        return { ok: false, reason: 'debug panel / Copy diagnostics button not reachable' };
      }
    }
    default:
      return { ok: false, reason: `unknown surface ${surface}` };
  }
}

/** The compositor can be starved for a while by the software-rendered WebGPU canvas: allow it time, retry once. */
async function shootWithRetry(shoot) {
  try {
    await shoot(90000);
    return { retried: false };
  } catch (e) {
    await sleep(2000);
    await shoot(90000);
    return { retried: true, firstError: String(e.message ?? e).split('\n')[0] };
  }
}

async function shootSurface(page, capture, file) {
  const opts = { path: file, type: 'jpeg', quality: 78 };
  if (capture.surface === 'main') {
    await page.evaluate(() => window.scrollTo(0, 0));
    return shootWithRetry((timeout) => page.screenshot({ ...opts, timeout, fullPage: capture.mode === 'chrome' }));
  }
  if (capture.surface === 'diagnostics') {
    await page.evaluate(() => window.scrollTo(0, 0));
    // the debug panel is a fixed overlay: the viewport is the surface
    return shootWithRetry((timeout) => page.screenshot({ ...opts, timeout }));
  }
  const loc = capture.surface === 'songmap'
    ? page.locator('nav[aria-label^="Song map"]').first()
    : page.locator('[data-testid="midi-out-panel"]').first();
  await loc.scrollIntoViewIfNeeded();
  return shootWithRetry((timeout) => loc.screenshot({ ...opts, timeout }));
}

const traceT0 = Date.now();
const trace = (m) => { if (process.env.AUDIT_TRACE) console.error(`[trace ${((Date.now() - traceT0) / 1000).toFixed(1)}s] ${m}`); };

async function captureOne(browser, capture, { baseUrl, outDir, timeout, repoRoot }) {
  const { page, ctx, logs } = await openAuditPage(browser, { viewport: capture.viewport, dpr: capture.dpr, theme: capture.theme });
  const row = {
    id: capture.id,
    pass: false,
    viewport: capture.viewport.id,
    requestedDpr: capture.dpr,
    theme: capture.theme,
    mode: capture.mode,
    lite: capture.lite,
    surface: capture.surface,
    pass_: capture.pass,
    screenshot: null,
    defects: [],
  };
  try {
    const qs = `renderer=webgpu&lite=${capture.lite}${capture.mode === 'stage' ? '&stage=1' : '&stage=0'}`;
    trace('boot');
    await bootApp(page, `${baseUrl}/?${qs}`, timeout);
    trace('booted');
    const surface = await openSurface(page, capture.surface);
    trace('surface open');
    row.surfaceAvailable = surface.ok;
    if (!surface.ok) row.defects.push({ kind: 'surface-unavailable', detail: surface.reason, severity: 'polish' });
    await settle(page);

    // Context type + non-black proof come first: element screenshots scroll the canvas into view.
    const ct = await contextType(page);
    const m = await readCanvasInPage0(page);
    row.context = { requested: 'webgpu', ...ct, litFraction: m?.litFraction ?? null };
    const verdict = judgeContextType({ requested: 'webgpu', ...ct, litFraction: m?.litFraction ?? null });
    row.contextOk = verdict.pass;
    if (!verdict.pass) row.defects.push({ kind: 'context', detail: verdict.reason ?? 'bad context', severity: 'blocker' });
    await page.evaluate(() => window.scrollTo(0, 0));
    await settle(page);

    const dom = await page.evaluate(collectCanvasInfo);
    row.effectiveDpr = dom.effectiveDpr;
    row.canvases = dom.canvases;
    const layout = await page.evaluate(collectLayoutMetrics);
    row.layout = { docScrollWidth: layout.docScrollWidth, docClientWidth: layout.docClientWidth, docScrollHeight: layout.docScrollHeight, clippedControls: layout.clipped.length, widest: layout.widest };
    const hscrollRequired = capture.mode === 'chrome' && NO_HSCROLL_VIEWPORTS.includes(capture.viewport.id);
    for (const d of judgeLayoutMetrics(layout, { hscrollRequired }).defects) {
      row.defects.push(layout.widest.length && d.kind === 'horizontal-scroll' ? { ...d, detail: `${d.detail}; widest: ${layout.widest.slice(0, 3).map((w) => `${w.desc}→${w.right}px`).join(', ')}` } : d);
    }
    const contrast = await page.evaluate(collectContrastIssues);
    row.contrast = contrast;
    for (const w of contrast.worst) {
      if (w.fontPx < 10 || w.ratio >= 3) continue;
      row.defects.push({ kind: 'contrast', detail: `${w.desc} "${w.text}" ${w.ratio}:1 at ${w.fontPx}px`, severity: w.ratio < 2 ? 'blocker' : 'polish' });
    }

    // Freeze the render loop on the settled frame before capturing: a software-rendered WebGPU canvas redrawing at
    // 60 fps starves the compositor, and Playwright's screenshot then waits past its deadline for a frame. The canvas
    // keeps its last presented frame. Recorded in the row so it is never silent.
    trace('metrics done, freezing');
    await page.evaluate(() => { window.requestAnimationFrame = () => 0; });
    await sleep(300);
    trace('frozen, shooting');
    row.renderLoopFrozen = true;
    const file = join(outDir, `${capture.id}.jpg`);
    const shot = await shootSurface(page, capture, file);
    if (shot.retried) row.screenshotRetry = shot.firstError;
    trace('shot done');
    row.screenshot = relative(repoRoot, file);
  } catch (e) {
    row.defects.push({ kind: 'harness', detail: String(e.message ?? e).split('\n')[0], severity: 'blocker' });
  }
  const cons = classifyAuditConsole(logs);
  row.console = { total: logs.length, errors: cons.errors, warnings: cons.warnings };
  for (const l of cons.errors) row.defects.push({ kind: 'console-error', detail: l.slice(0, 200), severity: 'blocker' });
  for (const l of cons.warnings) row.defects.push({ kind: 'console-warning', detail: l.slice(0, 200), severity: 'polish' });
  await ctx.close();
  row.pass = !row.defects.some((d) => d.severity === 'blocker');
  return row;
}

async function phaseMatrix({ baseUrl, outDir, timeout, repoRoot, only }) {
  const xm = await loadAppConfig({ publicMode: false });
  const { captures, skipped } = buildAuditMatrix(xm.THEME_OPTIONS.map((t) => t.value));
  const todo = only ? captures.filter((c) => c.id.includes(only)) : captures;
  const rows = [];
  for (const c of todo) {
    process.stdout.write(`  ${c.id} … `);
    // A fresh browser per capture: a long-lived software-WebGPU Chromium slows down capture after capture until the
    // compositor misses screenshot deadlines (measured: ~15 s per capture at the start, > 90 s an hour in).
    const { browser, close } = await launchBrowser({ args: AUDIT_CHROME_ARGS, headless: false });
    let r;
    try {
      r = await captureOne(browser, c, { baseUrl, outDir, timeout, repoRoot });
    } finally {
      await close().catch(() => {});
    }
    // A software-WebGPU canvas is occasionally still unpainted when it is read (seen once in 53 captures, never on a
    // re-run). One retry for exactly that case — recorded on the row, so a flaky capture is never silent; a second
    // black frame stays a blocker.
    if (r.defects.some((d) => d.kind === 'context' && /black/.test(d.detail))) {
      const first = r.context?.litFraction;
      const { browser: b2, close: close2 } = await launchBrowser({ args: AUDIT_CHROME_ARGS, headless: false });
      try {
        r = await captureOne(b2, c, { baseUrl, outDir, timeout, repoRoot });
      } finally {
        await close2().catch(() => {});
      }
      r.retriedBlackCanvas = { firstLitFraction: first ?? null };
    }
    rows.push(r);
    console.log(r.pass ? 'ok' : `DEFECTS ${r.defects.filter((d) => d.severity === 'blocker').map((d) => d.kind).join(',')}`);
  }
  return { rows, skipped, total: captures.length, ran: todo.length };
}

// ── entry ────────────────────────────────────────────────────────────────────

export async function runReleaseAudit({ baseUrl, appBase = '', repoRoot }) {
  const phases = (process.env.AUDIT_PHASES || 'cap,inventory,matrix').split(',').map((s) => s.trim());
  const outDir = process.env.AUDIT_OUT || join(repoRoot, 'docs', 'planning', 'assets', 'release-visual-audit');
  const timeout = Number(process.env.TIMEOUT || 60000);
  const rawGo = process.env.BASE_URL_GO?.replace(/\/$/, '');
  const only = process.env.AUDIT_ONLY || '';
  const shaders = (process.env.AUDIT_SHADERS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const appRoot = `${baseUrl}${appBase}`;

  if (process.env.AUDIT_KEEP !== '1' && existsSync(outDir) && phases.includes('matrix') && !only) {
    for (const f of ['report.json']) rmSync(join(outDir, f), { force: true });
  }
  mkdirSync(outDir, { recursive: true });

  console.log('=== Release visual audit ===');
  console.log(`App root: ${appRoot}`);
  console.log(`Go build: ${rawGo ?? '(none)'}`);
  console.log(`Phases:   ${phases.join(', ')}`);
  console.log(`Output:   ${outDir}\n`);

  const { browser, close, info } = await launchBrowser({ args: AUDIT_CHROME_ARGS, headless: false });
  const report = { timestamp: new Date().toISOString(), browser: info, appRoot, goRoot: rawGo ?? null, fixedTime: AUDIT_FIXED_TIME, fixedRow: AUDIT_FIXED_ROW, phases };
  try {
    if (phases.includes('cap')) {
      console.log('— v0.55 cap readback');
      report.cap = await phaseCap(browser, appRoot, timeout);
      console.log(`  ${report.cap.pass ? 'PASS' : 'FAIL'} ${report.cap.failures.join(' | ')}`);
    }
    if (phases.includes('inventory')) {
      console.log('— shader inventory');
      report.inventory = await phaseInventory(browser, { baseUrl: appRoot, baseUrlGo: rawGo ? `${rawGo}${appBase}` : undefined, skipGo: process.env.AUDIT_SKIP_GO === '1', outDir, shaders, timeout });
    }
    if (phases.includes('matrix')) {
      console.log('— viewport matrix');
      report.matrix = await phaseMatrix({ baseUrl: appRoot, outDir, timeout, repoRoot, only });
    }
  } finally {
    await close();
  }

  writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  return summarize(report);
}

function summarize(report) {
  const failures = [];
  if (report.cap && !report.cap.pass) failures.push(`v0.55 caps: ${report.cap.failures.join('; ')}`);
  for (const [name, p] of Object.entries(report.inventory?.profiles ?? {})) {
    if (p.skipped) failures.push(`${name} profile not audited (${p.reason})`);
    else if (!p.picker.pass) failures.push(`${name} picker: missing [${p.picker.missing.join(', ')}] unexpected [${p.picker.unexpected?.join(', ')}]`);
  }
  for (const r of report.inventory?.rows ?? []) {
    if (!r.pass) failures.push(`inventory ${r.shader}: ${['compile', 'render', 'playhead', 'hitTest'].filter((k) => !r[k]?.pass).map((k) => `${k} (${r[k]?.detail})`).join('; ')} ${r.errors.join('; ')}`);
  }
  for (const r of report.matrix?.rows ?? []) {
    const blockers = r.defects.filter((d) => d.severity === 'blocker');
    if (blockers.length) failures.push(`matrix ${r.id}: ${blockers.map((d) => `${d.kind}: ${d.detail}`).join('; ')}`);
  }
  console.log('\n=== Audit summary ===');
  if (report.cap) console.log(`v0.55 caps:  ${report.cap.pass ? 'PASS' : 'FAIL'}`);
  if (report.inventory) console.log(`inventory:   ${report.inventory.rows.filter((r) => r.pass).length}/${report.inventory.rows.length} shaders pass`);
  if (report.matrix) console.log(`matrix:      ${report.matrix.rows.filter((r) => r.pass).length}/${report.matrix.rows.length} captures without blockers (of ${report.matrix.total} in the matrix)`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  return { failures, report };
}

export { MIN_LIT_FRACTION };
