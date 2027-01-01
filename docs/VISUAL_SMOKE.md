# Visual Smoke Testing

Formal browser verification for merged features that typecheck green but need runtime confirmation.

## One-command smoke

```bash
# Terminal 1 — serve the app (production build recommended for CI parity)
npm run build && npm run preview -- --port 4173

# Terminal 2 — run the matrix
npm run smoke:visual
```

CI profile (HTML only, smaller shader set — WebGPU and the opt-in WebGL2 session are not run in CI):

```bash
SMOKE_PROFILE=ci npm run smoke:visual
```

Artifacts land in `./artifacts/visual-smoke/` by default (`report.json`, `VISUAL_SMOKE_REPORT.md`, per-scenario PNGs, and `coverage-map.json` on failures).

### Environment

| Variable | Default | Notes |
|----------|---------|--------|
| `BASE_URL` | `http://localhost:4173` | Preview or dev server |
| `OUTPUT_DIR` | `./artifacts/visual-smoke` | Screenshots + reports |
| `SMOKE_PROFILE` | `full` | `ci` \| `quick` \| `full` |
| `RENDERERS` | profile-based | `html` (ci) or `html,webgpu` (full) — `webgl2` only via the explicit opt-in below |
| `SHADER_FILES` | profile-based | See matrix below |
| `LITE_MODES` | `0` (ci) or `0,1` (full) | `?lite=1` forces lite path |
| `MODULE_URLS` | `/4-mat_madness.mod` (+ `/test.xm` in full) | MOD + XM for DURA parity |
| `TIMEOUT` | `60000` | Page timeout ms |
| `FAIL_ON_WARN` | `0` | Set `1` to fail on buffer warnings |
| `SKIP_COVERAGE` | `0` | Set `1` to disable structural coverage assertions |

### Shader matrix (full profile)

| Shader | Backlog item |
|--------|----------------|
| `patternv0.30b.wgsl` | Note-On Disc cyan hold/fade |
| `patternv0.46–48.wgsl` | Octave-brightness back-port |
| `patternv0.50.wgsl` | Three-emitter LED baseline |
| `patternv0.55–57.wgsl` | Oscilloscope / palette / velocity LEDs |

CI profile runs: **v0.30b, v0.46, v0.50, v0.52–57, v0.23, v0.24** on **html**.

---

## Structural coverage assertions

### Motivation

