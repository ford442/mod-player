# Soak — 2026-12-05T02:08:15.530Z

Browser: Chromium 158.0.8127.88 · GPU: none (headless Chromium, software rendering) · adapter {"vendor":"google","architecture":"swiftshader","device":"","description":""} · renderer **html** · URL https://test.1ink.us/xm-player/?renderer=html&debug=log
Run: 3 min playback, 10 loads, 10 shader switches, 1920×1080.

| Check | Measured | Result |
|---|---|---|
| median fps ≥ 55 (1080p, default shader) | 60 | **not measured** — not measured: the renderer is html, not WebGPU |
| foreground audio underruns = 0 | 0 | pass |
| post-GC JS heap growth ≤ 20 MB over 10 loads | 0.1 | pass |
| uncaught errors = 0 | 0 | pass |

Underruns by phase: startup (first 10 s, not judged) 2, playback 0, loads 0, shader switches 0.

Long tasks: 3 (p95 78 ms, max 78 ms). JS heap 12.1 → 20 MB over playback; wasm heap 32 → 32 MB. Loads: median 61 ms, p95 753 ms. GPU errors: 0.
