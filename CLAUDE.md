# CLAUDE.md — AI Assistant Guide for mod-player (XASM-1 Player)

> **Read this file first.** It supersedes any other documentation for the purpose of making code changes.
> Refer to `docs/DEVELOPER_CONTEXT.md` for deeper architectural rationale and `AGENTS.md` for additional directives.

---

## Project Overview

**XASM-1 Player** is a browser-based tracker module player (MOD, XM, S3M, IT) with a WebGPU-powered visualization engine. It is designed to look and feel like a retro-futuristic hardware device.

**Core technology stack:**
- **React 18 + TypeScript + Vite** — UI framework and build tooling
- **libopenmpt (WASM)** — Accurate tracker module audio playback; a self-hosted real-WASM build (`public/worklets/libopenmpt-worklet.{js,wasm}`, see pitfall 4)
- **Web Audio API + AudioWorklet** — Audio rendering pipeline (ScriptProcessorNode fallback)
- **WebGPU + WGSL** — Hardware-accelerated visualization; **WebGL2** GLSL reference renderer and **HTML** grid as fallbacks
- **Tailwind CSS** — Styling
- **Three.js / React-Three-Fiber** — Optional 3D visualization mode

---

## Directory Structure

```
mod-player/
├── App.tsx                      # Root React component; wires state into the session/features contexts
├── appConfig.ts                 # SHADER_GROUPS (picker), default shader, theme/feature config
├── index.tsx, index.html        # Entry point; HTML shell (libopenmpt glue is injected by vite-plugins/libopenmptHtml.ts)
├── types.ts                     # Core TypeScript interfaces (PatternCell, ChannelShadowState, etc.)
│
├── app/                         # App-level hooks split out of App.tsx (keyboard actions, playlist, media, test hooks, lazy 3D shell)
├── context/                     # PlayerFeatures context (library / media / export callbacks from App — no player state)
├── store/                       # Zustand stores (player UI, shader prefs, renderSettingsStore: the derived RenderSettings, local library, fxStore: FX rack state + per-song presets)
├── audio/engine/                # PlayerEngine (#492): the player as a framework-free object — transport FSM, refs bag, snapshot store, command bindings
├── hooks/
│   ├── usePlayerEngine.ts       # React binding: usePlayerEngine(selector) via useSyncExternalStore; usePlayerView.ts derives from it
│   ├── useLibOpenMPT.ts         # Mounts the engine (init / dispose) — no longer holds player state
│   ├── libOpenMPT/              # Action factories the engine composes: module loading, transport actions, UI loop (createUpdateUI)
│   ├── audioGraph/              # Engine start paths: JS worklet, ScriptProcessor fallback
│   └── useKeyboardShortcuts.ts, usePlaylist.ts, useWebGPURender.ts, …
│
├── components/
│   ├── PatternDisplay.tsx       # PRIMARY VISUALIZATION — WebGPU context, shaders, render loop
│   ├── Controls.tsx, TransportBar.tsx, SeekBar.tsx   # Transport UI
│   ├── PatternSequencer.tsx     # HTML fallback pattern grid (wired via src/renderers/html/)
│   ├── ChannelMeters.tsx, MetadataPanel.tsx, Playlist.tsx, MediaOverlay.tsx, …
│   └── Studio3D.tsx, CameraRig.tsx, icons.tsx        # Three.js 3D mode (lazy), SVG icons
│
├── audio-worklet/
│   ├── js/                      # Typed worklet SOURCES (esbuild → public/worklets/): openmpt-processor.ts, fx-character-processor.ts, fx/ (DSP kernels)
│   ├── libRuntimeReady.ts, workletProtocolConstants.ts   # Bundled into the worklet
│   ├── fxCharacterParams.ts     # FX character-stage contract (processor name, AudioParams, latency) — shared
│   └── protocol.ts, jsWorkletDispatch.ts     # Main-thread side of the worklet message protocol
│
├── audio/fx/                    # FX rack (#453) — see docs/FX_RACK.md. Main chunk: types, spec/, fxBootstrap, fxHost,
│                                #   fxVisualState. Lazy chunk: fxRackController, FxRack, FxSlot, modules/, room/, offline/
│
├── audio/midi/                  # MIDI out (#538): clock / transport / note-out observer of the PlayerEngine — docs/MIDI_CONTROLS.md
├── audio/export/                # Export Studio (#551): planner, worker pool, job runner, zip/folder sinks, README — docs/EXPORT.md
├── workers/                     # Parser, export (#551: probe + one render job per message), and module-create (#513) Web Workers
├── utils/                       # Pure helpers: shaderRegistry/shaderVersion, gpuPacking, geometryConstants, playheadPrediction, …
├── src/renderers/               # Pattern renderer abstraction (webgpu/webgl2/html selection)
├── shaders/                     # WGSL source shaders (+ shaders/lib/ includes); synced to public/shaders/
├── wasm/                        # xasm_inspect.cpp: C++ module-inspection shim linked into the shared libopenmpt pair (pitfall 4)
├── vite-plugins/                # COOP/COEP headers + chunking, libopenmpt <script> injection
├── scripts/                     # Build/verify/smoke scripts (Node + shell)
├── tests/                       # Vitest suite (npm test)
├── docs/                        # Architecture notes, planning, smoke-test guides
├── public/
│   ├── worklets/                # openmpt-worklet.js + fx-character-worklet.js (generated AudioWorklet processors) + libopenmpt-worklet.{js,wasm} (real-WASM libopenmpt: worklet, main thread, parser worker) (static assets)
│   ├── ir/                      # FX room impulse responses (*.opus + PCM WAV fallbacks; generated by npm run gen:irs)
│   └── shaders/                 # Public-served copies of shaders
├── archive/                     # Experimental code that is NOT built or linted
│
├── vite.config.ts               # Vite config (base path, CORS headers, WASM assets, chunking)
├── tsconfig*.json               # app (strict), node (configs), scripts, worklet, tests
├── tailwind.config.js           # Tailwind (scoped content paths to avoid OOM)
├── eslint.config.js, postcss.config.js
└── package.json
```

