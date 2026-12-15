# Export & Performance Capture

Creators can export audio and record performance clips from the player UI (**Export Studio** panel in the right column).

## Features

| Feature | Implementation | Notes |
|---------|----------------|-------|
| **Offline WAV** | `audio/export/` (planner, worker pool, session) + `workers/openmpt-export.worker.ts` + `utils/offlineRender.ts` | Renders in a pool of workers; UI stays responsive |
| **Mix or stems** (#551) | `audio/export/exportPlanner.ts` | *Mix*: one file (or a bundle with several formats). *Stems by channel*: the module once per channel with every other channel muted, plus the mix, in a zip or a folder |
| **WAV 16 / 24-bit, 32-bit float** (#551) | `utils/wavEncoder.ts` | TPDF dither on 16 / 24-bit (deterministic seed; exact silence left undithered), `LIST/INFO` tags, optional `smpl` loop, RF64 past 4 GiB |
| **FLAC 16 / 24-bit** (#551, phase 2) | `audio/export/flacEncoder.ts` | Lossless, streaming, pure TypeScript (no dependency); Vorbis comments carry what `LIST/INFO` carries in a WAV; STREAMINFO holds the MD5 of the samples |
| **Loop regions** (#551, phase 2) | `audio/export/regions.ts`, `probeRegions.ts`, `utils/offlineRender.ts` | *Song loop* (loop-back point → end), the Song Map's *A–B loop*, or an *order / row range*; WAV `smpl` and FLAC loop metadata mark the file as a loop |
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
           worker: render-job   openOfflineRender() 1 s blocks → every format's encoder (WAV / FLAC) → Blobs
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
  formats share an extension; `.flac` files sit next to the `.wav` ones), `README.txt` with the module metadata and every render setting (libopenmpt version and its
  `?v=` asset key, rate, interpolation, formats, dither, mutes, FX, per-file peaks, skipped silent stems). The README
  holds no dates, so a re-export is bit-identical file for file.
- **Null test.** Dry channel stems sum to the dry mix within float rounding (≈3e-6 on the default module):
  `tests/wasm/exportStemsNull.test.ts` (direct, and end-to-end through the session into a zip) and the smoke.
## FLAC (phase 2)

`audio/export/flacEncoder.ts` — `FlacStreamEncoder` has the same `push(left, right)` / `finish()` shape as
`WavStreamEncoder` (`audio/export/formatEncoders.ts` builds either from an `ExportFormatSpec`), so a job still
renders once and encodes every format from the same blocks.

- **Why pure TypeScript, not libFLAC / a wasm encoder.** A libFLAC build is 200–400 kB of wasm that every pool worker
  would fetch and instantiate under COEP (one more asset for the cache policy, SRI and `?v=` tables); the pure-JS
  npm encoders hold the whole PCM in memory, which this pipeline exists to avoid. The part of FLAC that matters for
  tracker music is small: fixed polynomial predictors (orders 0–4), partitioned Rice coding (order 0–8, RICE and
  RICE2), the four stereo modes (L/R, L/S, S/R, M/S), CONSTANT subframes (digital silence costs a few bytes per
  4096 frames) and a VERBATIM fallback (noise never makes a block larger than its PCM). It is ~125–135× realtime on
  one core and lands at ~52 % (16-bit) / ~68 % (24-bit) of the PCM on `4-mat_madness.mod`. **Not done: LPC** — the
  known 3–6 % left on the table, deliberately, for a smaller and auditable encoder. Adding it is local to
  `planSubframe` / `writeSubframe`.
- **Bit-exact with the WAV path.** FLAC 16 / 24 quantizes with the WAV encoder's quantizer and the same seeded TPDF
  dither (`DitherRng`), draw for draw: a FLAC decodes to the very samples the WAV of that depth holds
  (`tests/wasm/exportPhase2.test.ts` renders both from one job and compares). FLAC has no 32-bit-float form.
- **Memory.** Encoded frames are folded into Blobs through `BlobAccumulator` exactly like the WAV bytes; STREAMINFO
  (frame-size range, total samples, MD5) and the metadata blocks are built at `finish()` and put in front.
- **Metadata.** VORBIS_COMMENT: `TITLE`, `ARTIST`, `ENCODER` (the software string), `COMMENT` (`Mix` / `Stem: …`) —
  the same four fields as `LIST/INFO` (INAM / IART / ISFT / ICMT); vendor string `XASM-1 Player`.
- **Verification.** `tests/helpers/flacDecode.ts` is a test-only decoder written from RFC 9639, independent of the
  encoder (checks both CRCs, every subframe type including LPC, so it can read libFLAC / ffmpeg files). The encoder
  tests decode with it at frame counts around the block size, 16 / 24-bit, dithered or not, noise / silence /
  clipping / tonal, 1-, 2- and 3-byte frame numbers; compare against the WAV PCM and against `node:crypto` MD5; and,
  where `ffmpeg` is on `PATH`, decode with ffmpeg too. `smoke:export` repeats the ffmpeg decode on the built app.

## Loop regions (phase 2)

The Export panel's **Range** picks what is rendered:

| Choice | From → to | Source |
|--------|-----------|--------|
| Whole song | start → the module's end | |
| **Song loop** | where the song loops back to → its end | the loop-back target of `xasm_song_timeline` (a restart position, a jump back, or order 0 row 0 when the song just runs off its end — then it is the whole song) |
| **Loop A–B** | row 0 of the Song Map loop's first order → row 0 of the next playing order after its last (the song's end when there is none) | the engine's `loopRegion` (`utils/songStructureLoop.ts`) |
| **Order / row** | any `order row` → any `order row` (exclusive) or the song's end | typed in the panel |

- **Exact on libopenmpt's clock.** The job carries the positions (`ExportJob.region`); the worker resolves them with
  `openmpt_module_set_position_order_row` + `get_position_seconds` (`openOfflineRender({ startPosition,
  endPosition })`), so the render starts on the row boundary and **ends exactly on its last frame**:
  `framesForSpan(end − start, rate)` = `ceil((end − start) × rate)` (a span that is a whole number of frames up to
  float noise is not rounded up a frame). The planner's seconds are only the estimate shown before the render
  (`approximateRegionSeconds`: each order's first-visit start from the probe, linear inside an order); the README
  prints what libopenmpt resolved. Exactness is tested at 44.1 / 48 / 96 kHz.
- A **seconds** range (`ExportRange.kind: 'seconds'`, API only) is measured from the row libopenmpt actually
  seeked to, so an explicit end is also exact (it used to fall short by the seek's snap).
- **Loop points.** With *Mark the region as a loop* the whole file is the loop: WAV gets a `smpl` chunk (loop
  `0 … frames − 1`); FLAC gets an APPLICATION block with id `riff` holding the same `smpl` chunk (what `flac
  --keep-foreign-metadata` writes) **and** the `LOOPSTART=0` / `LOOPLENGTH=<frames>` Vorbis comments that game
  engines and loop-aware players read. The loop end is the frames actually rendered (also after the FX tail).
- **What a loop is not.** Notes still ringing at the region's start are not carried in (libopenmpt restores the
  playback state — speed, tempo, volumes — but not the voices), and a tail at the end does not wrap over the start,
  so a region with long release tails may click at its seam. The README says so.
- **Probe.** The worker's `probe` also returns the order list (pattern, rows, first-visit seconds, `null` when
  playback never reaches an order) and the song-loop point, from one linear timeline walk (`probeRegions.ts`); a
  module the walk cannot read still exports (whole song / seconds).
- **Stems and FX** follow the region: every stem and the mix render the same span; the FX tail is appended to the
  mix as before.

## Estimates

The panel shows files · size · time before the render. WAV sizes are exact; **FLAC is an estimate** (0.62 / 0.75 of
the PCM, measured 0.52 / 0.68 on a real module; sparse modules are far smaller) — `ExportPlan.maxBytes`
(PCM + framing) is what the 4 GiB zip guard uses. Time is `span / 50` per worker for the render (an assumed
speed until the first job reports a real one) plus `span / 90` per FLAC output. A region shows its positions, the
estimated seconds and the exact length (`framesPerJob / rate`).

- **Not yet (later phases of #551):** Opus / AAC (WebCodecs + mediabunny), FLAC LPC, tempo map + CUE, instrument stems
  and custom groups, FX printed on stems, loops that wrap their own tail (a pre-roll render).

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
- `utils/wavEncoder.ts` — float → WAV 16 / 24-bit (TPDF dither), 32-bit float; `smpl`, `LIST/INFO`, RF64; streaming;
  the quantizer / dither the FLAC encoder shares; `framesForSpan`
- `utils/blobAccumulator.ts` — encoded bytes as Blobs (off the JS heap)
- `utils/offlineRender.ts` — libopenmpt offline render loop; `openOfflineRender()` streams it in blocks
- `audio/export/` — Export Studio: `types`, `exportPlanner`, `workerPool`, `exportJobClient`, `runExportJob` (worker
  side), `exportSession`, `bundleSink` (zip / folder / single file), `bundleReadme`, `exportStudioRunner`;
  phase 2: `flacEncoder` + `md5`, `formatEncoders` (one encoder per format), `regions` (pure region maths),
  `probeRegions` (order list + loop point, worker side)
- `utils/exportModuleProbe.ts` — channel names + metadata for the planner (in the worker)
- `utils/libopenmptExt.ts` — interactive channel mute via ext interface
- `utils/performanceCapture.ts` — capture helpers + mime probing
- `components/ExportPanel.tsx` — UI

## Manual test checklist

1. Load `4-mat_madness.mod`, open the Export panel, click **Export mix** — the file plays in an external player.
2. Mute channel 1, export again — kick/snare balance should change vs full mix.
3. **Stems by channel**, WAV 24-bit — the zip holds `mix.wav`, `stems/01…04-*.wav` and `README.txt`; the stems line up
   in a DAW and sum to the mix. Cancel mid-render leaves no file.
3b. **FLAC 24-bit** mix: opens in any player and a DAW; tags show; `flac -t file.flac` (if installed) passes. **Range →
   Song loop** with *Mark as loop*: the WAV loops seamlessly in a sampler that reads `smpl`; the FLAC's `LOOPSTART` /
   `LOOPLENGTH` loop in an engine that reads them.
4. `npm run smoke:export` (against `npm run preview`) automates 3 and checks the null, the save-picker stream and memory,
   plus a FLAC + loop-region export (scenario 4).
5. Play module, click **Record clip**, wait ~5 s, **Stop** — WebM contains audio + visuals (WebGL2 renderer).
6. Offline WAV works whatever engine is playing (worker path).
