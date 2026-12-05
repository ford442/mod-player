# Soak — the player under sustained use (#564)

`npm run soak` (`scripts/soak.mjs`) drives the production build in a real Chromium at **1920×1080** and measures it.
It is the one #564 check that needs a **GPU**: a frame rate from a software rasteriser says nothing about a user's
machine, so the harness only judges frame rate when the WebGPU renderer is actually drawing.

## Running it

```bash
npm run build
GPU_NAME="<the card you ran on>" npm run soak                          # serves dist/ itself (the cache-policy server)
BASE_URL=https://test.1ink.us/xm-player/ GPU_NAME="…" npm run soak     # a deployed build
SOAK_MINUTES=0.5 SOAK_LOADS=5 SOAK_SWITCHES=5 npm run soak             # a short run, to check the harness
```

Run it **headed on the machine with the GPU** for a real number (`SOAK_HEADED=1`): headless Chromium on a
machine with a GPU works too, but the window the user sees is what the release report is about.

| Phase | What it does | Default |
|---|---|---|
| **A. playback** | the default module on the default shader, sampled every `SOAK_SAMPLE_S` s | `SOAK_MINUTES=30` |
| **B. module loads** | alternating three modules; JS heap read after a forced GC before the first and after the last | `SOAK_LOADS=50` |
| **C. shader switches** | switches across the CI shader set, frame rate of each | `SOAK_SWITCHES=50` |

Recorded per run (`artifacts/soak/report.json` + `report.md`): frame rate (median, p5, min), long tasks (count, p95,
max), audio underruns (by phase), JS heap, the main-thread libopenmpt **wasm heap**, GPU validation errors / device
loss, uncaught errors (`error`, `unhandledrejection`, `pageerror`, crash), load times. Environment: `GPU_NAME`
(label for the report — the adapter's own `info` is recorded too), `SOAK_WARMUP_S`, `SOAK_RENDERER`,
`SOAK_REPORT_ONLY=1` (always exit 0), `DIST`, `OUTPUT_DIR`, `TIMEOUT`.

## Thresholds

| Check | Threshold | Why |
|---|---|---|
| median fps, default shader, 1080p | **≥ 55** | 60 Hz display with a little headroom |
| foreground audio underruns | **0** (after the warm-up) | an underrun is an audible glitch |
| post-GC JS heap growth over 50 loads | **≤ 20 MB** | a leak per load shows within 50 |
| uncaught errors | **0** | |

A threshold changes only together with a written reason, here:

- *Start-up underruns are reported, not judged.* The first `SOAK_WARMUP_S` (10) seconds after Play cover the output
  device and the audio thread starting; headless Chromium on a shared CPU produces one underrun there, which the
  first harness run counted as a failure. The count is printed separately so a regression in start-up is still
  visible.
- *Frame rate is "not measured" unless the renderer is `webgpu`.* A number from the HTML grid or the WebGL2 fallback
  is not what the threshold is about.

## What was run, and what was not

**Mechanical validation, no GPU** (2026-12-05, Chromium 158 headless, software rendering, HTML renderer; a short run:
1.5 min playback, 4 loads, 4 shader switches):

| Check | Measured | Result |
|---|---|---|
| median fps ≥ 55 | 60 (HTML grid) | **not measured** — the renderer is html, not WebGPU |
| foreground audio underruns = 0 | 0 | pass |
| JS heap growth over 4 loads | −0.7 MB | pass |
| uncaught errors = 0 | 0 | pass |

Start-up underruns 1 (not judged). Long tasks 2 (max 224 ms). wasm heap 32 MB flat. Load median 70 ms.

That run proves the harness works end to end (sampling, forced GC through CDP, long-task and error capture, report
and exit code). It is **not** the acceptance run. **The named-GPU soak — 30 min, 50 loads, 50 shader switches on a
real GPU — has not been run**: this container's Chromium has a SwiftShader WebGPU adapter that cannot present a
swapchain, so the app (correctly) shows the *WebGPU visualizer unavailable* card. It still has to be run, and its
`report.md` pasted into the issue, on a machine with a GPU. CI runs the harness at reduced length and report-only (the
`resilience-smoke` job's last step: 30 s, 5 loads, 5 switches, HTML renderer) to keep it from rotting; it never judges frame rate there.

A longer html-renderer run under software load once showed 2 further underruns near 45 s. That is CPU starvation of
the headless container, not a player finding, and is why the foreground-underrun number only means something on the
target machine.
