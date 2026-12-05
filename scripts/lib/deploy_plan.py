"""Upload planning and live verification for deploy.py (#561). Stdlib only; tests/python/test_deploy_plan.py.

Why this exists
---------------
* **Size is not content.** deploy.py used to leave out any non-HTML file whose size equalled the
  remote copy, so a same-size change to `sw.js`, a shader, a worklet, a `.wasm` or `.htaccess`
  never shipped. Only Vite's content-hashed `assets/<name>-<hash>.<ext>` files are safe to skip by
  name + size (a changed file has a new name). Everything else is always uploaded.
* **The server skips equal-sized files too** (its extract path is not in this repo; proven live: an
  uploaded `sw.js` 'mod-player-v8' -> 'v9' was left at v8). So a same-size unhashed text file is
  uploaded with one trailing newline (its size then differs) and a same-size binary as is.
  After the upload the live bytes of every unhashed file are compared with `dist/`, and the live
  `version.json` must carry the SHA that was built.
* **A deployed build must say which commit it is** (`dist/version.json`, written by
  vite-plugins/buildVersion.ts); a dirty tree is refused.
"""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from typing import Callable, Iterable, Mapping, Optional

# Vite names emitted chunks `assets/<name>-<8 base64url chars>.<ext>` (vite.config.ts assetFileNames).
HASHED_ASSET_RE = re.compile(r"^assets/.+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9.]+$")

VERSION_FILE = "version.json"
PROFILE_BY_SITE = {"test": "test", "go": "public"}
# Build profiles a site accepts. go.1ink.us is the public site and only ever gets the public build;
# test.1ink.us is staging and takes either (so the public profile can be proven there first).
PROFILES_BY_SITE = {"test": ("test", "public"), "go": ("public",)}

# Files in dist/ that are uploaded but cannot be (or need not be) fetched back over HTTP.
NOT_VERIFIABLE_LIVE = {".htaccess", ".deploy-inventory.json"}


def is_content_hashed(rel: str) -> bool:
    return bool(HASHED_ASSET_RE.match(rel.replace("\\", "/")))


def is_html(rel: str) -> bool:
    return rel.lower().endswith((".html", ".htm"))


def may_skip_upload(rel: str, local_size: int, remote_size: Optional[int]) -> bool:
    """True only for a content-hashed asset whose remote copy has the same size."""
    return is_content_hashed(rel) and remote_size is not None and remote_size == local_size


# Text types that tolerate a trailing newline (JS, JSON, CSS, WGSL, Apache/Netlify config, ...).
TEXT_SUFFIXES = {".js", ".mjs", ".json", ".css", ".wgsl", ".txt", ".md", ".svg", ".html", ".htm", ".map", ".webmanifest"}
TEXT_NAMES = {".htaccess", "_headers"}


def is_text_file(rel: str) -> bool:
    name = rel.replace("\\", "/").split("/")[-1].lower()
    return name in TEXT_NAMES or any(name.endswith(suffix) for suffix in TEXT_SUFFIXES)


def same_content(rel: str, local: bytes, live: bytes) -> bool:
    """Byte-identical. No whitespace tolerance (#564): a trailing newline changes a file's SRI digest and breaks the
    `?v=<content hash>` URL contract, and tolerating it is what let a padded libopenmpt glue pass as "identical"."""
    return local == live


def pad_for_server(data: bytes) -> bytes:
    """One extra trailing byte so the padded size differs from the remote copy's (== len(data)).

    A *transitional* payload only: the upload service leaves equal-sized files alone, so a same-size change goes
    out twice — padded first (the remote copy's size now differs), then exactly (exact_pass_files). Never the
    final state of a file: SRI-pinned and content-versioned files must be byte-for-byte the build's.
    """
    return data + b"\n"