---

## Development Commands

```bash
npm run dev          # Start Vite dev server at http://localhost:5173
npm run build        # tsc + Vite production build → dist/
npm run preview      # Preview production build locally
npm run typecheck    # TypeScript type-check only (no emit): app + vite/vitest configs + scripts/ (tsconfig.node.json, tsconfig.scripts.json)
npm run preflight    # Run before every commit: CI's `lint-and-build` job *is* this chain (stops at first failure, no network needed after `npm ci`)
npm run verify:lockfile # package-lock.json metadata guard (lockfileVersion 3, resolved + integrity)
npm run lint         # ESLint (zero-warning budget; hard CI gate; type-aware no-floating/misused-promises in audio/, hooks/, src/, utils/, audio-worklet/)
npm run build:js-worklet # Compile the typed worklets (openmpt-processor.ts → openmpt-worklet.js, fx-character-processor.ts → fx-character-worklet.js; esbuild)
npm run build:js-libopenmpt # Real-WASM libopenmpt for the JS engine → public/worklets/libopenmpt-worklet.{js,wasm} (emsdk 3.1.51; committed); `-- --playback` → the worklet's shared-memory libopenmpt-playback.{js,wasm}
npm run verify:js-libopenmpt # Static + instruction-level feature + boot/render/corrupt-input checks of both pairs, incl. a boot through the compiled processor in a fake worklet scope (no emsdk needed); `node scripts/verify-js-libopenmpt.mjs --boot <glue.js>` boots any build (e.g. `--debug`) that way
npm run gen:module-formats # utils/moduleFormats.generated.ts + public/sw.js's list from the committed wasm's openmpt_get_supported_extensions() (also run by build:js-libopenmpt); verify:module-formats checks it
npm run smoke:create-thread # #513: 16 MiB IT loaded while a MOD plays, create worker vs ?audioCreate=worklet (needs a preview on BASE_URL)
npm run smoke:boundaries # #564: an injected render error in each error boundary shows recovery UI, audio controls stay usable
npm run smoke:redeploy   # #564: a simulated redeploy — an open tab and a returning browser both end on the new build without a hard refresh; offline reload
npm run smoke:edge       # #564: zero-byte / truncated / oversized / 64-channel / unsupported files, dead + slow library API, blocked storage, rapid switching, background tab, output-device removal, context loss (docs/EDGE_CASES.md)
npm run soak             # #564: 30 min playback + 50 loads + 50 shader switches at 1080p; judged on a real GPU only (docs/SOAK.md)
npm run check:cache-headers -- <https://host/base/> # #564: a live host's headers vs the cache policy, printed curl-style (docs/DEPLOY.md)
npm run smoke:fx:ci  # FX rack on headless Chrome (#453): bypass null, crossfade clicks, parity, character CPU (needs a preview on BASE_URL)
npm run smoke:cross-browser # #590: load, play and console checks in Firefox and Playwright WebKit (not Safari; needs a preview on BASE_URL, docs/VISUAL_SMOKE.md)
npm run smoke:export # Export Studio (#551): stems zip nulls against the mix, save-picker stream, cancel, peak memory (needs a preview on BASE_URL)
npm run gen:irs      # Synthesize Opus IRs + PCM WAV fallbacks → public/ir/ + manifest (needs ffmpeg/libopus; outputs committed)
npm run verify:irs   # IR files match the manifest and the synth spec (no ffmpeg; tests/build/irAssets.test.ts runs it)
node scripts/symbolicate.mjs report.json # Name the wasm-function[N] frames of a "Copy diagnostics" fault report (docs/FAULT_REPORTS.md)
python3 deploy.py    # Build + SFTP upload to production server
```

**Browser requirement:** WebGPU requires Chrome 113+, Edge 113+, or Arc. For headless testing pass `--enable-unsafe-webgpu`. When WebGPU is unavailable, use `?renderer=html` (DOM grid) or opt in to the GLSL WebGL2 session with `?webgl2=1` — it is never selected automatically.

### Pattern Renderer Backends

| Backend | Entry | Use case |
|---------|-------|----------|
| `webgpu` | default | Production visuals (WGSL + bloom) — **required** for GPU viz this phase |
| `webgl2` | `?webgl2=1` (alias `?renderer=webgl2`), or the **Use WebGL2 visualizer** button on the WebGPU failure card | **Opt-in only, never automatic, never persisted** (per page load). Simplified GLSL pattern + playhead with a persistent `WebGL2 fallback — WebGPU not in use` badge and one `console.warn`; `readPixels()` works from a later task under automation (`navigator.webdriver`) or `?debug=readback` — the only cases that pay for `preserveDrawingBuffer` (`utils/webglContext.ts`). Survives `webglcontextlost` → restored, like the hybrid overlay; lazy chunk (`WebGL2PatternRenderer-*.js`). A stored / `DEBUG_RENDERER` `'webgl2'` is ignored |
| `html` | `?renderer=html` | DOM pattern grid (tracker UI), not a GLSL shader session |

Toggle `webgpu`/`html` via debug panel (🔍), `localStorage.xasm1_pattern_renderer`, or `window.DEBUG_RENDERER`; the debug panel lists the resolved backend + reason (`backend`, `backendReason`). Opt-in state lives in `src/renderers/webgl2/optIn.ts`. WebGL2 debug: **Alt+D** cycles wireframe/UV/playhead modes (dev only). Smoke-script renderer policy: `docs/VISUAL_SMOKE.md`.

