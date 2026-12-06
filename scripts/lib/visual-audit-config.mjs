/**
 * Release visual audit matrix (#559 / #563): viewports × DPR × theme × mode × surface, pruned.
 *
 * Pure data + helpers (no browser, no I/O) so tests/unit/visualAuditConfig.test.ts can pin the matrix and the
 * rules that judge a capture. The runner is scripts/lib/visual-audit-run.mjs, started by
 * `SMOKE_PROFILE=audit node scripts/visual-smoke.mjs` — it is a mode of the visual smoke, not a second harness.
 */

/** @typedef {{ id: string, width: number, height: number }} AuditViewport */

/** @type {readonly AuditViewport[]} */
export const AUDIT_VIEWPORTS = [
  { id: '360x780', width: 360, height: 780 },
  { id: '390x844', width: 390, height: 844 },
  { id: '768x1024', width: 768, height: 1024 },
  { id: '1366x768', width: 1366, height: 768 },
  { id: '1920x1080', width: 1920, height: 1080 },
  { id: '2560x1440', width: 2560, height: 1440 },
];

/** The viewport the theme / stage / lite passes run at. */
export const THEME_PASS_VIEWPORT = '1366x768';
/** Viewports that also get a DPR 2 pass. */
export const DPR2_VIEWPORTS = ['360x780', '2560x1440'];
/** Viewports where "no horizontal scroll in chrome mode" is a release criterion. */
export const NO_HSCROLL_VIEWPORTS = ['360x780', '390x844'];

/** The row the pattern view is pinned to for every capture. */
export const AUDIT_FIXED_ROW = 8;
/** Fixed wall-clock time installed through `page.clock` (the audit's own date, not "now"). */
export const AUDIT_FIXED_TIME = '2026-12-05T12:00:00.000Z';

/** The surfaces that get a screenshot per matrix cell. */
export const AUDIT_SURFACES = ['main', 'songmap', 'midi', 'diagnostics'];

export const BASELINE_THEME = 'dark';
export const EXTRA_THEMES = ['light', 'precision', 'amber-mono', 'beige-classic'];

/**
 * @typedef {{
 *   id: string, viewport: AuditViewport, dpr: 1 | 2, theme: string, mode: 'chrome' | 'stage',
 *   lite: 0 | 1, surface: string, pass: string,
 * }} AuditCapture
 */

/**
 * Chrome-mode surfaces exist only with the chrome visible; stage mode hides everything but the visualizer
 * (`[data-stage-mode="on"] .stage-chrome { display: none }`), so it gets the main surface only.
 * @param {string[]} themes the app's theme values (from appConfig.ts THEME_OPTIONS)
 * @returns {{ captures: AuditCapture[], skipped: { what: string, why: string }[] }}
 */
