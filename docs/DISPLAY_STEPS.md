# Display steps

How many pattern rows the visualizer lays out at once. The user picks **16 / 32 / 64 / 128 / 256**
(default **64**) with the **Steps** control in the toolbar (`components/DisplayStepsControl.tsx`), or with the
`[N STEPS]` dropdown drawn over the horizontal step shaders (v0.21 / v0.39 / v0.40).

## What a setting means

For a shader that pages (`ShaderMeta.displayStepsPaging`, `utils/shaderRegistry.ts`) every backend draws the
same row window (`resolveDisplayWindow`, `utils/displaySteps.ts`):

- `slots = min(steps, numRows)` row slots: the ring of a circular shader, the columns of a horizontal one.
- A pattern that fits (`numRows <= steps`) is shown whole. That covers every 64-row pattern at 64, 128 and 256,
  so 128 and 256 only make a difference for patterns longer than 64 rows.
- A longer pattern is shown one page at a time: rows `[start, start + slots)`, where `start` is the multiple of
  `slots` the playhead is in. The playhead the shader gets is page-relative.
- A short last page (for example rows 192–199 of a 200-row pattern at 64) keeps the slot count. Its tail slots
  are empty instead of wrapping back to row 0, so the geometry does not jump between pages.

No note data is clipped: every row of the pattern is on some page, and the page follows the playhead.

| Pattern | 16 | 32 | 64 (default) | 128 | 256 |
|---|---|---|---|---|---|
| 16 rows | whole | whole | whole | whole | whole |
| 64 rows (MOD, most XM/S3M/IT) | 4 pages | 2 pages | whole | whole | whole |
| 200 rows (IT max) | 13 pages | 7 pages | 4 pages | 2 pages | whole |

## Shaders that keep their own row view

`displayStepsPaging: false`. The toolbar control is shown disabled with an explanatory tooltip:

- **v0.43 / v0.44**: scroll a fixed 32-row tracker view around the playhead.
- **v0.23**: a video shader drawn as one full-screen quad, with no row grid.

The **HTML renderer** (`?renderer=html`, `components/PatternSequencer.tsx`) is a DOM tracker list. It
scrolls a 16-row window around the playhead and ignores the setting.

## Persistence and links

- `localStorage.xasm1_display_steps` (`store/shaderPrefsStore.ts`). Anything that is not one of the five
  options reads as 64. The old `xasm1_stepsLength` key is **not** migrated: the app used to write 32 into it
  whenever a shader without the old 32/64 toggle was on screen (the default v0.30b included), so its value
  does not tell us what the user chose.
- `?steps=16|32|64|128|256` on the page URL and in share links / share codes (`utils/shareState.ts`). An
  invalid value is ignored with a warning toast. A valid one is applied and stored like a click.

## How each backend draws the window

- **WebGPU** (`src/renderers/webgpu/`): the packed pattern buffer (`utils/gpuPacking.ts`, 8 bytes per cell)
  is unchanged and still holds the whole pattern. When a window is smaller than the pattern,
  `WebGPURenderer.syncDisplayWindow` copies the page into a page-sized storage buffer
  (`copyBufferToBuffer`, plus `clearBuffer` for an empty tail) and binds that instead. It does this only when
  the page, the pattern or the channel count changes, not every frame. At 256 steps × 64 channels the page
  buffer is 128 KiB. `frameDraw.ts` sends `numRows = slots`, the page-relative playhead and
  `slots × channels` instances. The v0.21 / v0.39 / v0.40 `stepsLength` uniform carries `slots`.
- **WebGL hybrid overlay and the opt-in WebGL2 renderer** (`hooks/webGLShaders.ts`): the RG32UI cell texture
  holds the whole pattern. The vertex shader reads row `u_rowOffset + stepIndex`, gets `u_rows = slots`
  and a page-relative `u_playhead`.
- The bezel's row readout keeps the absolute pattern row.

## Why this exists

Before this change, `app/useAppEffects.ts` forced the stored steps to 32 whenever the selected shader had no
steps toggle. Separately, the circular v0.50+ shaders drew `min(stepsLength, numRows)` rows **without
paging**. The combined result: on those shaders only rows 0–31 of a 64-row pattern were drawn, and the
playhead stopped at row 31 for the second half of every pattern. The default v0.30b always drew every row,
because its uniform has no `stepsLength`. It is unchanged at 64 steps: a capture of v0.30b at 64 is
pixel-identical to `main`.