**Deployment env var:** `VITE_APP_BASE_PATH=/xm-player/ npm run build` for subdirectory hosting.

---

## Architecture: The Two Worlds

Audio logic is split strictly between two contexts that **cannot share state directly**.

### Main Thread (`audio/engine/PlayerEngine.ts`, mounted by `hooks/useLibOpenMPT.ts`)
- Initializes the self-hosted real-WASM libopenmpt (`window.libopenmptReady` promise; see pitfall 4)
- Loads module files into WASM memory (`libopenmpt_module_create_from_memory2()`)
- Acquires the one shared `AudioContext` from `utils/audioContextFactory.ts` and attempts to use `AudioWorkletNode`; falls back to `ScriptProcessorNode`
- Sends control messages to the worklet via `port.postMessage()`
- Reads current row/channel state from WASM, double-buffers via mutable refs (`channelStatesRef`, owned by the engine) to avoid React re-render floods
- Performs drift detection and timing correction for audio-visual sync
- React *observes* it (pitfall 17): components select snapshot fields with `usePlayerEngine(selector)`; the command bus, MIDI and `mediaSession` dispatch `EngineCommand`s

### Worklet Thread (`audio-worklet/js/openmpt-processor.ts`, compiled to `public/worklets/openmpt-worklet.js`)
- Runs the actual libopenmpt render loop at the AudioContext sample rate (locked to 48 kHz, pitfall 12)
- Sends position + VU data back to the main thread every ~16 ms (60 fps)
- **Rule:** No React state, no DOM APIs inside the worklet. All communication is strictly via `port.postMessage()`.

---

## Architecture: WebGPU Visualization

### `PatternDisplay.tsx` — The Rendering Engine
This is the central visualization file (578 lines; `audio-worklet/js/openmpt-processor.ts` and `src/renderers/webgpu/WebGPURenderer.ts` are larger). It:
1. Initializes a WebGPU context on a `<canvas>` element
2. Resolves **shader capabilities** from `utils/shaderRegistry.ts` (not filename `includes()` chains)
3. Allocates GPU buffers for pattern data and channel states
4. Runs a render loop with up to two passes:
   - **Pass 1 (Chassis/Background):** Renders the bezel/device chassis texture
   - **Pass 2 (Pattern):** Renders tracker data as a grid, spectrum, or circular display
5. Handles canvas mouse events via polar hit-testing when `hitTestProfile` is set

### Render settings (`docs/RENDER_SETTINGS.md`)
How a frame looks — backend, shader on screen, display steps, bloom / night / CRT, DPR cap, WebGL context attributes — is one derived `RenderSettings` value (`src/renderers/renderSettings.ts`, owned by `store/renderSettingsStore.ts`). `PatternDisplay` reads it with `useRenderSettings()`; never pass a setting to it as a prop, and never read localStorage / the URL or write a `getContext('webgl2', {…})` literal in a renderer (`tests/unit/renderSettings.test.ts`).

### Data Packing for GPU
Tracker cell data is bit-packed into `Uint32Array` buffers (2 × `u32` per cell: PackedA, PackedB) before upload. Three packers exist in `utils/gpuPacking.ts` and the compute shader; the layout is per shader (`ShaderMeta.highPrecisionPacking`):

| Packer | PackedA | PackedB | WGSL readers |
|---|---|---|---|
| `packPatternMatrix` and `packPatternMatrixComputeInput` (standard) | `[note:8 \| inst:8 \| volCmd:8 \| volVal:8]` | `[unused:16 \| effCmd:8 \| effVal:8]` | `patternv0.37`, `patternv0.48` (`(packedB >> 8) & 255`), `compute_note_duration.wgsl` input side |
| `packPatternMatrixHighPrecision` (v0.36+), and the output side of `compute_note_duration.wgsl` | `[note:8 \| inst(bit7=exprOnly):8 \| duration:8 \| volPacked:8]` | `[effCmd:8 \| effVal:8 \| durFlags:7 + trigger(0x8000) \| volCmdFull:8]` | `lib/packing.wgsl`, `lib/circular_led_*_body.wgsl`, `lib/velocity_led.wgsl`, the inline readers in `patternv0.50b/0.51/0.55–0.61`, `hooks/webGLShaders.ts` (GLSL overlay) |

**`volPacked` nibble rule** (`packVolNibbles` in `utils/openmptCommands.ts`, mirrored by `shaders/lib/openmpt_commands.wgsl`; the same integer math on both sides): high nibble = the exact libopenmpt `VolumeCommand` (0..15), low nibble = a 0..15 intensity — `(min(volVal, 64) * 15 + 32) >> 6` for set-volume / panning (0..64), `min(volVal, 15)` for the slide / vibrato / offset commands. Shaders read `volCmd = volPacked >> 4`, `volVal = f32(volPacked & 15) / 15.0`. `volCmdFull` (low byte of PackedB) is the unscaled command.

**Command values are libopenmpt's internal enums, not XM/MOD letters.** `openmpt_module_get_pattern_row_channel_command` indices are `0 NOTE, 1 INSTRUMENT, 2 VOLUMEEFFECT, 3 EFFECT, 4 VOLUME, 5 PARAMETER` (`PatternCommand`), and the values of 2 / 3 are `VolumeCommand` / `EffectCommand` from `soundlib/modcommand.h` (libopenmpt 0.8.9): ECx is `CMD_MODCMDEX` + `0xCx`, arpeggio is `CMD_ARPEGGIO`. All of them live in `utils/openmptCommands.ts` (no hand-typed effect constants elsewhere); `tests/wasm/patternCommandMapping.test.ts` pins them against the committed wasm.

