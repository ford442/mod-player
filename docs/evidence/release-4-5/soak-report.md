# Soak — 2026-12-05T01:26:35.191Z

Browser: Chromium 158.0.8127.88 · GPU: none (headless Chromium, software rendering) · adapter {"vendor":"google","architecture":"swiftshader","device":"","description":""} · renderer **html** · URL https://test.1ink.us/xm-player/?renderer=html&debug=log
Run: 3 min playback, 10 loads, 10 shader switches, 1920×1080.

| Check | Measured | Result |
|---|---|---|
| median fps ≥ 55 (1080p, default shader) | 60 | **not measured** — not measured: the renderer is html, not WebGPU |
| foreground audio underruns = 0 | 0 | pass |
| post-GC JS heap growth ≤ 20 MB over 10 loads | -0.6 | pass |
| uncaught errors = 0 | 0 | pass |

Underruns by phase: startup (first 10 s, not judged) 1, playback 0, loads 0, shader switches 0.

Long tasks: 1 (p95 76 ms, max 76 ms). JS heap 11.5 → 17.9 MB over playback; wasm heap 32 → 32 MB. Loads: median 56 ms, p95 11751 ms. GPU errors: 0.