The 2026-07-22 render cascade (#346–#351) had two failure clusters:

| Cluster | Shaders | Symptom | Original non-black check |
|---------|---------|---------|--------------------------|
| Black render | v0.52–v0.54 (#346–348) | Fully solid-black canvas | ❌ missed (opaque pixels, zero luminance) |
| Partial render | v0.24 (#349), v0.23 (#350), WebGL2 (#351) | Thin band / scanline offset / overlay misalignment | ❌ missed (non-black, opaque canvas) |

The non-black luminance check (`readCanvasPixels`) catches the first cluster.  
**Structural coverage assertions** catch the second cluster, which the non-black check cannot detect.

### Why not PNG pixel-diff baselines?

Three independent model reviews (Gemini Pro, Grok, Kimi K2) evaluated a pixel-diff approach and unanimously found it structurally unworkable for this codebase (see [issue #358](https://github.com/ford442/mod-player/issues/358) for full analysis):

1. **Local-GPU vs CI-rasterizer mismatch**: baselines generated on a real GPU will not match SwiftShader/llvmpipe AA rounding in CI. Any tolerance tight enough to catch a real misalignment flakes on healthy frames; loose enough to stop flaking misses real regressions. This is structural — not tunable.
2. **Headless WebGPU compositor flakiness**: captures can succeed internally while the compositor never presents the frame, producing phantom black/partial captures indistinguishable from real regressions.
3. **Baseline churn defeats the guard**: active WGSL iteration means every intentional visual change requires a regen. Regen becomes reflexive, and PNGs are not reviewable in a PR diff — so a real regression riding in a regen commit will be rubber-stamped.
4. **Bug class doesn't need pixel identity**: #349/#350/#351 are geometry/coverage deviations detectable without comparing individual pixel values.

**No binary baseline images are committed** as part of this change. If a downsampled-MSE layer is ever added (deferred — see issue #358), baselines must be generated in CI via `workflow_dispatch`, not locally.

### How coverage assertions work

`scripts/lib/coverage-assert.mjs` implements four checks:

**(a) Global coverage ≥ floor** — catches solid-black renders (#346–#348).  
Lit pixel = any pixel with luminance above threshold 12/255 (~0.047). Default floor 2%.

**(b) Per-region coverage ≥ floor** — catches thin bands (#349) and partial renders.  
Regions are layout-aware:
- **Circular shaders** (v0.30–v0.57): 3 annuli × 4 angular sectors covering the ring area (inner radius 0.15 → outer 0.45 × minDim). Each sector must have ≥ 3% coverage.
- **Horizontal shaders** (v0.21, v0.39, v0.40, v0.43, v0.44): 4 × 2 grid over the pattern grid area (y: 0.15–0.85). Each cell must have ≥ 2% coverage.
- **Video/simple shaders** (v0.23, v0.24): 2 × 2 quadrants. Floor 0.5% (lenient — CI headless may have limited codec support).

**(c) Bounding box spans ≥ minimum** — catches collapsed renders (#351).  
The bounding box of all lit pixels must span ≥ 20% of canvas width and height (circular default).

**(d) Lit-mass centroid within tolerance** — catches systematic offsets (#350/#351).  
The centroid of all lit pixels must be within ±25% of the canvas centre (circular default).

### Region floor tuning

Floors live in `scripts/lib/visual-smoke-config.mjs` under `COVERAGE_DEFAULTS` and `COVERAGE_SHADER_OVERRIDES`. Per-shader overrides are plain numeric config — reviewable as a PR diff, no binary files.

To tighten a floor after verifying stability:
1. Edit the relevant entry in `COVERAGE_SHADER_OVERRIDES`.
2. Run `SMOKE_PROFILE=ci npm run smoke:visual` locally against a production build.
3. Confirm PASS with the tightened floor.
4. Open a PR with the config change — the diff is human-readable.

### Failure artifacts

On a coverage failure, the harness saves a `coverage-map.json` in the scenario output directory alongside the screenshots. The JSON includes:
- `failures[]` — human-readable failure messages (e.g. `"ring2_sector1 coverage 0.3% < 3.0% floor"`)
- `stats.regions[]` — per-region lit/total pixel counts
- `stats.bbox` and `stats.centroid` — global geometry stats
- `config` — the floors that were applied

No golden-image baseline is required to interpret a failure: the coverage map and screenshot together fully describe the problem.

---

### What the harness checks

- Module loads via `window.__TEST_HOOKS__.loadModuleFromUrl`
- Canvas / HTML fallback renders (non-blank screenshot + `readPixels` when available)
- Console hard-fails on: bounds violations, buffer mismatches, `[DURA-PARITY]` errors (without ✓)
- Captures: `activeRenderer`, `audioEngine` (worklet / ScriptProcessor), `liteMode`
- Seeks rows `0, 8, 16` and captures frames
- **Structural coverage assertions** per layout-aware region (see above)

### Deterministic capture

The harness applies determinism guards before pixel capture:
- `deviceScaleFactor: 1` in Playwright context (pinned, not display-DPR-dependent)
- CSS `animation-duration/delay/transition` collapsed to 0.001ms before capture
- `document.fonts.ready` awaited before screenshot

### Related commands

```bash
npm run screenshot:shaders   # legacy alias → quick profile
npm run test:duration-parity # CPU/GPU packing unit test (no browser)
npm run capture:v046-paging  # v0.46 overlay paging deep-dive
npm run capture:trigger-tail # v0.30b / sustain tail capture
```

---

## Renderer policy for smoke scripts: WebGL2 is opt-in only (#462)

**Decision (#436 → Option B):** revive a real WebGL2 session, **opt-in only**. `?webgl2=1` (alias `?renderer=webgl2`) and the failure-card button start it.
A stored `localStorage.xasm1_pattern_renderer = 'webgl2'` or `window.DEBUG_RENDERER = 'webgl2'` still do **not** start WebGL2 (they are ignored with a warning — the opt-in is per page load,
never persisted), so scripts must pass the URL param. `?renderer=webgl2` therefore drives GLSL pixels (it is no longer a silent no-op), and the six scripts that requested it were retargeted below.
Limits: the failure-card button covers adapter/API/device/presentation-probe failures, where the main canvas is still untouched. After a **lost** WebGPU device the canvas is already a WebGPU context,
so the card can only hint `?webgl2=1` (reload) — the button does not cover device loss.

There is **no automatic WebGPU → WebGL2 fallback**. The GLSL WebGL2 session renders only when asked:

| How | Where |
|-----|-------|
| `?webgl2=1` (canonical; `?renderer=webgl2` is an alias) | forces WebGL2 for that page load — WebGPU is never attempted |
| "Use WebGL2 visualizer" button | on the WebGPU failure card, after a confirmed hard-fail; swaps backend in place |

Nothing about WebGL2 is persisted (`localStorage.xasm1_pattern_renderer = 'webgl2'` / `window.DEBUG_RENDERER = 'webgl2'` are ignored). While it renders, a badge
`WebGL2 fallback — WebGPU not in use` (`[data-webgl2-fallback-badge]`) is shown and one `console.warn('[Renderer] WebGL2 fallback active — WebGPU not in use (reason: <status>)')` is logged.
`window.currentPatternRenderer.backend` / `__TEST_HOOKS__.getActiveRenderer()` report the backend that actually rendered.

Pick the backend a script really needs — `?renderer=webgl2` used to be a silent no-op that ran WebGPU:

| Script | Backend |
|--------|---------|
| `smoke:audio`, `smoke:audio:ci` (`AUDIO_CHROME_ARGS` has no WebGPU flags) | `html` |
| `smoke:visual:ci` | `html` |
| `smoke:playhead` (renderer-independent; the CI job is GPU-less) | `html` |
| `bench:engine`, `scripts/bench-initlib-browser.mjs` (local only; default launcher passes `--enable-unsafe-webgpu`; keeps baselines comparable — they silently ran WebGPU before) | `webgpu` |
| `capture:trigger-tail`, `audit:shader-modes` (need a real `readPixels()`; GPU/Colab host) | `webgl2` via `?webgl2=1`, and they assert the active backend is the requested one |

Acceptance for the opt-in itself (needs `npm run dev` or a preview; not wired into `package.json`):

```bash
BASE_URL=http://localhost:5173 node scripts/webgl2-optin-acceptance.mjs
```

Scenario 1 `?webgl2=1` in Chromium *without* WebGPU · scenario 2 no param → failure card + button, click → badge, one warn, same `<canvas>` and `AudioContext`, no new `requestAdapter()`, survives a shader switch ·
scenario 3 no param *with* `--enable-unsafe-webgpu` → no badge, no warn (`EXPECTED_SKIP` for "WebGPU ready" on hosts whose WebGPU cannot present).
The WebGL2 look is the shared GLSL lens-cap approximation (not a per-shader port); use it for structure/playhead checks, not WGSL parity.

**WebGL2 readback and context hygiene (#492).** The WebGL2 renderer requests `preserveDrawingBuffer: true` only under automation
(`navigator.webdriver`, i.e. every Playwright/puppeteer script) or with `?debug=readback` — real users skip the per-frame copy. So
`window.currentPatternRenderer.readPixels()` from a script works unchanged; from a manual DevTools session add `?debug=readback`.
The renderer is a lazy chunk (`WebGL2PatternRenderer-*.js`, checked by `verify:bundle-budget`), fetched only on the opt-in. Both
WebGL2 surfaces — the opt-in pattern renderer and the hybrid overlay (`hooks/useWebGLOverlay.ts`) — survive context loss:

```bash
BASE_URL=http://localhost:4395 npm run smoke:webgl2-context
```

Scenario 1 `?webgl2=1` (pattern renderer) · scenario 2 hybrid overlay (v0.40, `?lite=0`; runs without the WebGPU flags — the overlay is
its own canvas). Each does two `WEBGL_lose_context.loseContext()` → `restoreContext()` cycles and asserts one warn per loss, zero draw
calls while lost, draws + real pixels after the restore, and no WebGL `INVALID_*` errors. Local/manual for now (not in CI).

---

## Release visual audit (`SMOKE_PROFILE=audit`, #559 / #563)

A mode of this same script, not a second harness: `npm run smoke:visual:audit` runs, in order,

1. **v0.55 cap readback** — a fixture with a note-on, a sustain and an expression-only cell is rendered at fixed uniforms on its own device, only the top-cap region is read back (`copyTextureToBuffer` + `mapAsync`), and the test asserts B>R for note-on and sustain, R>B for expression-only. It also checks that `public/shaders/patternv0.55.wgsl` equals the `npm run sync:shaders` output.
2. **Shader inventory** — every id in `ALL_SHADER_IDS` (xm-player: 31) and the go profile's single shader, each with compile, pattern render, playhead animation (n/a for video shaders) and hit-testing (n/a without embedded controls). The expected sets are read from `appConfig.ts` (`scripts/lib/load-app-config.mjs`), never hand-listed.
3. **Viewport matrix** — 6 viewports × DPR × themes × stage / `?lite=1` × 4 surfaces (main layout, song map, MIDI out, Copy diagnostics), pruned as listed by `buildAuditMatrix` (`scripts/lib/visual-audit-config.mjs`). DOM checks on every capture: horizontal scroll, controls outside the viewport, contrast, canvas backing-store size, context type (a black or silently-WebGL2 WebGPU capture fails).

```bash
# headed Chromium under Xvfb — headless fails the app's own swapchain probe on a GPU-less host
npm run build
xvfb-run -a -s "-screen 0 2600x1500x24" env BASE_URL=http://localhost:4173 BASE_URL_GO=http://localhost:4174 npm run smoke:visual:audit
```

The go profile needs its own build **without touching `build:go`**: `VITE_PUBLIC_MODE=1 npx vite build --outDir <dir>`, then `vite preview --outDir <dir> --port 4174`. Omit `BASE_URL_GO` (or set `AUDIT_SKIP_GO=1`) to skip it.

| Env var | Meaning |
|---|---|
| `AUDIT_OUT` | output dir (default `docs/planning/assets/release-visual-audit/`, holds the screenshots and `report.json`) |
| `AUDIT_PHASES` | comma list of `cap,inventory,matrix` |
| `AUDIT_SHADERS` | restrict the inventory to these shader ids |
| `AUDIT_ONLY` | restrict the matrix to capture ids that contain this text |
| `AUDIT_KEEP` | `1` = do not clear the output dir before a full matrix run |
| `AUDIT_SKIP_GO` | `1` = skip the go profile |

Determinism: `page.clock.install()` + `setFixedTime()` before navigation, the pattern pinned to row 8, adapter + two rAFs awaited. Every capture records its effective DPR, the canvas backing-store size and the context type. A full-page screenshot that Playwright cannot finish (software WebGPU can starve the compositor) falls back to CDP `captureBeyondViewport`; the method is recorded as `screenshotMethod` in `report.json`. Baselines stay a manual artifact: the screenshots are for people to look at, nothing diffs them. Findings go in `docs/planning/release-visual-audit.md`.

## Firefox and WebKit (`smoke:cross-browser`, #590)

Checks that a served build loads, plays and stays quiet in Playwright's Firefox and WebKit. Every other smoke here runs Chromium.

**Playwright WebKit is not Safari.** It is a separate build of the engine with its own media stack, on any OS. A green run does not close the Safari row in `docs/releases/v1.0.0.md`; real Safari stays a manual release check.

```bash
npx playwright install --with-deps firefox webkit
npm run build:go:verify
VITE_APP_BASE_PATH=/xm-player/ npm run preview -- --port 4173 --host 127.0.0.1
```

```bash
BASE_URL=http://127.0.0.1:4173/xm-player/ npm run smoke:cross-browser
```

On a machine without a sound card, start a sound server first. Without one, Firefox leaves the AudioContext `suspended` and "Play works" fails:

```bash
pulseaudio --start --exit-idle-time=-1 && pactl load-module module-null-sink
```

Each engine gets two passes in fresh contexts: `?renderer=html`, and the bare URL (the no-WebGPU path). Each pass checks that the page is isolated, the app and the default module load, a click on Play starts playback, the position rises by at least 4 s in a 5 s window, and there are no unexpected console errors or warnings. The window starts 3 s after Play because the UI extrapolates the playhead for up to 2 s over stalled audio. Expected console lines are in `ALLOW` in `scripts/cross-browser-smoke.mjs`, each with its reason.

| Variable | Default | Notes |
|----------|---------|--------|
| `BASE_URL` | required | Served build, with the subpath |
| `OUTPUT_DIR` | `./artifacts/cross-browser-smoke` | `report.json` and `<engine>-<pass>.png` |
| `TIMEOUT` | `60000` | Page and module load timeout, ms |
| `INJECT_FAULT` | none | `pause-worklet` (silences the worklet behind the UI; the position check must fail) or `console-error` (the console check must fail) |

Any failed check exits 1. A browser that cannot launch is a failure, and the other engine still runs. `report.json` also records the audio path each pass took (shared position ring, position messages or ScriptProcessor).

CI runs it in `.github/workflows/cross-browser.yml` and uploads the report and screenshots on failure. It is not a required check; promote it after 10 consecutive green runs on `main` without retries.

---

## Manual WebGPU desktop checklist

Run against **`npm run dev`** (DURA parity only logs in dev builds).

1. Open `http://localhost:5173/?renderer=webgpu` (WebGPU is required for GPU viz; WebGL2 is **opt-in only** — `?webgl2=1` or the failure-card button, never automatic — see `window.__WEBGPU_PROBE__` on failure)
2. Load `/4-mat_madness.mod` and `/test.xm` (or any `.it` if available)
3. DevTools console:
   - [ ] `[DURA-PARITY] ✓` for both MOD and IT (high-precision shaders)
   - [ ] No `[WebGPU]` init / pipeline errors
   - [ ] Audio badge shows **⚡ Worklet** (not 🐌 Script) when worklet loads
4. Shader spot checks:
   - [ ] **v0.57** — loud steps bloom brighter; bottom emitter = velocity; sustain sin-pulse
   - [ ] **v0.30b** — instant note-on; cyan holds through sustain; fades at note-off
   - [ ] **v0.46/47/48** — octave gradient on wide-range module; sustain to B-9 on v0.47
   - [ ] **v0.55** — oscilloscope trace visible when playing
5. **Play button** — click ▶️; canvas must not scroll off-screen (see `utils/scrollContainer.ts`)
6. Optional: `?lite=0` on desktop — full shaders unchanged

## Manual mobile / lite checklist

Emulate mobile in DevTools **or** use a real phone:

1. `?lite=1` — forces lite: v0.21, 512×512, no bloom, no WebGL overlay
2. `?lite=0` on mobile UA — full desktop path
3. [ ] No WebGPU console errors (no automatic fallback — WebGL2 only via the opt-in, with its "WebGL2 fallback — WebGPU not in use" badge; HTML via `?renderer=html`)
4. [ ] Lite toggle in header matches `?lite=` behavior

---

## CI behaviour

Two jobs in `.github/workflows/ci.yml` run in parallel, each with its own `npm run build` and `vite preview` on port 4173:

**`visual-smoke`** (required)
1. `npm run build`, then `vite preview`
2. `SMOKE_PROFILE=ci npm run smoke:visual` — HTML, coverage assertions included
3. Uploads `artifacts/visual-smoke/` on failure (5-day retention)

**`visual-smoke-webgpu`** (experimental, best-effort)
1. Same build + preview
2. The WebGPU coverage step (`continue-on-error: true`), see below
3. Always uploads `artifacts/visual-smoke-webgpu/` (5-day retention)

The WebGPU run lives in its own job because it took ~60 s of what was a ~4 min `visual-smoke` job and nothing depends on its result; as a separate job it no longer lengthens the required check.

### WebGPU promotion path

The WebGPU coverage step currently runs with `continue-on-error: true` because headless WebGPU compositor flakiness on Linux/SwiftShader is documented (the compositor can fail to present while rendering succeeds internally). 

**To promote to required:**
1. Confirm the WebGPU step passes cleanly across ≥ 5 consecutive CI runs on main.
2. Remove `continue-on-error: true` from the `webgpu-coverage` step of the `visual-smoke-webgpu` job in `.github/workflows/ci.yml`.
3. Change the upload step from `if: always()` to `if: failure()`.
4. Either make the job's result part of the required checks, or fold the step back into `visual-smoke`.

WebGPU is **not** required in CI — headless WebGPU is recorded as `EXPECTED_SKIP`. Use the manual checklist above for WGSL verification.