**If you change data packing in TypeScript, you MUST update the bit-shifting logic in the corresponding WGSL shader(s).**

**Display steps (`docs/DISPLAY_STEPS.md`):** a shader with `ShaderMeta.displayStepsPaging` gets a row *window* — `min(steps, numRows)` slots, the page the playhead is on, a page-relative playhead — resolved once in `utils/displaySteps.ts` / `utils/overlayLayout.ts` for WebGPU, the GL overlay and WebGL2 alike. WebGPU binds a page-sized copy of the packed buffer (`WebGPURenderer.syncDisplayWindow`), GLSL reads `u_rowOffset + stepIndex`; never cap a draw at `stepsLength` without paging (that hid rows 32–63).

---

## Critical: Shader Registry (single source of truth)

> **Edit `utils/shaderRegistry.ts` + `appConfig.ts` + the WGSL file.**  
> Do **not** add new `shaderFile.includes('v0.XX')` chains in PatternDisplay / hooks.

Capabilities (layout, packing, canvas size, hit-test, oscilloscope, palette, bloom, etc.) live on `ShaderMeta` in `SHADER_REGISTRY`. Helpers in `utils/shaderVersion.ts` and geometry helpers read the registry via `resolveShaderMeta()`.

**When adding a new shader:**
1. Add `shaders/patternvX.YY.wgsl` (reuse `shaders/lib/` via `//#include`; run `npm run sync:shaders`)
2. Register one `ShaderMeta` block in `utils/shaderRegistry.ts`
3. Add a picker entry in `appConfig.ts` `SHADER_GROUPS`
4. Ensure WGSL uniforms match `fillUniformPayload` (`utils/gpuPacking.ts`, called from `src/renderers/webgpu/frameDraw.ts`)
5. Run `npm run test:shader-includes` + `npm run test:shader-registry`

**Include migration:** See `shaders/README.md` and `AGENTS.md` migration table. Capabilities live in `utils/shaderRegistry.ts` (not `shaderFile.includes()` chains).

---

## Key Type Definitions (`types.ts`)

```typescript
// Core tracker data
PatternCell    // { note, instrument, volCmd, volVal, effCmd, effVal }
PatternRow     // PatternCell[]
PatternMatrix  // PatternRow[]

// Real-time audio state fed to GPU
ChannelShadowState  // { volume, pan, frequency, active, ... }

// WASM bindings
LibOpenMPT     // Function bindings for the libopenmpt WASM module
```

---

## Code Conventions

