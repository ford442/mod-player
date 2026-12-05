#!/usr/bin/env python3
"""
deploy.py — mod-player (pre-rewrite / xm-player)

Deployment now goes through storage.noahcohn.com (Contabo VPS).
No SFTP passwords are stored in this repo.

Usage:
  python deploy.py                 # build test.1ink.us profile + validate + upload
  python deploy.py --site go       # build go.1ink.us public-lock profile + validate + upload
  python deploy.py --profile public  # build the PUBLIC profile and put it on staging (test.1ink.us) to prove it first
  python deploy.py --no-build      # upload existing dist/ only (must already match --site profile)
  python deploy.py --dry-run       # validate locally + probe live COOP/COEP; never upload
  python deploy.py --allow-dirty   # deploy a build made from an uncommitted tree (refused by default)

This script contacts https://storage.noahcohn.com to upload the dist/ folder
as a single zip archive. The server extracts it and pushes files over a
persistent SFTP connection on the VPS side.

The native C++ engine is retired (docs/ADR-native-engine.md): a stale local
openmpt-native.* left in dist/worklets/ aborts the deploy.

Set DEPLOY_CLEAN=1 to request remote asset pruning before extract (when supported).
See docs/DEPLOY.md for COEP headers, CDN CORP requirements, and manual prune steps.

Requirements:
  pip install requests
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import time
import zipfile
from pathlib import Path
from typing import Optional

import requests

sys.path.insert(0, str(Path(__file__).resolve().parent / "scripts" / "lib"))
from coi_headers import FAIL, OK, print_probe, probe_live_coi, worst_status  # noqa: E402
from deploy_plan import (  # noqa: E402
    check_version_for_deploy,
    is_content_hashed,
    is_text_file,
    is_html,
    live_mismatches,
    live_version_problems,
    load_version,
    may_skip_upload,
    resolve_profile,
    exact_pass_files,
    pad_for_server,
)

# ============================================================
# PER-PROJECT CONFIGURATION
# ============================================================
PROJECT_NAME: str = "xm-player"
BUILD_DIR: str = "dist"
CONTABO_BASE_URL: str = "https://storage.noahcohn.com"

# Deploy under this remote folder (empty = use PROJECT_NAME = "xm-player").
# Matches the original SFTP target: test.1ink.us/xm-player
DEPLOY_FOLDER: str = ""

# target_site for storage.noahcohn.com: "test" → test.1ink.us, "go" → go.1ink.us
# Override with --site or DEPLOY_TARGET=go
DEPLOY_TARGET: str = os.getenv("DEPLOY_TARGET", "test").strip().lower() or "test"
BUILD_SCRIPT_BY_SITE: dict[str, str] = {
    "test": "build:xm-player",
    "go": "build:go",
}
PROFILE_BY_SITE: dict[str, str] = {
    "test": "dev (full shader catalog)",
    "go": "public (v0.30b lock, no picker)",
}
# --profile: which build goes to the site. Default is the site's own (test→test, go→public); staging
# (test.1ink.us) also accepts "public" so the public build can be proven there before go.1ink.us.
BUILD_SCRIPT_BY_PROFILE: dict[str, str] = {
    "test": "build:xm-player",
    "public": "build:go",
}
PROFILE_LABEL: dict[str, str] = {
    "test": PROFILE_BY_SITE["test"],
    "public": PROFILE_BY_SITE["go"],
}

# Set via environment: export DEPLOY_TOKEN="your_long_token_from_vps_env"
DEPLOY_TOKEN: Optional[str] = os.getenv(
    "DEPLOY_TOKEN",
    "6de44dca5425348f2e2ef9456fc820bfe56a5ace68bddeb6da4a1c2a9d9cadc0",
)
# ============================================================


def live_host_for_target(target: str) -> str:
    """Map deploy target_site to the public hostname used for post-deploy checks."""
    return "go.1ink.us" if target == "go" else "test.1ink.us"

STYLESHEET_RE = re.compile(
    r'<link[^>]+rel=["\']stylesheet["\'][^>]*href=["\']([^"\']+)["\']',
    re.IGNORECASE,
)
MODULE_SCRIPT_RE = re.compile(
    r'<script[^>]+type=["\']module["\'][^>]*src=["\']([^"\']+)["\']',
    re.IGNORECASE,
)
PRELOAD_RE = re.compile(
    r'<link[^>]+rel=["\'](?:modulepreload|preload)["\'][^>]*href=["\']([^"\']+)["\']',
    re.IGNORECASE,
)
MIN_CSS_BYTES = 10_000
# Wall-clock budget for the post-upload live byte comparison (seconds).
VERIFY_BUDGET_SECONDS = 300.0


def resolve_asset_href(href: str) -> str:
    """Map index.html href to a path relative to dist/.

    Handles all common forms Vite (or post-processing) may emit when
    VITE_APP_BASE_PATH=/xm-player/ is active:
      /xm-player/assets/...
      xm-player/assets/...
      ./xm-player/assets/...
      ./assets/...
      /assets/...
      assets/...
    """
    path = href.strip()
    # Strip leading ./ or / first
    if path.startswith("./"):
        path = path[2:]
    elif path.startswith("/"):
        path = path[1:]
    # Strip the project base prefix if present (handles "xm-player/..." variants)
    pfx = f"{PROJECT_NAME}/"
    if path.startswith(pfx):
        path = path[len(pfx) :]
    # Final safety strip of any remaining leading slash
    if path.startswith("/"):
        path = path[1:]
    return path


def collect_index_referenced_paths(build_path: Path) -> list[str]:
    """Paths under dist/ referenced directly from index.html."""
    index_html = build_path / "index.html"
    if not index_html.is_file():
        return []
    html = index_html.read_text(encoding="utf-8")
    hrefs: list[str] = []
    hrefs.extend(STYLESHEET_RE.findall(html))
    hrefs.extend(MODULE_SCRIPT_RE.findall(html))
    hrefs.extend(PRELOAD_RE.findall(html))
    return [resolve_asset_href(h) for h in hrefs]


def collect_asset_prune_manifest(build_path: Path, inventory: list[str]) -> dict[str, object]:
    """Files under assets/ that must exist after deploy; used for remote prune."""
    index_refs = set(collect_index_referenced_paths(build_path))
    assets_in_inventory = sorted(f for f in inventory if f.startswith("assets/"))
    # Include assets referenced from JS bundles (e.g. parser worker chunks).
    assets_dir = build_path / "assets"
    referenced_from_bundles: set[str] = set()
    if assets_dir.is_dir():
        asset_names = {f.name for f in assets_dir.iterdir() if f.is_file()}
        for bundle in assets_dir.glob("*.js"):
            try:
                text = bundle.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            for name in asset_names:
                if name in text:
                    referenced_from_bundles.add(f"assets/{name}")
    keep = sorted(set(assets_in_inventory) | index_refs | referenced_from_bundles)
    keep = [p for p in keep if p.startswith("assets/")]
    return {
        "assetsDir": "assets",
        "keep": keep,
        "referencedByIndexHtml": sorted(index_refs),
    }


def validate_build_base_path(build_path: Path) -> None:
    """Warn when dist was built without the /xm-player/ base path (breaks CSS/JS on deploy)."""
    index_html = build_path / "index.html"
    if not index_html.is_file():
        return
    html = index_html.read_text(encoding="utf-8")
    expected_prefix = f"/{PROJECT_NAME}/"
    # Detect root-base builds: either classic /assets/ or the result of
    # post-build naive replaces that leave bare "assets/" in bundle refs.
    looks_like_root_base = (
        'src="/assets/' in html
        or 'href="/assets/' in html
        or re.search(r'(?:src|href)=["\'](?:\./)?assets/[^"\']+\.(?:js|css)', html)
    )
    if expected_prefix not in html and looks_like_root_base:
        print(
            f"ERROR: {index_html} was built with base '/' but deploy target is '{expected_prefix}'.\n"
            f"       CSS and layout will break on test.1ink.us/xm-player/.\n"
            f"       Rebuild with:  npm run build:xm-player  (or: npm run deploy)"
        )
        sys.exit(1)


def validate_stylesheet_assets(build_path: Path) -> None:
    """Reject builds with non-.css stylesheet links or missing CSS chunks."""
    index_html = build_path / "index.html"
    if not index_html.is_file():
        print(f"ERROR: missing {index_html}")
        sys.exit(1)

    html = index_html.read_text(encoding="utf-8")
    if b"\x00" in index_html.read_bytes()[:128]:
        print("ERROR: dist/index.html appears to be UTF-16 (NUL bytes in header)")
        sys.exit(1)
    hrefs = STYLESHEET_RE.findall(html)
    if not hrefs:
        print("ERROR: dist/index.html has no <link rel=\"stylesheet\">")
        sys.exit(1)

    errors: list[str] = []
    for href in hrefs:
        if not href.endswith(".css"):
            errors.append(f"stylesheet must end with .css (got {href})")
            continue
        if ".1iss" in href:
            errors.append(f"stale/corrupt stylesheet name: {href}")
            continue
        rel = resolve_asset_href(href)
        css_path = build_path / rel
        if not css_path.is_file():
            errors.append(f"stylesheet file missing: {rel}")
            continue
        size = css_path.stat().st_size
        if size < MIN_CSS_BYTES:
            errors.append(f"stylesheet {rel} too small ({size} bytes)")
        head = css_path.read_bytes()[:64]
        if b"\x00" in head:
            errors.append(f"stylesheet {rel} contains NUL bytes (likely UTF-16)")

    assets_dir = build_path / "assets"
    if assets_dir.is_dir():
        stale = [f.name for f in assets_dir.iterdir() if f.suffix == ".1iss"]
        if stale:
            errors.append(f"stale .1iss files in dist/assets: {', '.join(stale)}")

    for href in MODULE_SCRIPT_RE.findall(html):
        rel = resolve_asset_href(href)
        if not (build_path / rel).is_file():
            errors.append(f"module script missing: {rel}")

    if errors:
        print("ERROR: Build validation failed:")
        for err in errors:
            print(f"  - {err}")
        print("\nRebuild with the matching site profile, e.g. `npm run build:xm-player:verify` or `npm run build:go:verify`.")
        sys.exit(1)

    print(f"  ✓ stylesheet OK ({', '.join(hrefs)})")


def reject_retired_native_artifacts(build_path: Path) -> None:
    """Abort when dist/worklets/ still carries a stale build of the retired native engine."""
    stale = sorted(p.name for p in (build_path / "worklets").glob("openmpt-native*"))
    if stale:
        print(f"ERROR: retired native engine files in {BUILD_DIR}/worklets/: {', '.join(stale)}")
        print("Delete them from public/worklets/ and rebuild.")
        sys.exit(1)


def build_inventory(build_path: Path) -> dict[str, object]:
    """Manifest of every file in dist/ plus asset prune hints for the server."""
    files: list[str] = []
    for file in sorted(build_path.rglob("*")):
        if file.is_file():
            files.append(str(file.relative_to(build_path)).replace("\\", "/"))
    prune = collect_asset_prune_manifest(build_path, files)
    return {
        "project": PROJECT_NAME,
        "files": files,
        "pruneAssets": prune,
    }



def polite_get(url: str, *, attempts: int = 4, pause: float = 0.25) -> Optional[bytes]:
    """GET `url` for the live content checks; None when it cannot be read.

    test.1ink.us answers a burst of requests with HTTP 429, so this paces itself (`pause` between
    calls) and backs off on 429 / 5xx / dropped connections before giving up.
    """
    headers = {"User-Agent": "mod-player-deploy-verify", "Cache-Control": "no-cache"}
    time.sleep(pause)
    for attempt in range(1, attempts + 1):
        try:
            resp = requests.get(url, timeout=60, headers=headers)
        except Exception:  # noqa: BLE001 - reset / timeout: retry, then report unreadable
            resp = None
        if resp is not None:
            if resp.status_code == 200:
                return resp.content
            if resp.status_code not in (429, 500, 502, 503, 504):
                return None
        if attempt < attempts:
            retry_after = resp.headers.get("Retry-After", "") if resp is not None else ""
            wait = min(float(retry_after), 60.0) if retry_after.replace(".", "", 1).isdigit() else min(2.0 * attempt, 20.0)
            time.sleep(wait)
    return None


def plan_same_size_files(build_path: Path, skip_sizes: dict) -> dict[str, str]:
    """Decide each unhashed file whose size equals the remote copy's: always "pad".

    The upload service leaves equal-sized files alone (proven live in #561: sw.js v8 -> v9 never
    arrived), so size equality alone says nothing. There is no live fetch here (test.1ink.us answers
    bursts with 429): every same-size file goes out padded by one byte, which makes the remote copy's size
    differ, and then a second upload writes the exact bytes (upload_exact_pass). The padded copy is never
    the final state (#564): index.html pins libopenmpt-worklet.js with an SRI digest and every runtime file's
    `?v=` URL names its exact content, so one extra newline broke the engine on staging. verify_live_content
    proves afterwards, byte for byte, that the exact files arrived.
    """
    decisions: dict[str, str] = {}
    for file in sorted(build_path.rglob("*")):
        if not file.is_file():
            continue
        rel_s = str(file.relative_to(build_path)).replace("\\", "/")
        if is_html(rel_s) or is_content_hashed(rel_s):
            continue
        if skip_sizes.get(rel_s) == file.stat().st_size:
            decisions[rel_s] = "pad"
    return decisions


def build_exact_zip(build_path: Path, rels: list[str]) -> bytes:
    """A bundle holding exactly these files, byte for byte (no inventory: it never prunes)."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for rel in rels:
            zf.write(build_path / rel, rel)
    return buf.getvalue()


def upload_exact_pass(build_path: Path, rels: list[str], *, target_folder: str, target_site: str, headers: dict) -> bool:
    """Second upload for the files the first one padded: now their remote size differs, so the exact bytes land."""
    if not rels:
        return True
    url = f"{CONTABO_BASE_URL}/api/deploy/{PROJECT_NAME}/bundle"
    print(f"\nExact bytes for {len(rels)} file(s) that went out padded (the server skips equal-sized files):")
    for rel in rels:
        print(f"  = {rel}")
    try:
        response = requests.post(
            url,
            files={"bundle": ("exact.zip", build_exact_zip(build_path, rels), "application/zip")},
            data={"target_folder": target_folder, "target_site": target_site},
            headers=headers,
            timeout=300,
        )
    except Exception as exc:
        print(f"  ✗ Exact-pass upload exception: {exc}")
        return False
    if response.status_code != 200:
        print(f"  ✗ exact pass {response.status_code}: {response.text[:400]}")
        return False
    result = response.json()
    print(f"  ✓ {result.get('uploaded', 0)} file(s) written exactly")
    for f in result.get("failed") or []:
        print(f"    ✗ {f['path']}: {f['error']}")
    return not result.get("failed")


def fetch_remote_sizes(target_folder, target_site="test"):
    """Ask the VPS for {rel_path: bytes} already on the deploy target."""
    base = CONTABO_BASE_URL.rstrip("/")
    url = f"{base}/api/deploy/{PROJECT_NAME}/sizes"
    headers = {}
    token = globals().get("DEPLOY_TOKEN")
    if token:
        headers["X-Deploy-Token"] = token
    params = {"target_site": target_site or "test"}
    if target_folder:
        params["target_folder"] = target_folder
    try:
        response = requests.get(url, params=params, headers=headers, timeout=60)
        if response.status_code == 200:
            files = response.json().get("files") or {}
            print(f"Remote size map: {len(files)} file(s)")
            return {str(k).replace("\\", "/"): int(v) for k, v in files.items()}
        print(f"  ! sizes HTTP {response.status_code}; uploading all files")
    except Exception as exc:
        print(f"  ! Could not fetch remote sizes ({exc}); uploading all files")
    return {}


def build_zip(build_path: Path, skip_sizes=None, decisions=None) -> bytes:
    """Zip the contents of build_path into an in-memory archive."""
    manifest = build_inventory(build_path)
    inventory = manifest["files"]
    assert isinstance(inventory, list)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for file in sorted(build_path.rglob("*")):
            if file.is_dir():
                continue
            rel = file.relative_to(build_path)
            parts = rel.parts
            if any(p in (".git", "node_modules", "__pycache__") for p in parts):
                continue
            rel_s = str(rel).replace("\\", "/")
            local_size = file.stat().st_size
            # Size is not a content hash. Vite index.html often keeps the same
            # byte length while hashed JS/CSS filenames inside change. The
            # Contabo extract path also skips equal-sized files, so HTML must
            # both always be packed and have a distinct payload size. Other
            # unhashed files are verified byte-for-byte after upload (verify_live_content).
            if is_html(rel_s):
                raw = file.read_bytes()
                digest = hashlib.sha256(raw).hexdigest()[:16]
                # Vite 8-char hashes keep the body the same length. A fixed-width
                # stamp does too, so pad until the payload differs from remote.
                stamp = f"\n<!-- xasm-deploy:{digest}:{int(time.time())} -->\n"
                stamped = raw.rstrip() + stamp.encode("utf-8")
                remote_size = (skip_sizes or {}).get(rel_s)
                pad = 1
                while remote_size is not None and len(stamped) == remote_size:
                    stamped = raw.rstrip() + stamp.encode("utf-8") + (b" " * pad) + b"\n"
                    pad += 1
                zf.writestr(rel_s, stamped)
                print(f"  + {rel} (stamped {len(stamped)} bytes, sha {digest})")
                continue
            # Only Vite's content-hashed assets/<name>-<hash>.<ext> may be skipped on equal size
            # (a changed file has a new name). Everything else ships every time: a same-size edit to
            # sw.js, a shader, a worklet or a .wasm used to be left out (#561, scripts/lib/deploy_plan.py).
            if may_skip_upload(rel_s, local_size, (skip_sizes or {}).get(rel_s)):
                print(f"  = {rel} ({local_size} bytes, content-hashed, unchanged)")
                continue
            action = (decisions or {}).get(rel_s, "upload")
            if action == "pad":
                # Same size, different content: the server would skip it. One trailing newline.
                zf.writestr(rel_s, pad_for_server(file.read_bytes()))
                print(f"  + {rel} (changed, same size as remote: padded +1 byte now, exact bytes in a second upload)")
                continue
            zf.write(file, rel_s)
            print(f"  + {rel}")
        zf.writestr(
            ".deploy-inventory.json",
            json.dumps(manifest, indent=2),
        )
        prune = manifest.get("pruneAssets", {})
        if isinstance(prune, dict):
            keep = prune.get("keep", [])
            if isinstance(keep, list):
                print(f"  + .deploy-inventory.json ({len(inventory)} files, keep {len(keep)} assets)")
        else:
            print("  + .deploy-inventory.json (manifest for remote prune)")
    return buf.getvalue()


def deploy_bundle(build_path: Path, *, clean: bool, target_site: str) -> bool:
    """Zip the build and upload it as a single bundle."""
    target_folder = DEPLOY_FOLDER or PROJECT_NAME
    url = f"{CONTABO_BASE_URL}/api/deploy/{PROJECT_NAME}/bundle"
    headers = {}
    if DEPLOY_TOKEN:
        headers["X-Deploy-Token"] = DEPLOY_TOKEN

    print("Building zip archive...")
    target_folder_for_sizes = globals().get("DEPLOY_FOLDER") or globals().get("TARGET_FOLDER") or PROJECT_NAME
    if "target_folder" in locals() and target_folder:
        target_folder_for_sizes = target_folder
    target_site_for_sizes = target_site or globals().get("DEPLOY_TARGET", "test")
    print("Checking remote file sizes...")
    skip_sizes = fetch_remote_sizes(target_folder_for_sizes, target_site_for_sizes)
    decisions = plan_same_size_files(build_path, skip_sizes)
    zip_bytes = build_zip(build_path, skip_sizes, decisions)
    print(f"Archive size: {len(zip_bytes) / 1024:.1f} KB\n")

    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as _zf:
        if not _zf.namelist():
            print("All files identical in size on the target; nothing to upload.")
            return True

    data: dict[str, str] = {
        "target_folder": target_folder,
        "target_site": target_site,
    }
    if clean:
        data["clean"] = "1"
        data["prune_assets"] = "1"
        print("Requesting remote asset prune before extract (clean=1)\n")

    host = live_host_for_target(target_site)
    print(f"Uploading bundle (target_site={target_site} → {host}/{target_folder})...")
    try:
        response = requests.post(
            url,
            files={"bundle": ("build.zip", zip_bytes, "application/zip")},
            data=data,
            headers=headers,
            timeout=300,
        )
    except Exception as exc:
        print(f"  ✗ Upload exception: {exc}")
        return False

    if response.status_code == 200:
        data = response.json()
        print(f"  ✓ {data.get('uploaded', 0)} files uploaded")
        if data.get("failed"):
            print("  Failures:")
            for f in data["failed"]:
                print(f"    ✗ {f['path']}: {f['error']}")
        if data.get("failed"):
            return False
        return upload_exact_pass(
            build_path,
            exact_pass_files(decisions),
            target_folder=target_folder,
            target_site=target_site,
            headers=headers,
        )
    else:
        print(f"  ✗ {response.status_code}: {response.text[:400]}")
        return False


def run_build(build_profile: str) -> None:
    build_script = BUILD_SCRIPT_BY_PROFILE.get(build_profile)
    if not build_script:
        print(f"ERROR: no build script configured for profile '{build_profile}'")
        sys.exit(1)
    print(f"Running npm run {build_script} ...")
    result = subprocess.run(
        ["npm", "run", build_script],
        cwd=Path(__file__).resolve().parent,
        check=False,
    )
    if result.returncode != 0:
        print(f"ERROR: npm run {build_script} failed")
        sys.exit(1)
    result = subprocess.run(
        ["npm", "run", "verify:build"],
        cwd=Path(__file__).resolve().parent,
        check=False,
    )
    if result.returncode != 0:
        sys.exit(1)
    result = subprocess.run(
        ["npm", "run", "verify:bundle-budget"],
        cwd=Path(__file__).resolve().parent,
        check=False,
    )
    if result.returncode != 0:
        sys.exit(1)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Deploy dist/ to test.1ink.us/xm-player or go.1ink.us/xm-player"
    )
    parser.add_argument(
        "--no-build",
        action="store_true",
        help="Skip the site-matching build/verify step (existing dist/ must already match the selected --site/--profile; version.json is checked)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate dist/ and probe the live site's COOP/COEP; do not contact the deploy API",
    )
    parser.add_argument(
        "--site",
        choices=("test", "go"),
        default=None,
        help="Deploy target site: test (test.1ink.us) or go (go.1ink.us). "
        "Default from DEPLOY_TARGET env or 'test'.",
    )
    parser.add_argument(
        "--profile",
        choices=("test", "public"),
        default=None,
        help="Build profile to deploy: test (full catalog) or public (VITE_PUBLIC_MODE=1). Default: the site's own "
        "(test -> test, go -> public). test.1ink.us accepts both, so `--site test --profile public` proves the "
        "public build on staging; go.1ink.us only accepts public.",
    )
    parser.add_argument(
        "--allow-dirty",
        action="store_true",
        help="Allow a build made from an uncommitted working tree (version.json dirty=true). Default: refuse.",
    )
    prune_group = parser.add_mutually_exclusive_group()
    prune_group.add_argument(
        "--prune",
        action="store_true",
        help="Request remote asset prune before extract (default when DEPLOY_CLEAN=1)",
    )
    prune_group.add_argument(
        "--no-prune",
        action="store_true",
        help="Skip remote asset prune (upload only)",
    )
    args = parser.parse_args()

    target_site = (args.site or DEPLOY_TARGET).strip().lower()
    if target_site not in ("test", "go"):
        print(f"ERROR: invalid target site '{target_site}' (use test or go)")
        sys.exit(1)
    host = live_host_for_target(target_site)

    try:
        build_profile = resolve_profile(target_site, args.profile)
    except ValueError as exc:
        print(f"ERROR: {exc}")
        sys.exit(1)
    profile = PROFILE_LABEL[build_profile]
    print(f"\n=== Deploying '{PROJECT_NAME}' via Contabo -> {host}/xm-player ===")
    print(f"Profile: {profile}\n")
    if args.dry_run:
        print("DRY RUN: local validation only — will not upload.\n")

    if not args.no_build:
        run_build(build_profile)

    build_path = Path(BUILD_DIR)
    if not build_path.exists() or not build_path.is_dir():
        print(f"ERROR: Build directory '{BUILD_DIR}/' does not exist.")
        print("Run the matching site profile first: `npm run build:xm-player:verify` or `npm run build:go:verify`.")
        sys.exit(1)

    version = load_version(build_path)
    version_errors = check_version_for_deploy(version, target_site, allow_dirty=args.allow_dirty, profile=build_profile)
    if version_errors:
        label = "WARNING (dry run)" if args.dry_run else "ERROR"
        for err in version_errors:
            print(f"{label}: {err}")
        if not args.dry_run:
            sys.exit(1)
    elif version is not None:
        print(f"Build: {version['sha']} ({version['profile']}, clean={not version['dirty']}, built {version['builtAt']})\n")

    validate_build_base_path(build_path)
    print("Validating stylesheet assets...")
    validate_stylesheet_assets(build_path)

    reject_retired_native_artifacts(build_path)

    manifest = build_inventory(build_path)
    prune_info = manifest.get("pruneAssets", {})
    if isinstance(prune_info, dict):
        keep = prune_info.get("keep", [])
        if isinstance(keep, list) and keep:
            print(f"Asset prune manifest: keep {len(keep)} file(s) under assets/")
            for path in keep:
                print(f"    · {path}")

    if args.dry_run:
        print("Building zip archive (dry-run, no remote size map)...")
        zip_bytes = build_zip(build_path, skip_sizes={})
        print(f"Dry-run archive size: {len(zip_bytes) / 1024:.1f} KB")
        coi_status = report_live_coi(host)
        print("\n=== Dry run complete (nothing uploaded) ===")
        # A warn (credentialless) is allowed: it is what the live site serves before require-corp ships.
        sys.exit(1 if coi_status == FAIL else 0)

    try:
        health = requests.get(f"{CONTABO_BASE_URL}/api/deploy/health", timeout=10)
        if health.status_code == 200:
            print(f"Contabo deploy service: {health.json().get('status', 'unknown')}")
    except Exception:
        print("Warning: Could not contact storage.noahcohn.com (continuing anyway).")

    if args.no_prune:
        clean = False
    elif args.prune:
        clean = True
    else:
        clean = os.getenv("DEPLOY_CLEAN", "1") != "0"
    print()
    success = deploy_bundle(build_path, clean=clean, target_site=target_site)

    if success:
        if clean:
            print(
                "\nRemote prune requested. Stale assets (e.g. modplayer.1iss, old index-*.js) "
                "should be removed server-side. See docs/DEPLOY.md for manual cleanup."
            )
        else:
            print(
                "\nDeployed without prune. Old assets under /xm-player/assets/ may remain."
            )

    print(f"\n=== {'Deployment complete' if success else 'Deployment finished with errors'} ===")
    if not success:
        sys.exit(1)
    verify_live_directory_index(build_path, target_site=target_site)
    live_ok = verify_live_content(build_path, version, host)
    if report_live_coi(host) != OK:
        print("\n✗ Uploaded, but the live site is not cross-origin isolated (COOP same-origin + COEP require-corp).")
        sys.exit(1)
    if not live_ok:
        print("\n✗ Uploaded, but the live site does not serve exactly this build (see above).")
        sys.exit(1)
    sys.exit(0)


