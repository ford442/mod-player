# Release 3/5 visual audit — cross-viewport + patternv0.55 cap check

Part of the #559 release freeze; feeds #563. It does not touch #561 (build / deploy) or #562 (CI browser smoke): no build or deploy file changed (`deploy.py`, `vite.config.ts`, the `build:go` script).

- **Harness:** `npm run smoke:visual:audit` — the `audit` profile of `scripts/visual-smoke.mjs` (see [`docs/VISUAL_SMOKE.md`](../VISUAL_SMOKE.md#release-visual-audit-smoke_profileaudit-559--563)). Not a second harness.
- **Run:** headed Chromium 158 under Xvfb on SwiftShader WebGPU (headless fails the app's own swapchain probe), fixed clock (`page.clock.install()` + `setFixedTime()` before navigation), pattern pinned to row 8, adapter + two rAFs awaited, render loop frozen on the settled frame for the screenshot.
- **Evidence:** `docs/planning/assets/release-visual-audit/` — 53 matrix screenshots, `inventory/` shader thumbnails, and `report.json` (per capture: effective DPR, backing-store size and context type for every canvas, layout metrics, contrast, console). Baselines stay a manual artifact: nothing diffs these images.

## Result

| Check | Result |
|---|---|
| v0.55 cap readback (top-cap region only, `copyTextureToBuffer` + `mapAsync`) | **pass** — note-on B>R (R4.64 B6.65), sustain B>R (R0.64 B1.17), expression-only R>B (R8.13 B0.29) |
| `public/shaders/patternv0.55.wgsl` vs `npm run sync:shaders` | **in sync** (was already in sync before this change; checked by the audit and `tests/unit/v055CapFixture.test.ts`) |
| xm-player shader set, asserted from `appConfig.ts` | **31 = 5 square + 24 circular + 2 video**, picker lists exactly that |
| go shader set, asserted from `appConfig.ts` | **1 = `patternv0.30b.wgsl`** |
| Inventory (compile / pattern render / playhead / hit-test) | **31 / 31 pass** (playhead n/a for video shaders; hit-test n/a without embedded controls; 8 shaders have embedded controls and all pass) |
| Matrix | **53 / 53 captures, 0 blockers** |
| Horizontal scroll at 360 and 390, chrome mode | **none** — `scrollWidth == clientWidth` on every capture |
| WebGPU captures black or silently on WebGL2 | **none** — all 53 on `webgpu`, lit fraction ≥ 0.38 |
| Console errors / warnings from our code in the matrix run | **0** |

## Defects

One row per defect. Screenshots are from the final run, i.e. **after** the fixes for the blockers (the pre-fix state is described in the Detail column; it was not archived as an image).

| # | Severity | Status | Surface | Viewport | DPR | lite / stage / theme | Screenshot | Detail |
|---|---|---|---|---|---|---|---|---|
| B1 | blocker | **fixed** | main | 360, 390 | 1 | 0 / chrome / dark | `360x780_dpr1_dark_chrome_lite0_main.jpg` | The transport row in `components/Controls.tsx` did not wrap (404 px wide), so the page scrolled horizontally at 360 and 390 and controls ran off-screen. `flex-wrap` on the row. |
| B2 | blocker | **fixed** | main | 360 | 1 | 0 / chrome / dark | `360x780_dpr1_dark_chrome_lite0_main.jpg` | The two file-input rows were 1 px wider than the viewport at 360 (`scrollWidth` 361 / 360). `min-w-0 max-w-full` on the row, `min-w-0 flex-1` on the input. The check is strict now (integer `scrollWidth`, no tolerance). |
| B3 | blocker | **fixed** | main | 1366 | 1 | 0 / chrome / light | `1366x768_dpr1_light_chrome_lite0_main.jpg` | Page title 1.1 : 1, status line 1.4 : 1, the active panel toggles 1.3 : 1 and the DIY Moving Head button 1.4 : 1 on the light theme (hard-coded `text-white`, `text-yellow-400`, `text-cyan-300` on a light surface). They use the theme tokens now (`--text-primary`, new `--text-status`, `--text-accent`, `--panel-inset`). |
| B4 | blocker | **fixed** | main / midi | 1366 | 1 | 0 / chrome / light, beige-classic | `1366x768_dpr1_beige-classic_chrome_lite0_main.jpg`, `1366x768_dpr1_light_chrome_lite0_midi.jpg` | `Rack` toggle, `Enable MIDI` / `Enable MIDI out` buttons (1.8 : 1 on light), and seek times, `Active`, `Reset mappings`, `Default mapping table` (1.7 : 1 on beige-classic, hard-coded `text-gray-400`). Moved to the same theme tokens. |
| B5 | blocker | **fixed** | pattern render | all (inventory) | 1 | — | `inventory/patternv0.52.jpg` … `0.56`, `0.59` | Six shaders (v0.52–0.54 through `circular_night_body.wgsl`, v0.55, v0.56, v0.59) declared a `texture_1d` binding the host always creates as 2D, so pipeline creation failed and the shader never drew (23 / 31 passed before). Bindings 6 and 7 are `texture_2d<f32>` now, `textureLoad` with a `vec2` coordinate; `public/shaders/` regenerated with `npm run sync:shaders`. `tests/unit/shaderTextureDimensions.test.ts` forbids `texture_1d`. The v0.55 cap fixture mirrors the host bind-group layout, so it fails on the pre-fix shader. |
| B6 | blocker | **fixed** | pattern render | all (inventory) | 1 | — | `inventory/patternv0.23.jpg`, `inventory/patternv0.24.jpg` | The video shaders drew black and logged `Destroyed texture`: `renderWebGPUFrame`'s bind-group refresh used a stale `videoTexture` / `textureResources` after the video state was recreated. `WebGPURenderer.ts` syncs both from `frameState.videoState` first. |
| P1 | polish | open → #563 | main (all surfaces) | all | 1, 2 | 0, 1 / chrome / all themes (52 of 53 captures; not in stage mode) | `360x780_dpr1_dark_chrome_lite0_main.jpg` | The sample-list `Samples` label and index numbers (`01`, `02`, …) are 2.35 : 1 at 10–12 px. Above the blocker line (2 : 1) but below WCAG AA. |
| P2 | polish | open → #563 | main | 360 (all with DPR 2) | 2 | 0 / chrome / dark | `360x780_dpr2_dark_chrome_lite0_main.jpg`, `2560x1440_dpr2_dark_chrome_lite0_main.jpg` | The pattern canvas backing store is not scaled by DPR (326 × 326 CSS → 326 × 326 backing at DPR 2; 1024 → 1024 at 2560), so the visualizer is soft on high-DPI screens. The VU / other canvases are scaled. |
| P3 | polish | open → #563 | main | 1366 | 1 | 0 / chrome / dark | `1366x768_dpr1_dark_chrome_lite0_main.jpg` | The pattern canvas is 1024 CSS px tall, so at 1366 × 768 the dial is cut off at the fold and the embedded Play / Stop zones (v0.37+) are below it; the hit-test probe has to scroll. v0.30b (the go shader) has no embedded controls. |
| P4 | polish | open → #563 | diagnostics | 360 | 1, 2 | 0 / chrome / dark | `360x780_dpr1_dark_chrome_lite0_diagnostics.jpg` | The debug panel is a fixed 280 px overlay that covers the page header and the first transport buttons at narrow widths. It closes with ✕ and does not affect the other surfaces. |

Ranking rule used by the audit: contrast below 2 : 1, horizontal scroll, and a control outside the viewport are blockers in chrome mode at 360 / 390 and polish elsewhere; a black or WebGL2-fallback WebGPU capture is always a blocker. The contrast sample lists at most 8 elements per capture, so the per-capture count is a floor.

### Checklist for #563 (polish; no new issues)

- [ ] P1 — sample list `Samples` / index contrast (2.35 : 1) on every theme
- [ ] P2 — scale the pattern canvas backing store by DPR (or document the 1× render as intentional)
- [ ] P3 — canvas taller than a 768 px viewport: dial and embedded transport below the fold at 1366 × 768
- [ ] P4 — debug panel overlay at 360

## Differences from the issue text

- **The go build has no shader picker.** `GlobalControlsBar.tsx` gates the Shader Gallery on `!IS_PUBLIC_MODE`, so the go profile cannot "list one option". The audit passes the go check when the picker is absent or lists exactly `patternv0.30b.wgsl`, and records a note in `report.json`; the one-shader set itself is enforced by `appConfig.ts` plus `shaderPrefsStore`.
- **`patternv0.37` is not in the catalog** (`ALL_SHADER_IDS` has no such id), so the inventory covers the 8 shaders that do have embedded controls (`hitTestProfile`), read from the registry rather than hand-listed.
- **The public v0.55 copy was already in sync**; the readback is what found the real v0.55-adjacent breakage (B5: v0.55 itself could not compile its pipeline).

## Skipped combinations

Pruned by design (`buildAuditMatrix` in `scripts/lib/visual-audit-config.mjs`):

- 768, 1366, 1920, 390 at DPR 2 — DPR 2 is sampled at the two extremes (360, 2560).
- Light / precision / amber-mono / beige-classic, stage mode and `?lite=1` at every viewport except 1366 × 768.
- Stage mode × song map / MIDI out / diagnostics — stage mode hides all chrome with `display: none`; only the visualizer remains.
- DPR 2 × themes / stage / lite.

## Reproducing

```bash
npm run build
xvfb-run -a -s "-screen 0 2600x1500x24" env BASE_URL=http://localhost:4173 BASE_URL_GO=http://localhost:4174 npm run smoke:visual:audit
```

Environment knobs are in `docs/VISUAL_SMOKE.md`.
