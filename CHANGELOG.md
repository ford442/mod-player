# Changelog

Release notes with browser support, known issues and upgrade notes are in `docs/releases/`.

## 1.0.0 — not yet released

First tagged release. Changes since the build deployed to go.1ink.us on 2026-09-07:

The public build deployed to go.1ink.us does not show the FX rack, Export Studio or MIDI panels; they are in
development and test-profile builds.

### Added
- Pause and resume; native loops at the restart position and playlist auto-advance.
- FX rack with room impulse responses.
- Export Studio: WAV (16/24/32f) and FLAC, loop region, channel stems in a zip.
- MIDI out: clock, transport, Song Position and opt-in note-out.
- Read-only song map with order jumps and loop region.
- Selectable display steps (16–256) with paging; all 64 rows of a pattern are reachable again.
- Per-song memory of settings.
- Local fault reports with "Copy diagnostics", and error boundaries with recovery UI.
- "A new version is available" banner.
- Opt-in WebGL2 visualizer (`?webgl2=1`).

### Changed
- libopenmpt is a self-hosted 0.8.9 WebAssembly build; the old `libmpt/` glue and the esm.sh import map are gone.
- The page is cross-origin isolated with COEP `require-corp`, so Safari is isolated too.
- Module creation runs off the audio thread.
- Content-hashed URLs, a per-build service worker cache, and compressed text responses.

### Removed
- The native C++ audio engine (`docs/ADR-native-engine.md`).

### Fixed
- Pattern volume and effect columns are read correctly.
- Master volume was applied twice.
- WebGPU stays alive when toggling 3D mode; WebGL2 survives context loss.
