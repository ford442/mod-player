# React libopenmpt Viewer

A small React + TypeScript web app for loading and previewing tracker module files (MOD/IT/S3M/XM, etc.) using libopenmpt compiled to WebAssembly. The app also includes a visual pattern viewer (HTML and optional WebGPU/WGSL shaders) and a simple media overlay for images / GIFs / video.

Key features

Recent changes
- v0.35: added "Donut & Night Mode" shader `shaders/patternv0.35_bloom.wgsl` (channel invert toggle, white center island, studio dim + UV ring); also includes previous bloom helpers in `utils/bloomPostProcessor.ts`.

- Play tracker modules in the browser using libopenmpt (WASM).
- Pattern view with three renderer backends: **WebGPU** (WGSL shaders), **WebGL2** (simplified GLSL renderer — explicit opt-in only, never automatic), and **HTML** (DOM grid).
- Simple media panel & overlay for images, GIFs, and videos synchronized with playback.
- Built with Vite, React, and TypeScript. Tailwind CSS is used for styling.

Quick start

Prerequisites

- Node.js (16+ recommended) and npm or a compatible package manager.
- A modern browser. WebGPU is the default renderer (Chrome 113+, Edge 113+, Arc). The opt-in WebGL2 session (`?webgl2=1`) and the HTML grid work in any modern browser; there is no automatic fallback.

Install dependencies

```bash
npm ci
```

Prefer `npm ci` for a clean install that matches the committed `package-lock.json`. Use `npm install` only when adding/updating dependencies (and commit the updated lockfile).

### Regenerating `package-lock.json`

```bash
# After editing package.json dependencies:
npm install
git add package.json package-lock.json

# Full regenerate (rare — e.g. lockfile corruption):
rm -rf node_modules package-lock.json
npm install
git add package-lock.json
```

Run the development server

```bash
npm run dev
```