def plan_same_size_files(build_path: Path, skip_sizes: dict, live_bytes: Optional[Callable[[str], Optional[bytes]]] = None) -> dict[str, str]:
    """Decide each unhashed file whose size equals the remote copy's: "pad", or nothing when the live copy is the same.

    The upload service leaves equal-sized files alone (proven live in #561: sw.js v8 -> v9 never
    arrived), so size equality alone says nothing. When `live_bytes(rel)` is given, the live copy is compared byte
    for byte first: an identical file needs nothing (the server's skip is then exactly right), which keeps the
    padded step to the few files that really changed at the same size (version.json, sw.js, ...) instead of every
    file on the site. A copy that cannot be read counts as different. Whatever remains goes out padded by one
    byte, which makes the remote copy's size differ, and then a second upload writes the exact bytes
    (upload_exact_pass). A padded copy is never the final state (#564): index.html pins libopenmpt-worklet.js
    with an SRI digest and every runtime file's `?v=` URL names its exact content, so one extra newline broke the
    engine on staging, and a visitor who fetches a padded copy under an immutable URL would keep it. The window
    in which one exists is therefore kept as small as the changed set. verify_live_content proves afterwards,
    byte for byte, that the exact files arrived.
    """
    decisions: dict[str, str] = {}
    for file in sorted(build_path.rglob("*")):
        if not file.is_file():
            continue
        rel_s = str(file.relative_to(build_path)).replace("\\", "/")
        if is_html(rel_s) or is_content_hashed(rel_s):
            continue
        if skip_sizes.get(rel_s) != file.stat().st_size:
            continue
        if live_bytes is not None and live_bytes(rel_s) == file.read_bytes():
            continue
        decisions[rel_s] = "pad"
    return decisions


def exact_pass_files(decisions: dict) -> list:
    """The files that went out padded and need a second, exact upload."""
    return sorted(rel for rel, action in decisions.items() if action == "pad")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_version(build_path: Path) -> Optional[dict]:
    path = build_path / VERSION_FILE
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def resolve_profile(site: str, profile: Optional[str] = None) -> str:
    """The build profile to deploy to `site`: `profile` if given (and accepted there), else the site's default."""
    if profile is None:
        return PROFILE_BY_SITE[site]
    if profile not in PROFILES_BY_SITE.get(site, ()):
        raise ValueError(f"site '{site}' does not accept the '{profile}' profile (accepts: {', '.join(PROFILES_BY_SITE[site])})")
    return profile


def check_version_for_deploy(
    version: Optional[dict], site: str, *, allow_dirty: bool = False, profile: Optional[str] = None
) -> list[str]:
    """Reasons this dist/ must not be deployed to `site` (empty = fine)."""
    if version is None:
        return [f"dist/{VERSION_FILE} is missing or unreadable — rebuild with `npm run build:xm-player` (or build:go)"]
    errors: list[str] = []
    sha = version.get("sha")
    if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{40}", sha):
        errors.append(f"{VERSION_FILE} has no full commit SHA (got {sha!r}); build from a git checkout")
    if version.get("dirty") is not False and not allow_dirty:
        errors.append(
            "the build was made from a dirty working tree (uncommitted changes); commit them, rebuild, "
            "or pass --allow-dirty for a throwaway deploy"
        )
    try:
        expected = resolve_profile(site, profile)
    except ValueError as exc:
        return errors + [str(exc)]
    if version.get("profile") != expected:
        errors.append(
            f"dist/ is a '{version.get('profile')}' build but --site {site} --profile {expected} needs '{expected}'; "
            "rebuild for this site"
        )
    return errors


def live_mismatches(
    build_path: Path,
    files: Iterable[str],
    fetch: Callable[[str], Optional[bytes]],
) -> list[str]:
    """Relative paths whose live bytes differ from dist/ (or cannot be fetched).

    `fetch(rel)` returns the live bytes for a dist-relative path, or None when it cannot be read.
    HTML is excluded by the caller (it carries a deploy stamp); dot-files are never fetched.
    """
    bad: list[str] = []
    for rel in files:
        if rel in NOT_VERIFIABLE_LIVE or rel.split("/")[-1].startswith("."):
            continue
        live = fetch(rel)
        if live is None:
            bad.append(f"{rel} (not readable on the live site)")
        elif not same_content(rel, (build_path / rel).read_bytes(), live):
            bad.append(f"{rel} (live content differs from dist/)")
    return bad


def live_version_problems(local: Mapping[str, object], live: Optional[Mapping[str, object]]) -> list[str]:
    if live is None:
        return [f"live {VERSION_FILE} is missing or not JSON"]
    problems = []
    if live.get("sha") != local.get("sha"):
        problems.append(f"live {VERSION_FILE} sha {live.get('sha')!r} != built sha {local.get('sha')!r}")
    if live.get("profile") != local.get("profile"):
        problems.append(f"live profile {live.get('profile')!r} != built profile {local.get('profile')!r}")
    return problems