export function buildAuditMatrix(themes) {
  const vp = (/** @type {string} */ id) => {
    const v = AUDIT_VIEWPORTS.find((x) => x.id === id);
    if (!v) throw new Error(`unknown audit viewport ${id}`);
    return v;
  };
  /** @type {AuditCapture[]} */
  const captures = [];
  /** @param {AuditViewport} viewport @param {1|2} dpr @param {string} theme @param {'chrome'|'stage'} mode @param {0|1} lite @param {string} surface @param {string} pass */
  const add = (viewport, dpr, theme, mode, lite, surface, pass) => {
    const id = [viewport.id, `dpr${dpr}`, theme, mode, `lite${lite}`, surface].join('_');
    captures.push({ id, viewport, dpr, theme, mode, lite, surface, pass });
  };

  for (const v of AUDIT_VIEWPORTS) {
    for (const s of AUDIT_SURFACES) add(v, 1, BASELINE_THEME, 'chrome', 0, s, 'viewport');
  }
  for (const id of DPR2_VIEWPORTS) {
    for (const s of AUDIT_SURFACES) add(vp(id), 2, BASELINE_THEME, 'chrome', 0, s, 'dpr2');
  }
  const t = vp(THEME_PASS_VIEWPORT);
  for (const theme of EXTRA_THEMES.filter((x) => themes.includes(x))) {
    for (const s of AUDIT_SURFACES) add(t, 1, theme, 'chrome', 0, s, 'theme');
  }
  add(t, 1, BASELINE_THEME, 'stage', 0, 'main', 'stage');
  for (const s of AUDIT_SURFACES) add(t, 1, BASELINE_THEME, 'chrome', 1, s, 'lite');

  const skipped = [
    ...AUDIT_VIEWPORTS.filter((v) => !DPR2_VIEWPORTS.includes(v.id)).map((v) => ({
      what: `${v.id} @ DPR 2`,
      why: 'pruned: DPR 2 is sampled at the two extremes (360, 2560) only',
    })),
    ...AUDIT_VIEWPORTS.filter((v) => v.id !== THEME_PASS_VIEWPORT).flatMap((v) => [
      { what: `${v.id} × themes ${EXTRA_THEMES.join('/')}`, why: `pruned: theme pass runs at ${THEME_PASS_VIEWPORT} only` },
      { what: `${v.id} × stage mode`, why: `pruned: stage pass runs at ${THEME_PASS_VIEWPORT} only` },
      { what: `${v.id} × ?lite=1`, why: `pruned: lite pass runs at ${THEME_PASS_VIEWPORT} only` },
    ]),
    ...AUDIT_SURFACES.filter((s) => s !== 'main').map((s) => ({
      what: `stage mode × ${s}`,
      why: 'n/a: stage mode hides all chrome (CSS display:none), only the visualizer remains',
    })),
    { what: 'DPR 2 × themes / stage / lite', why: 'pruned: DPR 2 is baseline-theme chrome mode only' },
    { what: 'light/precision/amber-mono/beige-classic × DPR 2', why: 'pruned: see above' },
  ];
  return { captures, skipped };
}

/**
 * Chrome args for the audit browser. WebGPU on a GPU-less host only presents through a *headed* Chromium on
 * SwiftShader's Vulkan (verified in this repo's CI-class containers: headless fails the app's own
 * "swapchain does not composite" probe whatever the flags). Run it under Xvfb (`xvfb-run -a`).
 */
export const AUDIT_CHROME_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--enable-unsafe-webgpu',
  '--use-vulkan=swiftshader',
  '--use-angle=swiftshader',
  '--use-webgpu-adapter=swiftshader',
  '--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE',
  '--ignore-gpu-blocklist',
  // Phones have overlay scrollbars; Linux Chromium's 15 px classic one would make a 360 px viewport 345 px wide.
  '--hide-scrollbars',
  '--no-first-run',
  '--no-default-browser-check',
  '--autoplay-policy=no-user-gesture-required',
];

// ── judging a capture ───────────────────────────────────────────────────────

/**
 * Console lines that do not come from this app's code (browser / driver noise). Matched on the text.
 * Kept short on purpose: anything not listed here counts against the run.
 */
export const EXTERNAL_CONSOLE_NOISE = [
  /A valid external Instance reference no longer exists/i, // Dawn teardown on page close
  /Failed to load resource: .*(favicon|storage\.noahcohn\.com|\/api\/)/i, // no backend in the audit
  /GPU stall due to ReadPixels/i, // Chromium software-GL advisory
  /Service Worker registration blocked by Playwright/i, // the audit blocks service workers on purpose
];

/** @param {string} line */
export function isExternalConsoleNoise(line) {
  return EXTERNAL_CONSOLE_NOISE.some((re) => re.test(line));
}