- **File naming:** PascalCase for React components (`.tsx`), camelCase for utilities and hooks (`.ts`)
- **Styling:** Tailwind utility classes; avoid custom CSS unless Tailwind can't express it
- **TypeScript:** Strict mode. All strict flags enabled including `noUnusedLocals`, `noUnusedParameters`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`
- **React patterns:** Functional components with hooks only; no class components
- **Logging:** use `createLogger('Scope')` from `utils/log.ts` instead of `console.log` (ESLint `no-console` enforces it; `console.warn`/`error` stay allowed). `log`/`debug` print in `vite dev` and, in a production build, only with `?debug=log` or `localStorage.xasm1_debug_log = '1'`; `warn`/`error` always print. The Playwright smokes read `[PLAY]` lines from a production build, so `scripts/lib/audio-smoke-config.mjs` adds `debug=log` to its URL. **Never import `utils/log` from the AudioWorklet bundle** (`audio-worklet/js/**`, `workletProtocolConstants.ts`, `libRuntimeReady.ts`): `import.meta.env` does not exist in the esbuild IIFE (`tests/unit/logger.test.ts` enforces this)
- **Mutable refs for audio state:** Channel states use refs, not React state, to prevent render-cycle flooding from high-frequency audio data
- **Tests:** Vitest projects by directory — `tests/unit/` (pure, fast: `npm run test:unit`), `tests/wasm/`, `tests/webaudio/`, `tests/build/` (`vitest.config.ts`, #541; `npm test` runs all), plus `tsc` (app, worklet, tests, configs, scripts) and ESLint — all part of `npm run preflight`. Real Web Audio in vitest comes from `node-web-audio-api` (`tests/helpers/webAudioNode.ts`). WebGPU/audio behaviour needs a real browser: CI runs the Playwright smoke jobs (`smoke:visual`, `smoke:audio`, `smoke:playhead`, `smoke:fx:ci`)

---

## Common Pitfalls & Warnings

1. **Worklet cache:** Browsers cache AudioWorklet files aggressively. After editing `audio-worklet/js/openmpt-processor.ts` (and rebuilding `public/worklets/openmpt-worklet.js`), hard-refresh or disable cache in DevTools. The loader appends a content-hash `?v=`, so normal users pick up changes automatically.

2. **Shader-uniform coupling:** Shaders are **not** pure assets — they are tightly coupled to TypeScript host code. Any change to a shader's `struct Uniforms {}` requires a matching change in `fillUniformPayload` in `utils/gpuPacking.ts`.

3. **CORS / SharedArrayBuffer:** The Vite dev server, `public/.htaccess` and `public/_headers` all send `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` (not `credentialless`, which WebKit lacks, #516; `tests/build/crossOriginIsolationHeaders.test.ts`). They keep the page `crossOriginIsolated`, which the JS worklet's oscilloscope / audio-reactive `SharedArrayBuffer` (`utils/audioReactive.ts`), the shared-memory playback heap and off-thread module create (#513) need. Do not remove them. Any new cross-origin `<img>`/`<video>`/`<iframe>` needs `crossorigin` (see `mediaCrossOrigin` in `utils/remoteMedia.ts`) plus CORS or CORP from its host.

4. **libopenmpt is self-hosted real WASM:** `public/worklets/libopenmpt-worklet.{js,wasm}` (built by `npm run build:js-libopenmpt`, emsdk 3.1.51; tracked in git) is loaded in `index.html` (injected by `vite-plugins/libopenmptHtml.ts` with SRI + `?v=`) and is the **same pair** the parser worker uses (and the AudioWorklet on a page that is not crossOriginIsolated). It stays non-threaded — `verify:js-libopenmpt` reads the memory import from the binary. On an isolated page the AudioWorklet gets `libopenmpt-playback.{js,wasm}` instead (`--playback`: same flags plus `-sWASM_WORKERS`), and module **create runs on `workers/openmpt-create.worker.ts`**, which joins that heap; `process()` only swaps the finished module in (#513, `audio-worklet/createThreadProtocol.ts`, `public/worklets/README.md`). Never inject the playback pair into `index.html` or the parser worker, and never put create/destroy/malloc back on the audio thread's path (`tests/wasm/createThread.integration.test.ts`). The app waits on `window.libopenmptReady` before initializing. It never replaces `globalThis.WebAssembly` — do not reintroduce a wasm2js glue or a `__NATIVE_WEBASSEMBLY__` snapshot. Readiness = `onRuntimeInitialized` (`audio-worklet/libRuntimeReady.ts`), never "`_openmpt_*` is defined". Never export a real `stringToUTF8` from the glue (the app polyfills its own with a different signature); `npm run verify:js-libopenmpt` guards this. libopenmpt is **0.8.9**, its tarball sha256-pinned in `scripts/lib/libopenmpt-source.sh`; every wasm feature / exception flag, the `-Os` level, Closure on the release glue and the emsdk pin live in `scripts/lib/wasm-flags.sh`, another active emcc is an error, and `scripts/verify-wasm-features.mjs` checks the result instruction by instruction (wasm EH, saturating float→int, bulk memory, no SIMD; atomics only in the playback pair). The link runs inside the libopenmpt tree with a relative `-Lbin`: an absolute archive path leaked into ThinLTO's input order and made the playback wasm depend on the checkout path (`tests/build/wasmBuildPathIndependence.test.ts`; `.github/workflows/wasm-reproducibility.yml` rebuilds cold at two paths weekly; CI's emsdk scripts are pinned by `WASM_EMSDK_SCRIPTS_COMMIT`). **libopenmpt is built without LTO** (`WASM_LTO_FLAG="-fno-lto"` in `scripts/lib/wasm-flags.sh`, #561): with thin or full LTO, LLVM's wasm backend laid out a few huge exception-heavy functions (`openmpt::version::get_string`, …) one of two ways on identical bitcode depending on heap addresses, so cold rebuilds differed from the committed wasm; never add `-flto` back without re-running the cold rebuild at two paths (the measurements and the ~2 % render-budget cost are in that file). The playback link sets `EMCC_FORCE_STDLIBS=libwasm_workers`. Without it, emsdk 3.1.51 never runs the constructor that sets up the heap main thread's (the worklet's) TLS, which silently turns every typed C++ catch there into `catch (...)`, so libopenmpt rejects recoverable files. Keep it while the pin is 3.1.51; the truncated-IT checks in `verify:js-libopenmpt` fail without it (#515). The shared pair (only) also links `wasm/xasm_inspect.cpp`, the `xasm_*` module-inspection shim (sample headers + PCM peaks, envelopes, keymaps, one-call pattern dumps, the linear song timeline), wrapped by `utils/moduleInspect.ts`; it is compiled by libopenmpt's own make rule, must never reach the playback pair, and any libopenmpt internal it reads (list in `public/worklets/README.md`) changing means bumping `XASM_INSPECT_ABI_VERSION` on both sides. Module contents come from it — there are no per-format TypeScript parsers.

5. **Tailwind content paths:** `tailwind.config.js` explicitly scopes content to avoid OOM during builds. Do not add broad glob patterns.

6. **Symlink watcher:** Vite's FSWatcher is configured with `followSymlinks: false` to avoid an infinite-recursion crash from a CodeQL artifact symlink. Do not remove this.

7. **Video looping:** Video textures use a manual `requestAnimationFrame` loop for "ping-pong" playback — HTML5 native loop wasn't smooth enough. This is intentional.

8. **ScriptProcessorNode fallback:** When debugging audio glitches, determine which path is active (Worklet vs. ScriptProcessor). The messaging structure differs between the two.

9. **Race conditions in audio-visual sync:** `channelStatesRef` is a double-buffered mutable ref owned by the PlayerEngine. Do not replace it with React state — it will cause jank. Render loops (the GPU, `ChannelMeters`) read it every frame; the snapshot only carries a ≤10 Hz copy.

10. **MOD/XM playback regressions (#329 / #330):** libopenmpt must init **once** per `AudioWorkletGlobalScope`; reuse the worklet node on module reload; never `suspend()` `AudioContext` on normal stop; throttle worklet `position` postMessage to ~60 Hz; skip `node.disconnect()` on hot reload. See `docs/WORKLET_AUDIO_BUG.md` and `tests/unit/workletAudioLifecycle.test.ts`.

11. **JS worklet is generated (#435):** `public/worklets/openmpt-worklet.js` is compiled from `audio-worklet/js/openmpt-processor.ts` via `npm run build:js-worklet` (esbuild → classic IIFE script; AudioWorklet globals still can't `import()` reliably). It carries a `// generated — do not edit` header; edit the TS source instead, then rebuild. CI fails if the committed file drifts from a fresh build. `audio/engine/workletUrls.ts`'s cache-busting `?v=` comes from a content hash in `audio-worklet/js/worklet-version.generated.json` (also written by the build script) — no manual version bump. `audio-worklet/workletProtocolConstants.ts` is the single source of the message protocol — the type strings *and every message's fields* (#492): the main thread's zod schemas (`audio-worklet/protocol.ts`) and the worklet's allocation-free receive guard (`audio-worklet/workletProtocolGuard.ts`, bundled in) are both generated from its table, and `tests/unit/workletProtocolParity.test.ts` runs every message type through both — add or change a message there, never in one validator. On crossOriginIsolated pages position + VU (up to `MAX_VU_CHANNELS` = 64) travel through `audio-worklet/positionRing.ts`, a SharedArrayBuffer seqlock ring the UI loop drains (`utils/positionRingConsumer.ts`), not `position` messages; that path must stay allocation-free (`tests/unit/positionRingAlloc.test.ts`; numeric engine refs are a `NumberRef` class *with a numeric initializer* so doubles are not boxed). The same script builds the FX rack's character stage (#453): `audio-worklet/js/fx-character-processor.ts` → `public/worklets/fx-character-worklet.js`, versioned by its own `audio-worklet/js/fx-character-version.generated.json`, sharing its param contract with the main thread through `audio-worklet/fxCharacterParams.ts`. Its kernels (`audio-worklet/js/fx/`) must not allocate in `process()`: staged block loops with state in locals (no per-sample call that passes or returns a double), and a numeric initializer on every numeric field (the ES2020 bundle defines bare fields as `undefined`, which V8 then stores tagged). `tests/unit/fxCharacterAlloc.test.ts` and the `@noalloc` source guard enforce this.

---

12. **One `AudioContext` per page session:** `utils/audioContextFactory.ts`
    (`createPlayerAudioContext` / `getSharedPlayerAudioContext`) is the only
    place a context is constructed. `sampleRate` is locked to **48000** (the
    JS engine's libopenmpt renders there, and the playhead math
    `samplesWritten / sampleRate` needs a fixed rate); `latencyHint` is a
    *create-time* choice — `playback`, or `interactive` under stage mode /
    `?latency=interactive` — and is never re-applied by recreating the context.
    `tests/unit/audioContextFactory.test.ts` fails the build on a second call site.
    The **output device** moves under the live context (#492): `PlayerEngine.setOutputDevice`
    → `switchPlayerAudioSink` (`setSinkId`) — never a new context, a suspend or a close to switch.
    The context is constructed on the default output (not with the constructor's `sinkId`, which
    takes a stale id silently) and the engine moves it before any engine node connects
    (`callbacks.prepareAudioContext`, `audio/engine/outputDevice.ts`); `npm run smoke:output-device`
    switches between Chromium's fake outputs mid-song and checks the context object is unchanged.

13. *(Retired.)* The native C++ engine this pitfall described was removed
    (#505's ADR, `docs/ADR-native-engine.md`). The number is kept so references
    to pitfalls 14–16 stay valid.

14. **WebGPU pipelines are async and built before they replace anything (#449):**
    every render/compute pipeline goes through `createRenderPipelineChecked` /
    `createComputePipelineChecked` and every shader module through
    `createCheckedShaderModule` (`utils/gpuShaderCompile.ts`). The synchronous
    `create*Pipeline` never throws on validation errors, so it is banned in
    `src/renderers/webgpu/` and the bloom/compute utils (tests enforce this).
    `WebGPURenderer.initShader` builds the new pipelines first and only then
    releases the old shader, so a broken WGSL file keeps the previous one on
    screen and reports `SHADER-INIT: …` in `DebugInfo.errors`. Bloom renders the
    scene into `BLOOM_SCENE_FORMAT` (`rgba16float`), so every pipeline drawn in
    the bloom scene pass needs an HDR variant (`hdrPipeline` /
    `bezelHdrPipeline`); blur uniforms are one buffer per direction × layer.
    Debug info goes through `useThrottledDebugInfo`, not `useState`: it only
    re-renders PatternDisplay while the debug panel is open.
    The canvas is `configure()`d once per device and once per output-format
    change, only in `WebGPURenderer.applyCanvasOutput` (#492) — a resize just
    sets `canvas.width/height` from `devicePixelContentBoxSize` (the frame
    loop resizes the bloom targets). HDR output (`rgba16float` +
    `toneMapping: 'extended'`) is opt-in per shader (`ShaderMeta.hdrOutput`);
    every pipeline that draws to the canvas (pattern, bezel, bloom composite)
    is built for the configured format. `tests/unit/webgpuCanvasConfigure.test.ts`
    counts the calls.

15. **Transport is stopped / playing / paused — and pause is not stop (#461):**
    `isPlaying` and `isPaused` are mutually exclusive — both are derived from
    the transport FSM's phase (pitfall 17).
    *Pause* (`createPauseMusic`) silences the engine but keeps its cursor, the
    clock refs and the last position sample; *stop* resets all of those. Never
    implement pause with `stopMusic`, `AudioContext.suspend()` (pitfall 10) or a
    new worklet message — it is `postPause()` / the ScriptProcessor callback
    reading `isPausedRef` (a view of the FSM). The playhead is
    *extrapolated* from the last position sample on the audio clock, and that
    clock does not pause, so `utils/transportClock.ts` caps heard time while
    paused and rebases the stale sample on resume; skip that and resume jumps
    the playhead forward by the pause length. `play()` while paused **resumes**
    (`playShouldResume`); only `forceModuleLoad` really reloads, and a module
    loaded while paused is *cued* (loads silent, stays paused). Choose the
    engine to pause/resume from `playbackEngineRef` (written by the start
    paths): it says whether the JS worklet or the ScriptProcessor fallback is
    really rendering.
16. **Master chain has a single input (#453):** every engine (JS worklet,
    ScriptProcessor) connects to `masterInputRef`, **never** to
    `analyserRef`: `engine → masterInput → masterDirect → analyser → panner →
    gain → destination`. The FX rack attaches in parallel to `masterDirect`
    (`masterInput → rack → analyser`) through `audio/fx/fxHost.ts`, and owns
    `masterDirect.gain`. `ensureMasterOutputChain` is **connect-only** (a
    duplicate `connect()` is a no-op per spec), so re-asserting it on every
    play / hot reload keeps the performance-capture tap and the rack's edges.
    Don't put a bare `disconnect()` on a master node back.
    **Volume lives only in the master `GainNode`** (`gainNodeRef`, after the
    analyser): engines render at unity, so the analyser / GPU spectrum taps see
    the full-scale signal whatever the slider says (#489; `tests/webaudio/masterVolume.test.ts`).
    `tests/webaudio/audioMasterGraph.test.ts` holds the topology and sample-exact null
    tests (real Web Audio via node-web-audio-api, `tests/helpers/webAudioNode.ts`).
    The rest of the rack (docs/FX_RACK.md): audio never reads React state — the
    lazily loaded `audio/fx/fxRackController.ts` subscribes to `store/fxStore.ts`;
    `audio/fx/` modules other than types/spec/fxBootstrap/fxHost/fxVisualState
    must stay out of the main chunk (`verify-bundle-budget` checks);
    `new OfflineAudioContext` only under `audio/fx/offline/` and
    `audio/fx/testing/` (guard test); export renders through `buildFxGraph()`,
    the same builder as live; the GPU spectrum (pcmBus) is dry by design;
    per-song FX keys are SHA-256 fingerprints (`utils/songFingerprint.ts`),
    not `computeModuleHash`.

17. **The player is a PlayerEngine React observes; the transport is an FSM (#492):**
    `audio/engine/PlayerEngine.ts` owns the engine handles, the refs bag
    (`audio/engine/engineRefs.ts`) and a snapshot store; it imports no React
    (ESLint rule + `tests/unit/playerEngineImports.test.ts` over the whole import
    graph). The transport is one value, `phase` (idle / loading / ready /
    playing / paused / stopped / faulted / recovering / spFallback), changed
    only by `transport.send(event, to)` against the table in
    `audio/engine/transport.ts` — an illegal edge throws in dev and tests.
    **Never write a transport flag:** `isPlayingRef` / `isPausedRef` are views
    of the FSM (writes are ignored); the start paths report through
    `callbacks.setIsPlaying(true | false)` (= `started` / `fault`), and a report
    that no longer fits the phase is stale (the engine silences it). Other
    former duplicates are views too: `seekAcknowledgedRef` ↔ `pendingSeekRef`,
    `spFallbackTriggered` ↔ `playbackEngineRef`, `workletLoadedRef` per
    AudioContext. React reads with `usePlayerEngine(selector, isEqual?)`
    (`hooks/usePlayerEngine.ts`) — select narrowly: a component re-renders for
    the fields it selects, so keep row-rate fields (`playbackRowFraction`,
    `playbackSeconds`) in small leaf components (`LiveSeekBar`). Transport /
    seek / volume / pan / loop / mute commands are `EngineCommand`s
    (`audio/engine/engineCommands.ts`); the bus validates MIDI payloads there.
    Master volume / pan / mute are engine state (`setMasterVolume` — the
    GainNode only, pitfall 16). Start-path config is live (getters), and
    `processModuleData` drops a parse superseded by a newer load.

18. **MIDI out is an observer with its own clock (#538):** `audio/midi/midiOutController.ts` reads the
    PlayerEngine (transport FSM edges, `onSeek`, `pollPosition`, `getPatternMatrix`) and never writes it
    or touches `audio-worklet/`. It runs on its own 10 ms `setInterval`, **not** on the rAF UI loop
    (rAF stops in a hidden tab, and a DAW user keeps the DAW in front): `pollPosition()` drains the shared
    position ring itself. Messages are stamped from the audio clock through `AudioPerfClock` — a slow
    average of heard-time readings, because a raw `getOutputTimestamp()` jitters by milliseconds — and
    handed to `MIDIOutput.send(data, timestamp)` up to 100 ms early. Sent messages cannot be recalled
    (`MIDIOutput.clear()` is not in Chromium), so `PulseGrid.anchor` waits for the pulses already out
    instead of overlapping them, and a tempo change is followed from the next pulse not yet handed out,
    never deferred to a row boundary. Transport bytes follow FSM edges, not React state; the clock tick
    must stay shorter than the worklet's ~16.7 ms report interval (`pollPosition` returns only the newest
    report). `tests/unit/midiOutController.test.ts` runs it against a simulated worklet and audio clock.
    It is a **lazy chunk** (`midiOutController-*`, checked by `verify-bundle-budget`): eager code reaches
    it only through `hooks/useMidiOutRestore.ts`'s dynamic import and `components/MidiOutPanelLazy.tsx`.

19. **Cache policy, build versioning and error boundaries (#564):**
    *Caching* is by URL, written once in `public/.htaccess` / `public/_headers` and pinned by
    `tests/build/cachePolicy.test.ts`: a URL that names its content (`assets/<name>-<hash>.<ext>`, or a runtime file
    with `?v=<hash>`) is `public, max-age=31536000, immutable`; everything addressed by name (`index.html`, `sw.js`,
    `version.json`, the manifest, icons, un-versioned shaders) is `no-cache` + a validator. **Never give a
    name-addressed file a max-age**, and never request a shader / worklet / texture / libopenmpt file without going
    through `utils/assetUrl.ts` (`vite-plugins/assetVersions.ts` writes the `?v=` table into `index.html`). `Header
    set` (not `always`) keeps errors off the immutable rule. `npm run check:cache-headers` checks a live host.
    *Build identity:* `version.json` + `public/sw.js`'s `BUILD_ID` come from the build, never a hand-bumped
    constant. `utils/buildUpdate.ts` / `hooks/useBuildUpdate.ts` notice a newer build (focus, visibility, an
    interval) and show `UpdateBanner`; `requestServiceWorkerUpdate()` is called from registration **and** on
    detection (a `register()` promise can stay pending once audio starts — do not chain the update behind it).
    *Boundaries:* `components/ErrorBoundary.tsx` (root), `ChromeBoundaries.tsx` (visualizer, each side panel),
    `LazyBoundary.tsx` (a lazy chunk that failed to load → retry, one automatic reload) — all below `App`, because
    the `PlayerEngine` lives above `MainLayout`: a boundary that catches a render error leaves audio running, and the
    fallback keeps a `MinimalTransport`. Fallbacks offer Reload + "Copy diagnostics" (`utils/copyDiagnostics.ts`,
    through `faultReport`, so no module bytes or file names). A new lazy panel goes through `LazyPanels.tsx`, a new
    side panel through `SidePanelGrid`'s boundary — `tests/unit/boundaryWiring.test.ts` fails on a bare lazy import.
    `window.__injectRenderFault` (`utils/renderFaultInjection.ts`) is how `smoke:boundaries` provokes each one.
    *Failure messages* come from `utils/moduleLoadError.ts` (empty file, too large for the 1 GiB wasm heap, unsupported)
    and every library-API call has a timeout (`utils/storageApi.ts`) — an API that never answers must not hang the
    UI; the local catalog is the fallback. Budgets (`verify:bundle-budget`): `dist/` ≤ 8 MB, each icon ≤ 200 KB,
    initial JS ≤ 250 kB gzip; they change only with a written reason in the PR.

## Critical Data Flows

### Module Load → Playback
```
User drops .mod file
  → useAppModuleLoading → engine.loadFile() (FSM: stop → load → loading)
  → WASM allocates memory, parses module (→ parsed → ready, or paused when cued) → engine.play() (start → loading)
  → AudioContext created → AudioWorkletNode (or ScriptProcessorNode) connected
  → Worklet starts audio render loop
  → Worklet's `loaded` ack → setIsPlaying(true) → FSM started → playing
  → Main thread UI loop (createUpdateUI) reads row/channel state, writes the engine snapshot
  → Components that select sequencerMatrix re-render (usePlayerEngine)
  → PatternDisplay receives new matrix → packs data → writes to GPU buffers → draw call
```

### Shader Switch
```
User selects a new shader in UI
  → App.tsx updates shaderFile state
  → PatternDisplay receives new shaderFile prop
  → Resolves the shader's ShaderMeta from the registry → determines layout/buffer strategy/canvas size
  → Re-initializes WebGPU pipeline (loads new WGSL, re-creates bind groups)
  → Resumes render loop with new pipeline
```

### Shader-Embedded UI Interaction (v0.37+)
```
User clicks on canvas
  → PatternDisplay canvas click handler fires
  → Polar coordinate hit-test against hardcoded UI zone definitions
  → Maps to action (play/stop/seek/volume/pan)
  → Calls corresponding callback (onPlay, onStop, onSeek, onVolumeChange, etc.)
```

---

## Geometry & Layout Constants (`utils/geometryConstants.ts`)

All shared canvas layout values live here:
- `GRID_RECT` — bounding box of the pattern grid area
- `POLAR_RINGS` — ring definitions for circular shader layouts
- `LAYOUT_MODES` — enum of layout types (`simple`, `horizontal`, `circular`)
- `getLayoutModeFromShader(filename)` — maps shader filename → layout mode
- `calculateHorizontalCellSize()` / `calculateCapScale()` — geometry helpers

---

## Build Notes

- WASM `.wasm` files are included as Vite assets (`assetsInclude: ['**/*.wasm']`)
- Real-WASM libopenmpt: `npm run build:js-libopenmpt` → `public/worklets/libopenmpt-worklet.{js,wasm}` (emsdk **3.1.51**; committed, see pitfall 4)

