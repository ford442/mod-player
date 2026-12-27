# Render settings: one value for every backend (#586, #527)

`deriveRenderSettings()` (`src/renderers/renderSettings.ts`) turns the user's choices and the
resolved backend into one `RenderSettings` value. `store/renderSettingsStore.ts` owns the live copy;
WebGPU, the hybrid WebGL overlay and the opt-in WebGL2 session all draw from it.

```
shaderPrefsStore ─┐
playerUiStore ────┼─ deriveRenderSettings ─ renderSettingsStore ─ useRenderSettings() ─ PatternDisplay ─ renderers
rendererSelection ┘   (pure)                 (one value)
```

- **Change a setting** through the store that holds the choice. `RenderSettings` has no setters.
- **Add a setting**: input field → derived field (`frame` if the renderers need it every frame) →
  `tests/unit/renderSettings.test.ts`.
- **Per-song memory** is the existing SongSession record (`docs/SONG_SESSION.md`).
- This is the *visual* value. The audio render parameters of #526 are unrelated.

## WebGL2 context attributes

| | `pattern` (`?webgl2=1`) | `overlay` (over WebGPU) |
|---|---|---|
| `alpha` / `premultipliedAlpha` | `false` / `false` | `true` / `true`, like the WebGPU canvas |
| `antialias` | `false` | `false` |
| `powerPreference` | the WebGPU adapter's: `high-performance`, `low-power` in lite mode | same |
| `preserveDrawingBuffer` | `false`; `true` under automation / `?debug=readback` | `false` |
| `desynchronized` | `false` | `false` |

`desynchronized` is off because it lets a canvas present outside the page's compositor frame: the
overlay could land on a different frame than the canvas below it, and the playhead is timed for that frame.

**Changing an attribute needs a new `<canvas>`.** Attributes are fixed when the context is created, a
second `getContext()` ignores them, and a lost context is restored with the ones it had. So the
context-loss path cannot apply a change. `useWebGLCanvasGeneration` bumps the pattern canvas's `key`
when a WebGL2 session's attributes change (in practice: lite mode toggled on a lite shader), and the
old context is released through `WEBGL_lose_context`. A backend swap never bumps it (#462). The
overlay never needs it: it does not run in lite mode.

## Not in the value: the WebGPU canvas configuration

`alphaMode` is a constant, and `format` / tone mapping depend on the adapter and on the display's
dynamic range at runtime (`resolveCanvasOutput`, `WebGPURenderer.applyCanvasOutput`). They are
results, not choices. Their inputs (`shaderFile`, `liteMode`) do come from `RenderSettings`.