def report_live_coi(host: str) -> str:
    """Probe the live COOP/COEP headers (see scripts/lib/coi_headers.py) and print the result."""
    print(f"\nLive cross-origin isolation headers ({host}):")
    results = probe_live_coi(host)
    print_probe(results)
    return worst_status([result for _, result in results])


def verify_live_content(build_path: Path, version: Optional[dict], host: str) -> bool:
    """After an upload: live version.json carries the built SHA and every unhashed file is byte-identical.

    The upload service may skip equal-sized files, so this is the check that proves a same-size
    change (sw.js, shaders, worklets, .wasm) really arrived. A live site that cannot be read counts
    as a failure: an upload nobody can confirm is not a deploy.
    """
    base = f"https://{host}/{PROJECT_NAME}/"
    print(f"\nVerifying live content ({base}) ...")

    # Live checks share one time budget: past it, remaining files are reported as unverified
    # (a failure) instead of retrying a throttled host for hours.
    deadline = time.monotonic() + VERIFY_BUDGET_SECONDS

    def fetch(rel: str) -> Optional[bytes]:
        if time.monotonic() > deadline:
            return None
        return polite_get(base + rel)

    ok = True
    if version is not None:
        raw = fetch("version.json")
        live: Optional[dict] = None
        if raw is not None:
            try:
                parsed = json.loads(raw.decode("utf-8"))
                live = parsed if isinstance(parsed, dict) else None
            except ValueError:
                live = None
        problems = live_version_problems(version, live)
        if problems:
            ok = False
            for p in problems:
                print(f"  ✗ {p}")
        else:
            print(f"  ✓ live version.json: sha {live['sha']} ({live['profile']})")  # type: ignore[index]

    files = [
        str(f.relative_to(build_path)).replace("\\", "/")
        for f in sorted(build_path.rglob("*"))
        if f.is_file()
    ]
    unhashed = [r for r in files if not is_html(r) and not is_content_hashed(r)]
    mismatched = live_mismatches(build_path, unhashed, fetch)
    if mismatched:
        ok = False
        print(f"  ✗ {len(mismatched)} file(s) on the live site differ from dist/:")
        for m in mismatched:
            print(f"      {m}")
    else:
        print(f"  ✓ {len(unhashed)} unhashed file(s) byte-identical to dist/")
    return ok