---

## What NOT To Do

- **Do not** push to `main` / `master` directly — use a feature branch and open a PR. (A repository ruleset that refuses direct pushes to `main` is the goal but, as of 2026-09-26, does not exist yet — see `CONTRIBUTING.md`. Treat this rule as binding regardless.)
- **Do not** commit without running `npm run preflight` first (see Development Commands)
- **Do not** hand-edit `package-lock.json` — regenerate it with `npm install`
- **Do not** reintroduce `shaderFile.includes('v0.XX')` chains — extend `ShaderMeta` instead
- **Do not** replace `channelStatesRef` with React state
- **Do not** write `isPlayingRef` / `isPausedRef` or add another transport flag — send a transport FSM event (pitfall 17)
- **Do not** import React (or a React state library) into `audio/engine/`, `hooks/audioGraph/` or the `hooks/libOpenMPT/` factories
- **Do not** use DOM APIs inside the AudioWorklet processor
- **Do not** add broad glob patterns to `tailwind.config.js`
- **Do not** remove the Vite CORS headers (breaks SharedArrayBuffer)
- **Do not** add a second `new AudioContext` call site — `utils/audioContextFactory.ts` is the only one (see pitfall 12)
- **Do not** connect an engine node to `analyserRef` or put a bare `disconnect()` on a master node — engines go to `masterInputRef` (see pitfall 16)
- **Do not** assume WebGPU is available — always check for fallback paths
- **Do not** put module bytes or unquoted file names into errors / fault-report context — `utils/faultReport.ts` hashes names it can recognise, best effort (docs/FAULT_REPORTS.md)
- **Do not** commit agent scratch files (`.swarm-state.md`, `weekly_plan.md`) — use `docs/planning/ROADMAP.md` and GitHub issues
