# Deployment — xm-player (test.1ink.us + go.1ink.us)

## Quick start

```bash
npm run deploy                   # test.1ink.us/xm-player → full shader catalog + picker
npm run deploy:go                # go.1ink.us/xm-player → public lock (v0.30b only, no picker)
# or step by step:
npm run build:xm-player:verify   # test host build: full catalog + picker
npm run build:go:verify          # go host build: VITE_PUBLIC_MODE=1 public lock
python deploy.py                 # same as npm run deploy
python deploy.py --site go       # same as npm run deploy:go
python deploy.py --profile public   # build the PUBLIC profile and deploy it to staging (test.1ink.us)
python deploy.py --no-build      # upload an already-validated test-profile dist/
python deploy.py --site go --no-build   # upload an already-validated go-profile dist/
python deploy.py --dry-run --no-build   # local classify/validate; never upload
```

Deploy targets via `storage.noahcohn.com` bundle API:

- `https://test.1ink.us/xm-player/` ← `npm run build:xm-player` ← full shader catalog + picker
- `https://go.1ink.us/xm-player/` ← `npm run build:go` (`VITE_PUBLIC_MODE=1`) ← only `patternv0.30b.wgsl` (“Note-On Disc”), no picker

Both hosts keep the same `/xm-player/` base path.

> [!WARNING]
> `dist/` is a single folder. `deploy.py` reads `dist/version.json` and refuses a `dist/` whose `profile` does not match `--site` / `--profile`, so `--no-build` cannot ship the wrong one: a test-profile `dist/` never goes to `go`, and the public profile reaches staging only with an explicit `--profile public`. Redeploying the test profile afterwards replaces the public build on staging.

## Which commit is live (`version.json`)

Every build writes `dist/version.json` (vite-plugins/buildVersion.ts) and a matching
`<meta name="xasm-build">` tag in `index.html`:

```json
{ "sha": "<full 40-char commit>", "builtAt": "2026-11-27T13:40:00.000Z", "profile": "test", "base": "/xm-player/", "dirty": false }
```

```bash
curl -s https://test.1ink.us/xm-player/version.json     # compare with: git rev-parse HEAD
```

`deploy.py` **refuses** a build whose `dirty` is true (uncommitted changes — `--allow-dirty` for a throwaway
deploy), whose `profile` does not match `--site` (`test` for test, `public` for go), or that has no
`version.json`. `build:xm-player` / `build:go` / `deploy` run from a committed tree: note that the
prebuild steps rewrite `public/shaders/` and `public/worklets/`, so commit those syncs first.

After the upload `deploy.py` verifies the live site: `version.json`'s SHA and profile must equal the build,
and every non-hashed file (everything except `assets/<name>-<hash>.<ext>`, HTML and dot-files) must be
byte-identical to `dist/`. A live site it cannot read counts as a failure (exit 1).

## Releasing from a tag

Build once, archive that build, upload that build, so the archive on the GitHub release is what is live.

First create and push the tag from an up-to-date `main`; the block below only checks it out. Then copy
`docs/releases/v1.0.0.md` outside the checkout and fill in the commit SHA there (it is not known until the tag
exists). Lines still marked "not verified" stay that way unless you observed them yourself.

```bash
git switch main && git pull --ff-only && git tag -a v1.0.0 -m "XASM-1 Player 1.0.0" && git push origin v1.0.0
```

```bash
cp docs/releases/v1.0.0.md ../release-notes-v1.0.0.md      # then edit the **Commit:** line
```

Export `DEPLOY_TOKEN`, and check what is live can be restored (see "Rollback"). Run the block as one script, so a
failure stops it.