/**
 * Console lines (`[type] text`) that count as errors/warnings from our code.
 * @param {string[]} lines
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function classifyAuditConsole(lines) {
  const errors = [];
  const warnings = [];
  for (const line of lines) {
    if (isExternalConsoleNoise(line)) continue;
    if (/^\[(error|pageerror)\]/.test(line)) errors.push(line);
    else if (/^\[warning\]/.test(line)) warnings.push(line);
  }
  return { errors, warnings };
}

/**
 * Judge a layout-metrics sample (scripts/lib/visual-audit-checks.mjs `collectLayoutMetrics`).
 * `hscrollRequired` is true for the release criterion (chrome mode at 360 / 390).
 * @param {{ docScrollWidth: number, docClientWidth: number, bodyScrollWidth: number,
 *           clipped: { desc: string, left: number, right: number, top: number, bottom: number }[],
 *           viewportWidth: number }} m
 * @param {{ hscrollRequired: boolean }} opts
 * @returns {{ pass: boolean, defects: { kind: string, detail: string, severity: 'blocker' | 'polish' }[] }}
 */
export function judgeLayoutMetrics(m, { hscrollRequired }) {
  /** @type {{ kind: string, detail: string, severity: 'blocker' | 'polish' }[]} */
  const defects = [];
  const over = Math.max(m.docScrollWidth, m.bodyScrollWidth) - m.docClientWidth;
  if (over > 0) {
    defects.push({
      kind: 'horizontal-scroll',
      detail: `scrollWidth ${Math.max(m.docScrollWidth, m.bodyScrollWidth)} > clientWidth ${m.docClientWidth} (+${over}px)`,
      severity: hscrollRequired ? 'blocker' : 'polish',
    });
  }
  for (const c of m.clipped.slice(0, 12)) {
    const side = c.left < -1 ? `left ${c.left.toFixed(0)}` : `right ${c.right.toFixed(0)} > ${m.viewportWidth}`;
    defects.push({
      kind: 'control-outside-viewport',
      detail: `${c.desc} (${side})`,
      severity: hscrollRequired ? 'blocker' : 'polish',
    });
  }
  return { pass: defects.length === 0, defects };
}

/** A WebGPU capture is only good when the active context really is WebGPU and the canvas is lit. */
export const MIN_LIT_FRACTION = 0.02;

/**
 * @param {{ requested: 'webgpu' | 'html', backend: string | null, webgl2Badge: boolean,
 *           litFraction: number | null }} s
 * @returns {{ pass: boolean, reason?: string }}
 */
export function judgeContextType(s) {
  if (s.requested === 'html') {
    return s.backend === 'html' ? { pass: true } : { pass: false, reason: `expected html backend, got ${s.backend}` };
  }
  if (s.webgl2Badge || s.backend === 'webgl2') return { pass: false, reason: 'silently on WebGL2' };
  if (s.backend !== 'webgpu') return { pass: false, reason: `expected webgpu backend, got ${s.backend}` };
  if (s.litFraction == null) return { pass: false, reason: 'canvas not measurable' };
  if (s.litFraction < MIN_LIT_FRACTION) {
    return { pass: false, reason: `canvas is black (lit ${(s.litFraction * 100).toFixed(2)}% < ${MIN_LIT_FRACTION * 100}%)` };
  }
  return { pass: true };
}

/**
 * The shader sets each profile must expose, derived from the loaded appConfig (never hand-listed).
 * @param {{ ALL_SHADER_IDS: Set<string>, SHADER_GROUPS: Record<string, readonly { id: string }[]>, PUBLIC_DEFAULT_SHADER: string }} cfg
 * @param {'go' | 'xm-player'} profile
 */
export function expectedPickerShaders(cfg, profile) {
  if (profile === 'go') return [cfg.PUBLIC_DEFAULT_SHADER];
  return [...cfg.ALL_SHADER_IDS];
}

/**
 * Compare what a built app's picker actually lists with what appConfig says it should.
 * @param {string[]} expected
 * @param {string[]} actual
 */
export function diffShaderSets(expected, actual) {
  const e = new Set(expected);
  const a = new Set(actual);
  return {
    missing: [...e].filter((x) => !a.has(x)).sort(),
    unexpected: [...a].filter((x) => !e.has(x)).sort(),
    pass: e.size === a.size && [...e].every((x) => a.has(x)),
  };
}