def verify_live_directory_index(build_path: Path, *, target_site: str = "test") -> None:
    """Warn when the live directory URL serves a different bundle than index.html."""
    index_html = build_path / "index.html"
    if not index_html.is_file():
        return
    expected_scripts = MODULE_SCRIPT_RE.findall(index_html.read_text(encoding="utf-8"))
    if not expected_scripts:
        return
    expected = expected_scripts[0]
    host = live_host_for_target(target_site)
    live_url = f"https://{host}/xm-player/"
    try:
        resp = requests.get(live_url, timeout=15, headers={"User-Agent": "mod-player-deploy-verify"})
        if resp.status_code != 200:
            print(f"\n⚠ Live check: {live_url} returned HTTP {resp.status_code}")
            return
        charset = resp.headers.get("content-type", "")
        if "utf-16" in charset.lower():
            print(
                "\n⚠ LIVE MISMATCH: /xm-player/ is served as UTF-16 (stale directory index). "
                "Browsers load the OLD bundle and XM/MOD audio breaks.\n"
                "  Fix: redeploy with DEPLOY_CLEAN=1, ensure .htaccess DirectoryIndex is active,\n"
                "  or delete the stale UTF-16 index on the VPS. /xm-player/index.html should match:"
            )
        body = resp.text
        if expected not in body:
            found = re.search(r"index-[A-Za-z0-9_-]+\.js", body)
            found_name = found.group(0) if found else "(none)"
            expected_name = re.search(r"index-[A-Za-z0-9_-]+\.js", expected)
            print(
                f"\n⚠ LIVE MISMATCH: /xm-player/ references {found_name} "
                f"but dist/index.html has {expected_name.group(0) if expected_name else expected}.\n"
                f"  Users visiting {host}/xm-player/ get the OLD app until the server index is replaced."
            )
        else:
            print(f"\n✓ Live directory index references current bundle ({expected})")
    except Exception as exc:
        print(f"\n⚠ Live directory index check skipped: {exc}")


if __name__ == "__main__":
    main()