```bash
set -euo pipefail
git switch --detach v1.0.0 && test -z "$(git status --porcelain)"
rm -rf node_modules dist && npm ci && npm run preflight
npm run build:go:verify
python3 scripts/restore.py --pack dist --out ../xm-player-v1.0.0-go.tar.gz && sha256sum ../xm-player-v1.0.0-go.tar.gz
npm run deploy:go:upload-only                               # uploads this dist/; does not rebuild
BASE_URL=https://go.1ink.us/xm-player/ EXPECT_SHA=$(git rev-parse 'v1.0.0^{commit}') npm run smoke:release
gh release create v1.0.0 --verify-tag -F ../release-notes-v1.0.0.md ../xm-player-v1.0.0-go.tar.gz
```

To rehearse on staging, pack a `build:xm-player` build the same way, or build public and use
`python3 deploy.py --site test --profile public --no-build`.

## Rollback

**Roll back first, investigate afterwards**, when production shows any of: `smoke:release` failing; no audible
playback; a blank or broken page for a new or returning visitor; `crossOriginIsolated !== true`; wrong SHA or
profile in `version.json` that a redeploy of the same archive does not fix.
**Who decides:** the repository owner. Anyone who sees a trigger reports it at once.

Before every production deploy, have the archive of what is live now (the previous release's asset, or a snapshot)
and check it (the dry run uploads nothing but is not offline: it lists the live files through the storage API with
`DEPLOY_TOKEN` and reads them over HTTPS): `python3 scripts/restore.py --site go --from <archive> --dry-run` should plan only `.htaccess`
(it cannot be read back), plus `index.html` for a release archive (a deploy stamps the uploaded copy) or the
`version.json` marker for the 2026-09-07 snapshot.

```bash
python3 scripts/restore.py --site go --from <archive>       # verifies checksums, uploads, compares live bytes
curl -s https://go.1ink.us/xm-player/version.json           # the archive's SHA; 0000… for the 2026-09-07 build
curl -sI https://go.1ink.us/xm-player/ | grep -i cross-origin
```

- **Duration:** not yet measured. Record it in the staging rehearsal.
- **Asset pruning:** a deploy prunes old `assets/` by default; a restore uploads whatever is missing and never
  prunes. Files the failed release added stay on the server, referenced by nothing.
- **Service worker:** nothing to do. The restored `sw.js` differs, so browsers install it and it deletes the other
  caches. `npm run smoke:upgrade` rehearses upgrade and rollback in one persistent browser profile.
- **Open tabs** on the failed release show the "new version" banner and reload into the restored build.
- **The 2026-09-07 build** has no commit, tag or `version.json`: only its snapshot can restore it. Its `.htaccess`
  in the snapshot is reconstructed (see the snapshot's `PROVENANCE.md`), and it serves COEP `credentialless`.
  `smoke:release` is expected to fail against it; check playback by hand.

## What is uploaded

Only Vite's content-hashed `assets/` files are skipped when the remote copy has the same size (a changed file
has a new name). Everything else — `sw.js`, `worklets/*`, `*.wasm`, `shaders/*`, images, `.htaccess` — is
considered every time, because size is not content (#561).

The upload service **also skips equal-sized files on its side** (proven live: `sw.js` `mod-player-v8` → `v9` was
uploaded and left at v8). So an unhashed file whose size equals the remote copy's is not trusted to arrive: a text
file (js, json, wgsl, css, `.htaccess`, `_headers`) is sent with one trailing newline so its size differs; a binary
(`.wasm`, images) is sent as is. The post-upload byte comparison above then proves it landed (trailing whitespace is
ignored for text) and fails the deploy otherwise. test.1ink.us answers bursts with HTTP 429, so live fetches are
paced and retried, and the comparison has a 5-minute budget after which unread files count as unverified.

## Build output notes

- Vite's 500 kB chunk warning is silenced with a documented `chunkSizeWarningLimit` of 900 kB in
  `vite.config.ts` (not a silent bump): `three-r3f` (~0.8 MB) is third-party and lazy, `index` (~0.7 MB) is the
  entry and is gated in gzip bytes by `verify:bundle-budget`. Raise the limit only with a written reason there.
- No source maps are emitted (Vite default; `build.sourcemap` is not set); wasm frames in fault reports are named by
  `scripts/symbolicate.mjs` (docs/FAULT_REPORTS.md).
- `dist/` also carries sample modules (`4-mat_madness.mod`, `libopenmpt-test.mod`, `test.xm`, used by the
  default load / smokes), `clouds.mp4`, `worklets/README.md` and the Netlify-style `_headers` (ignored by
  Apache). `dist/` is 6.7 MB (budget 8 MB, #564): the PWA icons are square PNGs of 14 / 95 / 43 kB
  (`icon-192`, `icon-512`, `icon-maskable-512`; each is capped at 200 kB by `verify:bundle-budget`) and the
  textures are JPEG/PNG8, the demo video 0.3 MB.

## Cache policy (#564)

One rule, applied by URL, never by guesswork — written once in `public/.htaccess` (the policy of record on the
Apache hosts) and mirrored where a path-only host can express it in `public/_headers`:

| URL | `Cache-Control` | Why it is safe |
|---|---|---|
| `assets/<name>-<hash>.<ext>` (Vite's output) | `public, max-age=31536000, immutable` | the name *is* the content |
| anything requested with `?v=<hex>` — libopenmpt glue + wasm, the worklets, the room IRs, the WGSL shaders, textures, the demo video, the sample modules | `public, max-age=31536000, immutable` | the build injects a content hash into every URL (`vite-plugins/assetVersions.ts`; the table is `<script id="xasm-asset-versions">` in `index.html`, read by `utils/assetUrl.ts`) |
| `index.html`, `sw.js`, `version.json`, `manifest.json`, the icons, and any file asked for *without* a version | `no-cache` + an `ETag` / `Last-Modified` | the browser keeps a copy but revalidates (a 304 when unchanged), so a returning visitor always gets the new `index.html`, and that names the new hashed chunks and `?v=` shaders |
| errors | never `immutable` | `Header set` (the onsuccess table) only touches 2xx |

Text compresses on the wire: html, css, js, json, the wasm and the WGSL shaders (`mod_deflate`; `text/wgsl` is
registered in the same file). Images, video and Opus do not.

Nothing needs a hard refresh after a deploy: `tests/build/cachePolicy.test.ts` pins `.htaccess`, `_headers`, the
policy server the redeploy smoke runs against and the live-host checker to one policy, and
`npm run smoke:redeploy` proves a returning browser and an already-open tab both end on the new commit, the new
entry chunk and the new shaders (below).

### Checking a live host

```bash
npm run check:cache-headers -- https://test.1ink.us/xm-player/
```

prints each probed response the way `curl -s -D - -o /dev/null -H 'Accept-Encoding: gzip, br'` would, then a
PASS / FAIL line per URL (index, version.json, sw.js, manifest, icons, the entry chunk, the stylesheet, a shader
with and without `?v=`, the libopenmpt glue and wasm, a texture, a 404), including COOP/COEP sent exactly once.
It reads which URLs to probe from the host's own `index.html`. Exit 1 on any failure. Paste its output into the
release report.

`.htaccess` is only ever exercised by a real Apache: nothing in CI starts one, so the live check above (after
`npm run deploy`) is the verification. Its directives are all inside `<IfModule>` guards; the `expr=` conditions
need Apache 2.4.10 or newer.

## Updating a deployed app (#564)

- **A new build is found** in three ways: the page re-reads `version.json` when the tab becomes visible, the
  network returns, every 10 minutes, when a new service worker takes over, and when a lazy chunk fails to load
  (`utils/buildUpdate.ts`). A newer commit shows a banner — "A new version is available. Reloading will stop the
  music. Reload / Later" — and never reloads by itself.
- **A lazy chunk that no longer exists** (an open tab after a deploy) fails into that panel's recovery card, which
  says the page is probably out of date and offers *Reload page*; "Try again" is not offered, because a rejected
  dynamic import is cached for the page's life.
- **The service worker** (`public/sw.js`) names its cache from the build (`mod-player-<commit>[-dirty<time>]-<profile>`,
  stamped by `vite-plugins/assetVersions.ts`), so every build ships a byte-different worker; its `activate` deletes
  every older `mod-player-*` cache. The page asks for an update itself after load and whenever a newer build is
  found (`requestServiceWorkerUpdate`), instead of waiting for the browser's own once-a-day check. Navigations are
  network-first, content-addressed files cache-first, `sw.js` and `version.json` never cached.
- **Nothing to bump by hand:** there is no `CACHE_NAME` constant any more.
## Audio engine

The JS AudioWorklet (`public/worklets/openmpt-worklet.js`) and its libopenmpt pair (`public/worklets/libopenmpt-worklet.{js,wasm}`) are tracked in git, so every build ships them and a deploy needs no emsdk. The optional native C++ engine (`openmpt-native.*`, `?engine=native`, `--require-native`) was retired — see `docs/ADR-native-engine.md`.

`--dry-run` runs the same local checks (and zips in memory) but never calls the Contabo upload or live-index APIs.

## Build validation

Before upload, `deploy.py` and `scripts/verify-build.mjs` check:

- `index.html` uses `/xm-player/` base path
- `<link rel="stylesheet">` points to a `.css` file (not `.1iss`)
- Referenced CSS is ≥ 10 KB, UTF-8, no NUL bytes
- Module script and stylesheet files exist on disk
- No `.1iss` files in `dist/assets/`

## Asset pruning (stale bundles)

Each Vite build produces new hashed files under `assets/`. Without pruning, the VPS accumulates dozens of old `index-*.js` bundles and orphaned CSS (e.g. `modplayer.1iss`).

**Default:** `DEPLOY_CLEAN=1` (or unset) sends `clean=1` and `prune_assets=1` with the upload. The zip includes `.deploy-inventory.json` listing every file that **should** exist after extract. The deploy service should delete remote `assets/*` entries not in that manifest.

```bash
python deploy.py              # prune on (default)
python deploy.py --no-prune   # upload only, keep old assets
python deploy.py --prune      # explicit prune (same as default)
```

### Manual server cleanup

If remote prune is not yet active on the VPS:

```bash
# On server — keep only files listed in the latest .deploy-inventory.json
cd /path/to/xm-player
python3 -c "
import json
inv = json.load(open('.deploy-inventory.json'))
keep = {f for f in inv['files'] if f.startswith('assets/')}
from pathlib import Path
for p in Path('assets').glob('*'):
    rel = f'assets/{p.name}'
    if rel not in keep:
        print('rm', p)
        p.unlink()
"
```

Or retain only files referenced by live `index.html`:

```bash
grep -oE '/xm-player/assets/[^\"]+' index.html
```

## Directory index mismatch (critical)

Apache may serve **two different HTML files**:

| URL | Expected |
|-----|----------|
| `https://test.1ink.us/xm-player/index.html` | Current Vite `dist/index.html` (UTF-8, correct `index-*.js`) |
| `https://test.1ink.us/xm-player/` | **Must be the same file** |

If `/xm-player/` returns UTF-16 HTML or references an old `index-D7iykI5o.js` while `index.html` has `index-DrVowyq4.js`, users get **broken audio** (worklet 404 at site root, no #329/#330 fixes). `deploy.py` prints a post-upload warning when this mismatch is detected.

**Fix:** redeploy with prune (`python deploy.py`), ensure `dist/.htaccess` includes `DirectoryIndex index.html`, and delete any stale UTF-16 `index.html` on the VPS if it persists.

`deploy.py` always packs HTML (never size-skips it) and appends `<!-- xasm-deploy:<sha> -->` so the VPS size-skip cannot leave a same-length stale `index.html` in place.

## COOP / COEP headers

Production must match dev. One value everywhere — `vite-plugins/crossOriginIsolationHeaders.ts`
(dev + preview), `public/.htaccess` (copied into `dist/`) and `public/_headers`;
`tests/build/crossOriginIsolationHeaders.test.ts` pins all three:

| Header | Value |
|--------|-------|
| `Cross-Origin-Opener-Policy` | `same-origin` |
| `Cross-Origin-Embedder-Policy` | `require-corp` |

`require-corp`, not `credentialless` (#516): WebKit does not implement `credentialless`, so under it
Safari is never `crossOriginIsolated` and silently takes every fallback (module create on the audio
thread, `postMessage` instead of `SharedArrayBuffer`). Every cross-origin surface was audited for
`require-corp` — see the runtime-dependencies table below.

`.htaccess` uses `Header always set` for both headers and unsets **both** in both mod_headers tables
(`Header unset` + `Header always unset`), so a parent vhost's value cannot leave a second one
behind. A duplicated COEP is ignored by browsers; a duplicated COOP turns `crossOriginIsolated` off
(staging sent COOP twice, #561). Do not add `Cross-Origin-Resource-Policy`: our
subresources are same-origin, and the parent vhost already sends `CORP: cross-origin`.

`sw.js` replays the cached `index.html` (with whatever COEP it was stored with) offline. Its cache generation
changes with every build (above), so a header change ships with the next deploy and nothing has to be bumped.

### Checking the live headers

`python3 deploy.py --dry-run` probes `https://<host>/xm-player/` and
`https://<host>/xm-player/worklets/openmpt-worklet.js` for the `--site` being deployed (follows
redirects, `Cache-Control: no-cache`) and prints the result of each (`scripts/lib/coi_headers.py`):

| Result | Meaning |
|--------|---------|
| `OK` | COOP `same-origin` + COEP `require-corp` |
| `WARN` | COEP `credentialless` — isolated on Chromium/Firefox only, not Safari |
| `FAIL` | COOP not `same-origin`, COEP missing / unknown / sent twice, or a non-200 response |

The dry run exits non-zero on `FAIL` (a `WARN` is allowed, since the live site serves
`credentialless` until this ships). After a real upload the same probe runs next to the
directory-index check, and the deploy exits 1 unless every probe is `OK` ("uploaded, but the live
site is not cross-origin isolated") — the files are already live, so fix the server headers.

By hand:

```bash
curl -sI https://test.1ink.us/xm-player/index.html | grep -i cross-origin
```

## External dependencies at runtime

| # | Resource | Origin | Under `require-corp` |
|---|----------|--------|----------------------|
| 1 | `index-*.js` / `index-*.css` (React is bundled into `react-vendor`) | Same-origin | Fine |
| 2 | `/xm-player/worklets/libopenmpt-worklet.{js,wasm}` | Same-origin | Fine. Self-hosted real-WASM libopenmpt — main-thread `<script>`, parser worker and AudioWorklet all use it (ship both files; `.wasm` as `application/wasm`) |
| 3 | `/xm-player/worklets/*.js` | Same-origin | Fine. AudioWorklet processors (+ the playback pair on an isolated page) |
| 4 | Bezel / button / lens-cap textures, shader thumbnails | Same-origin or `data:` | Fine |
| 5 | Catalog API `storage.noahcohn.com/api/mods`, `/api/shaders` | Cross-origin, CORS `fetch()` | Fine: the server echoes the origin with `allow-credentials: true` |
| 6 | Module files `storage.noahcohn.com/files/mods/*` | Cross-origin | Fine: `ACAO: *` and `CORP: cross-origin` |
| 7 | Remote media via `?media=<url>` | Any https host | Loads only if the host sends CORS (we request it with `crossorigin="anonymous"`, `mediaCrossOrigin` in `utils/remoteMedia.ts`) or `CORP: cross-origin`. Otherwise the app shows "This host doesn't allow embedding (needs CORS or CORP)". Local files are `blob:` URLs and unaffected |

There is no esm.sh or other CDN dependency any more (the dead importmap and preconnect were removed
from `index.html`). Any new cross-origin `<img>` / `<video>` / `<iframe>` needs `crossorigin` plus
CORS, or CORP, from its host.

## Post-deploy smoke check

```bash
curl -s https://test.1ink.us/xm-player/index.html | grep -E 'stylesheet|module'
# Expect: /xm-player/assets/index-<hash>.css and .js — not modplayer.1iss

curl -sI https://test.1ink.us/xm-player/assets/index-*.css | grep -i content-type
# Expect: text/css; charset=utf-8
```

Load the app: status should progress `Fetching` → `Parsing` → `Loaded` within ~15 s, not hang indefinitely.

The release checks (#564), against the host you just deployed to:

```bash
npm run check:cache-headers -- https://test.1ink.us/xm-player/   # headers match the cache policy (curl-style output)
BASE_URL=https://test.1ink.us/xm-player/ npm run soak            # fps / long tasks / underruns / heap — see docs/SOAK.md
```

`npm run check:network-evidence -- <url>` records the Network-panel view of a cold first visit and a plain reload (status, `Cache-Control`,
encoding, transferred bytes, where each response came from) as JSON and PNG. And, around a deploy, the same redeploy scenario against the real host: `npm run check:redeploy-live -- <url>` opens a tab it
leaves running and a browser that visits once, prints READY, waits for `version.json` to change (run `npm run deploy` then),
and checks that the open tab shows the update banner and a plain Reload lands on the new commit, and that the returning
browser's next plain navigation does too — no failed requests, `index.html` revalidated.

and, on the build itself (no host needed): `npm run smoke:boundaries` (a render error in each boundary),
`npm run smoke:redeploy` (open tab + returning browser + offline reload across a simulated deploy) and
`npm run smoke:edge` (bad files, dead library API, blocked storage, …; results in docs/EDGE_CASES.md). CI runs
the three as the `resilience-smoke` job.

`smoke:redeploy` serves `dist/` at `/` and uses the library panel, so give it a test-profile build at base `/`, as
CI does (`VITE_APP_BASE_PATH=/ npm run build`). On a `/xm-player/` build it times out while booting; on a public
build it stops after the pre-deploy checks, because there is no Library button.

## Environment

| Variable | Default | Purpose |
|----------|---------|---------|
| `DEPLOY_TOKEN` | (see `deploy.py`) | Auth for storage.noahcohn.com |
| `DEPLOY_CLEAN` | `1` | Set `0` to skip remote prune request |
| `VITE_APP_BASE_PATH` | `/xm-player/` for production build | Asset URLs in `index.html` |
| `VITE_STORAGE_API_URL` | `https://storage.noahcohn.com` (set in `build:xm-player`) | Library/shader API (`/api/songs`, `/api/shaders`) |


## Same-size files and the two-pass upload (#564)

The upload service leaves a file alone when its size equals the remote copy's. `deploy.py` first compares each same-size
unhashed file with the live copy (a file that is already identical needs nothing), then sends every one that changed without
changing size **twice**: first padded by one byte (the remote size now differs), then in a second request with
its exact bytes. The padded copy is never the final state: `index.html` pins `libopenmpt-worklet.js` with an SRI digest
and every runtime file's `?v=` names its exact content, so a stray trailing newline stops the engine from loading (it did,
on staging, before this) — and under the immutable cache policy a wrong copy is cached for a year. `verify_live_content`
compares every unhashed file byte for byte (no whitespace tolerance), so a copy that is off by one byte fails the deploy.
Only the files that really changed at the same size (`version.json`, `sw.js`, …) ever exist padded, and only for the seconds
between the passes: padding every same-size file, as the first version of this did, corrupted the `.wasm` for a tab that
reloaded mid-deploy (`reached end while decoding section length`) — and an immutable `?v=` URL would keep that copy.