Open your browser to the address printed by Vite (typically http://localhost:5173) and load a tracker module using the UI.

Build for production

```bash
npm run build
npm run preview
```

Assets load from site root (`/`). For the live subpath deploy at `test.1ink.us/xm-player/`, use `npm run build:xm-player` (sets `VITE_APP_BASE_PATH=/xm-player/`).

Lint (ESLint, hard CI gate; max 7 warnings budget)

```bash
npm run lint
```

### Audio engine (libopenmpt WASM)

Audio plays through the JS AudioWorklet (`public/worklets/openmpt-worklet.js`, generated from `audio-worklet/js/openmpt-processor.ts` by `npm run build:js-worklet`) on top of a self-hosted real-WASM libopenmpt (`public/worklets/libopenmpt-worklet.{js,wasm}`). Both are committed; the native C++ engine was retired (`docs/ADR-native-engine.md`).

Rebuilding libopenmpt is only needed when changing it:

```bash
# Prerequisites: emsdk 3.1.51 (matches CI)
git clone https://github.com/emscripten-core/emsdk.git && cd emsdk
./emsdk install 3.1.51 && ./emsdk activate 3.1.51
source ./emsdk_env.sh

cd /path/to/mod-player
npm run build:js-libopenmpt     # → public/worklets/libopenmpt-worklet.{js,wasm}
npm run build:js-libopenmpt -- --playback   # → libopenmpt-playback.{js,wasm} (the worklet's shared-memory heap, #513)
npm run verify:js-libopenmpt    # static + boot/render checks of both pairs (no emsdk needed)
```

Another active emsdk is an error (`XASM_ALLOW_EMSDK_DRIFT=1` overrides it for experiments); why the pin is still 3.1.51 is in `docs/WORKLET_AUDIO_BUG.md` § "One toolchain".

See also: `public/worklets/README.md`, `AGENTS.md`.

### Visual smoke (browser verification)

```bash
npm run build && npm run preview -- --port 4173 &
npm run smoke:visual          # full matrix (html/webgpu + lite modes; WebGL2 is opt-in only, not in the matrix)
npm run smoke:visual:ci       # CI subset: html, v0.30b/46/50/57
```

See `docs/VISUAL_SMOKE.md` for the manual WebGPU + mobile checklist.

Usage

- Click "Load" or drag-and-drop a tracker module file (.mod, .it, .s3m, .xm, etc.) to load it.
- Use the playback controls to play/stop and toggle looping.
- Switch pattern renderers via URL param, debug panel, or devtools:
  - `?renderer=webgpu` (default when available)
  - `?webgl2=1` — opt-in WebGL2 (GLSL) visualizer for this page load, with a persistent "WebGL2 fallback — WebGPU not in use" badge (`?renderer=webgl2` is an alias). It is also offered as a **Use WebGL2 visualizer** button when WebGPU hard-fails; it never starts automatically and is never persisted
  - `?renderer=html` — lightweight DOM grid (`PatternSequencer`)
  - `window.DEBUG_RENDERER = 'html'` or `localStorage.setItem('xasm1_pattern_renderer', 'html')` (a stored/`DEBUG_RENDERER` `'webgl2'` is ignored)
- Pick how many pattern rows the visualizer shows with the **Steps** control (16 / 32 / 64 / 128 / 256, default 64), or `?steps=128` in the URL; longer patterns page with the playhead. See `docs/DISPLAY_STEPS.md`.
- Add media files via the media panel to display them in the overlay while a module plays.

Project structure (important files)

- `index.html` — application entry. Loads libopenmpt WASM/JS and sets up a readiness promise used by the React app.
- `index.tsx`, `App.tsx` — React entry and main application UI.
- `hooks/useLibOpenMPT.ts` — primary integration with the libopenmpt runtime and playback state.
- `components/` — UI components (Controls, Header, PatternDisplay, PatternSequencer, MediaPanel, etc.).
- `src/renderers/` — Pattern renderer abstraction (`webgl2/`, `html/`, selection + global API).
- `shaders/` — WGSL shader files used by the WebGPU pattern renderer.
- `public/` — static assets.
- `package.json` — scripts and dependency list. Uses Vite for dev and build.

Notes and configuration

- libopenmpt: Self-hosted real WebAssembly build of libopenmpt **0.8.9** (tarball sha256-pinned in `scripts/lib/libopenmpt-source.sh`) — `public/worklets/libopenmpt-worklet.{js,wasm}`, shared by the main thread (`index.html`, BASE_URL-aware, SRI-pinned), the parser worker and the AudioWorklet on a page that is not cross-origin isolated; an isolated page's worklet uses the shared-memory `libopenmpt-playback.{js,wasm}` (#513). Rebuild with `npm run build:js-libopenmpt` (emsdk 3.1.51). See `public/worklets/README.md`.
- Tailwind: Styles are compiled by PostCSS/Tailwind (`tailwind.config.js`, `postcss.config.js`) in dev and production alike; there is no Tailwind CDN script. The `content` globs are deliberately explicit — see `CLAUDE.md` pitfall 5.
- **Pattern renderers:** GPU viz requires **WebGPU** (hard-fail on probe/device failure — no auto WebGL2/HTML **shader** session). Explicit `?renderer=html` selects the DOM pattern grid; `?webgl2=1` / the failure-card button opt in to the WebGL2 GLSL session. Probe breadcrumb: `window.__WEBGPU_PROBE__`.
- **WebGPU → WebGL2 (opt-in viz):** Shared packing lives in `utils/gpuPacking.ts`; WebGL2 GLSL mirrors `hooks/webGLShaders.ts`. Chassis/night mode/bloom approximations are in `src/renderers/webgl2/shaders/`.

Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/REPO_LAYOUT.md](docs/REPO_LAYOUT.md) for first-party vs experimental paths.

Contributions and fixes are welcome. Open an issue or pull request; keep changes small and focused. If you add dependencies, update `package.json` and include a brief rationale in the PR.

Credits

- libopenmpt (WASM build) — playback engine for tracker modules.
- Project originally linked to: https://github.com/ford442/react-dom (see app footer for repository link).

License

This repository does not include an explicit license file. Add a LICENSE file if you want to permit reuse.
