# Release 5/5 evidence: 1.0.0 release candidate (#565)

Gathered 2026-12-25 UTC at `fe66bbe6319d346e6c06798a12a562936fcad42c` (`origin/main`). The commits that add this
folder change only documentation. Machine: Linux cloud container, Node 22.22.0, npm 10.9.9, Chromium 159 headless,
**no GPU**. Smokes ran against local servers, never against a deployed build.

| File | What it shows | Result |
|---|---|---|
| `step1-gates.txt` | `npm ci`, typecheck, lint, `test:fast`, `build:public` | all pass; 1699 tests |
| `npm-audit.txt` | dependency advisories | **4** (2 critical), all reached through dev tooling |
| `smoke-release.txt`, `smoke-release-report.json`, `release-*.png` | `smoke:release` on `vite preview` of the public build | 49/49 |
| `smoke-release-no-webgpu.txt`, `no-webgpu-1440x900.png` | same with `RENDERER=default` (no WebGPU adapter) | 43/49: playback advances; 5 console checks fail on the expected probe errors, 1 on Play below the fold at 1440×900 |
| `smoke-release-webgl2.txt` | same with `RENDERER=webgl2` | 43/49, same pattern with the fallback warnings |
| `smoke-redeploy-test-profile.txt`, `smoke-redeploy-test-profile-report.json` | `smoke:redeploy`, test profile at base `/` (as CI) | 29/29 |
| `smoke-redeploy-public-profile.txt` | the same on the public profile at base `/` | 4/4 pre-deploy checks, then stops: no Library button. **Post-deploy steps not observed** |
| `smoke-upgrade-standin.txt`, `smoke-upgrade-standin-report.json` | `smoke:upgrade`, three runs | 12/12 each |
| `restore-rehearsal.txt` | pack + restore planning | pack ok; offline plan only; **live dry run not run** |
| `ui-surface.txt` | controls offered by the public and test builds | public has no FX rack, export, MIDI, instruments or library |
| `production-headers.txt` | what go.1ink.us serves now | the 2026-09-07 build |

**The upgrade smoke's "old" site is a stand-in**: commit `cac3245` (the last before the live `index.html`'s
timestamp) built with `npm install && npm run build:xm-player`. It is not a snapshot of production.

**Not observed:** real-GPU rendering or frame rate, the 30-minute soak, Firefox, Safari, Edge, a physical phone,
anything on a real Apache host.

**Staging deploy:** skipped. It is allowed only when `.env` holds deploy credentials, and there is no `.env`.
