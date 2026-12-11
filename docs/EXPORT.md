# Export & Performance Capture

Creators can export audio and record performance clips from the player UI (**Export Studio** panel in the right column).

## Features

| Feature | Implementation | Notes |
|---------|----------------|-------|
| **Offline WAV** | `audio/export/` (planner, worker pool, session) + `workers/openmpt-export.worker.ts` + `utils/offlineRender.ts` | Renders in a pool of workers; UI stays responsive |
| **Mix or stems** (#551) | `audio/export/exportPlanner.ts` | *Mix*: one file (or a bundle with several formats). *Stems by channel*: the module once per channel with every other channel muted, plus the mix, in a zip or a folder |
| **WAV 16 / 24-bit, 32-bit float** (#551) | `utils/wavEncoder.ts` | TPDF dither on 16 / 24-bit (deterministic seed; exact silence left undithered), `LIST/INFO` tags, optional `smpl` loop, RF64 past 4 GiB |
| **Sample rate** | 48 kHz (as heard, default), 44.1 kHz, 96 kHz | |
| **Through the FX rack** (#453) | worker (dry PCM: an FX job returns `job-pcm`) → `audio/fx/offline/renderFxOffline.ts` (main-thread OfflineAudioContext, same `buildFxGraph()` as live) → encode | The **mix** only, whenever an FX module is on; adds the rack's latency + tail; stems stay dry; see `docs/FX_RACK.md` |
| **Channel mute mask** | libopenmpt ext `interactive.set_channel_mute_status` | Toggle channels in the Export panel. The mix obeys the mutes; a muted channel gets no stem |
| **Performance capture** | `MediaRecorder` + `canvas.captureStream()` + parallel audio tap | Saves WebM/MP4 depending on browser |

## Export Studio (#551)

```
ExportPanel (lazy)  ── settings + probe (channel names, metadata) ──▶  App.handleExport
  └─ hooks/useExportStudio.ts (eager, thin) ── import() ──▶ audio/export/exportStudioRunner.ts (lazy chunk)
        planExport()            request → jobs (pure, deterministic: ids, paths, order)
        open the sink           inside the click: showSaveFilePicker / showDirectoryPicker, else a download
        runExportSession()      runWorkerPool(min(cores − 1, 6, jobs) workers)
           worker: render-job   openOfflineRender() 1 s blocks → every format's WavStreamEncoder → Blobs
           main:   onResult     (FX mix: renderFxOffline + encode) → sink.addFile()
        README.txt, sink.finish()
```

- **One render per job, every format from it.** A job is one offline render (`audio/export/runExportJob.ts`); the
  worker encodes each requested format from the same blocks, so 16-bit and 32-bit float of a stem cost one render.
- **Memory is bounded.** The render streams one ≈1 s block at a time into the encoders; encoded bytes are folded
  into Blobs every 8 MiB (`utils/blobAccumulator.ts`), so they leave the worker's heap, and so does the zip on the
  download path. A pool lane waits for the bundle writer before it renders its next job. `npm run smoke:export`
  measures page + worker memory during a 1 GB export: ~120 MB (1.3 GB without the Blob folding).
- **Cancel** terminates every worker (a render is one synchronous wasm loop; terminating is the only way to stop it,
  and it frees the heap at once) and aborts the partial file. The first failing job cancels the rest the same way.
- **Packaging.** One file → the save picker's stream, or a download. Several → a zip streamed with **fflate**
  (stored entries — PCM barely deflates; lazy `fflate-*` chunk), or *Files in a folder* where `showDirectoryPicker`
  exists. fflate writes no ZIP64: a bundle that would pass 4 GiB is refused up front (the panel suggests the folder).
- **Bundle contents:** `mix.wav`, `stems/NN-<channel name>.wav` (`-16bit` / `-24bit` / `-32f` suffixes when several
  formats share `.wav`), `README.txt` with the module metadata and every render setting (libopenmpt version and its
  `?v=` asset key, rate, interpolation, formats, dither, mutes, FX, per-file peaks, skipped silent stems). The README
  holds no dates, so a re-export is bit-identical file for file.
- **Null test.** Dry channel stems sum to the dry mix within float rounding (≈3e-6 on the default module):
  `tests/wasm/exportStemsNull.test.ts` (direct, and end-to-end through the session into a zip) and the smoke.
- **Not yet (later phases of #551):** FLAC, Opus / AAC (WebCodecs + mediabunny), loop-region export with `smpl`
  loop points (the encoder already writes `smpl`), tempo map + CUE, instrument stems and custom groups, FX printed
  on stems.

## Duration parity (acceptance)

Exported WAV length is compared to `openmpt_module_get_duration_seconds()` metadata. Export is considered successful when:

```
|renderedSeconds − metadataSeconds| ≤ 1/30 s   (one 30 fps frame)
```

With the FX rack on, the check still applies to the dry render; the FX tail
(room IR, compressor look-ahead, resampler delay) is appended on top and
reported in the export message.

The offline renderer defaults to **48 kHz** stereo, the rate playback renders at (`PLAYER_SAMPLE_RATE`, `utils/sampleRates.ts`). **44.1 kHz (CD)** and **96 kHz** are explicit options in the Export panel. A render with an explicit end (a range) is exactly `ceil((end − start) × rate)` frames long; the whole song keeps the module's own end. It uses Sinc+LP interpolation (`OPENMPT_MODULE_RENDER_INTERPOLATIONFILTER_LENGTH` = 3, value 8) and `set_repeat_count(0)` for a single pass (no loop). It pulls libopenmpt in 128-frame render quanta, as the AudioWorklet does, because libopenmpt's float mixer rounds per call size. At the default rate the export is therefore **bit-identical** to the live JS-worklet output, dry and through the FX rack (`tests/webaudio/exportLiveParity.test.ts`). One opt-in exception: `?interp=4` lowers *live* interpolation to cubic, and export stays at Sinc+LP.

## Browser support matrix — canvas + audio recording

| Browser | Offline WAV | `canvas.captureStream` (WebGL2) | `canvas.captureStream` (WebGPU) | MediaRecorder VP9+Opus | Notes |
|---------|-------------|----------------------------------|----------------------------------|------------------------|-------|
| Chrome 120+ | ✅ | ✅ | ⚠️ Varies | ✅ `video/webm;codecs=vp9,opus` | Prefer the opt-in WebGL2 session (`?webgl2=1`) for reliable capture |
| Edge 120+ | ✅ | ✅ | ⚠️ Varies | ✅ | Same Chromium stack as Chrome |
| Firefox 115+ | ✅ | ✅ | ❌ / limited | ✅ VP8+Opus typical | WebGPU capture often unavailable |
| Safari 17+ | ✅ | ✅ | ❌ | ⚠️ Often `video/mp4` only | May need user gesture; test mime fallback |
| Mobile Chrome | ✅ | ⚠️ | ❌ | ⚠️ | High CPU; short clips recommended |
| Mobile Safari | ✅ | ⚠️ | ❌ | ⚠️ HEVC/MP4 | Audio tap requires active playback graph |

### COOP/COEP and AudioContext

| Engine | Audio for recording | Guidance |
|--------|---------------------|----------|
| JS AudioWorklet | Tap `stereoPanner` → `MediaStreamDestination` in main `AudioContext` | **Required for capture** |
| ScriptProcessor fallback | Same main-context tap | Supported |

There is now exactly **one** `AudioContext` per page session, built by
`utils/audioContextFactory.ts` (`latencyHint` from the stage-mode / `?latency=`
profile, `sampleRate` locked to 48 000). The JS worklet and the ScriptProcessor
fallback both attach to it, so MediaRecorder always taps the same graph that is
being heard and **no engine blocks Record clip**. (The native C++ engine and its
`?engine=native` / `?nativeCtx=legacy` paths were retired; see
`docs/ADR-native-engine.md`.)

Offline WAV export never depended on any of this — it uses a worker, not
MediaRecorder.

Cross-origin isolation (`crossOriginIsolated`) is required for SharedArrayBuffer but does not block `MediaRecorder`.

## API surface

```ts
// hooks/useExportStudio.ts
runExport({ request: ExportRequest, fileData, packaging?, skipSilentStems?, fx? })
cancel() / probe(fileData) → ExportModuleInfo

// audio/export/exportPlanner.ts (pure)
planExport(request, { hardwareConcurrency }) → ExportPlan { jobs, bundle, name, estimatedBytes, … }

// hooks/usePerformanceCapture.ts
start({ getRenderer, audioContext, audioTapNode, preferWebGL2 })
stop() / cancel()
```

## Files

- `utils/audioContextFactory.ts` — the one `AudioContext` the engines share
- `utils/wavEncoder.ts` — float → WAV 16 / 24-bit (TPDF dither), 32-bit float; `smpl`, `LIST/INFO`, RF64; streaming
- `utils/blobAccumulator.ts` — encoded bytes as Blobs (off the JS heap)
- `utils/offlineRender.ts` — libopenmpt offline render loop; `openOfflineRender()` streams it in blocks
- `audio/export/` — Export Studio: `types`, `exportPlanner`, `workerPool`, `exportJobClient`, `runExportJob` (worker
  side), `exportSession`, `bundleSink` (zip / folder / single file), `bundleReadme`, `exportStudioRunner`
- `utils/exportModuleProbe.ts` — channel names + metadata for the planner (in the worker)
- `utils/libopenmptExt.ts` — interactive channel mute via ext interface
- `utils/performanceCapture.ts` — capture helpers + mime probing
- `components/ExportPanel.tsx` — UI

## Manual test checklist

1. Load `4-mat_madness.mod`, open the Export panel, click **Export mix** — the file plays in an external player.
2. Mute channel 1, export again — kick/snare balance should change vs full mix.
3. **Stems by channel**, WAV 24-bit — the zip holds `mix.wav`, `stems/01…04-*.wav` and `README.txt`; the stems line up
   in a DAW and sum to the mix. Cancel mid-render leaves no file.
4. `npm run smoke:export` (against `npm run preview`) automates 3 and checks the null, the save-picker stream and memory.
5. Play module, click **Record clip**, wait ~5 s, **Stop** — WebM contains audio + visuals (WebGL2 renderer).
6. Offline WAV works whatever engine is playing (worker path).
