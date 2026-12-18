"""Snapshot format and upload planning for scripts/restore.py (#565). Stdlib only.

A snapshot is a directory (or a .tar.gz of one) holding `files/` — the site exactly as it must be served — and
`SHA256SUMS` over `files/`. A release archive and a backup of the live site are the same thing, so one restore
path serves both.
"""

from __future__ import annotations

import json
import shutil
import tarfile
from pathlib import Path
from typing import Callable, Mapping, Optional

from deploy_plan import PROFILES_BY_SITE, is_content_hashed, load_version, sha256_file

SUMS_NAME = "SHA256SUMS"
FILES_DIR = "files"
# Describes the upload that produced it, not the site; restoring it would hand the server a stale prune list.
NOT_RESTORED = {".deploy-inventory.json"}
# version.json sha written when the snapshot predates version.json. It has the shape of a commit SHA, so a tab
# still running the newer build sees "a different build is live" and offers a reload (utils/buildUpdate.ts).
UNKNOWN_SHA = "0" * 40


class SnapshotError(Exception):
    pass


def list_files(root: Path) -> list[str]:
    return sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file())


def write_snapshot(source: Path, out: Path) -> int:
    """Pack a built `dist/` as a .tar.gz snapshot. Returns the number of files."""
    files = list_files(source)
    if "index.html" not in files:
        raise SnapshotError(f"{source} has no index.html")
    sums = "".join(f"{sha256_file(source / rel)}  {rel}\n" for rel in files)
    stem = out.name.removesuffix(".tar.gz")
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.parent / f".{stem}.{SUMS_NAME}"
    tmp.write_text(sums, encoding="utf-8")
    try:
        with tarfile.open(out, "w:gz") as tar:
            tar.add(tmp, arcname=f"{stem}/{SUMS_NAME}")
            for rel in files:
                tar.add(source / rel, arcname=f"{stem}/{FILES_DIR}/{rel}")
    finally:
        tmp.unlink()
    return len(files)


def open_snapshot(source: Path, scratch: Path) -> Path:
    """The snapshot directory for `source`, extracting a .tar.gz into `scratch` first."""
    if source.is_dir():
        root = source
    else:
        with tarfile.open(source) as tar:
            for member in tar.getmembers():
                parts = Path(member.name).parts
                if member.name.startswith("/") or ".." in parts or not (member.isfile() or member.isdir()):
                    raise SnapshotError(f"unsafe entry in {source.name}: {member.name}")
            tar.extractall(scratch)
        roots = [p.parent for p in scratch.glob(f"*/{SUMS_NAME}")]
        if len(roots) != 1:
            raise SnapshotError(f"{source.name} is not a snapshot (expected one */{SUMS_NAME})")
        root = roots[0]
    if not (root / SUMS_NAME).is_file() or not (root / FILES_DIR).is_dir():
        raise SnapshotError(f"{root} is not a snapshot (needs {SUMS_NAME} and {FILES_DIR}/)")
    return root


def verify_snapshot(root: Path) -> list[str]:
    """Check every byte against SHA256SUMS; returns the file list."""
    expected: dict[str, str] = {}
    for line in (root / SUMS_NAME).read_text(encoding="utf-8").splitlines():
        digest, _, rel = line.partition("  ")
        expected[rel] = digest
    actual = list_files(root / FILES_DIR)
    problems = [f"missing: {r}" for r in sorted(set(expected) - set(actual))]
    problems += [f"not in {SUMS_NAME}: {r}" for r in sorted(set(actual) - set(expected))]
    problems += [f"checksum differs: {r}" for r in actual if r in expected and sha256_file(root / FILES_DIR / r) != expected[r]]
    if "index.html" not in expected:
        problems.append("no index.html")
    if problems:
        raise SnapshotError("; ".join(problems[:10]))
    return actual


def stage(root: Path, dest: Path, label: str) -> list[str]:
    """Copy the verified snapshot into `dest` as the tree to upload; returns its file list."""
    files = verify_snapshot(root)
    for rel in files:
        if rel in NOT_RESTORED:
            continue
        (dest / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(root / FILES_DIR / rel, dest / rel)
    if "version.json" not in files:
        marker = {"sha": UNKNOWN_SHA, "profile": "public", "base": "/xm-player/", "restoredFrom": label}
        (dest / "version.json").write_text(json.dumps(marker) + "\n", encoding="utf-8")
    return list_files(dest)


def check_profile(tree: Path, site: str) -> None:
    """Same rule as a deploy: go.1ink.us only ever gets the public build."""
    profile = (load_version(tree) or {}).get("profile")
    if profile not in PROFILES_BY_SITE[site]:
        raise SnapshotError(f"snapshot is a {profile!r} build; site '{site}' accepts {', '.join(PROFILES_BY_SITE[site])}")


def within(deadline: float, clock: Callable[[], float], fetch: Callable[[str], Optional[bytes]]) -> Callable[[str], Optional[bytes]]:
    """`fetch` until `deadline`, then "unreadable": a stalled host must not stall a rollback file by file."""
    return lambda rel: None if clock() > deadline else fetch(rel)


def plan_restore(
    tree: Path, remote_sizes: Mapping[str, int], live_bytes: Callable[[str], Optional[bytes]]
) -> dict[str, str]:
    """{rel: "upload" | "pad"} for every file the live site does not already have.

    The upload service leaves equal-sized files alone (docs/DEPLOY.md), so an equal-sized file that differs — or
    cannot be read back, like .htaccess — goes out padded and then exactly. HTML is treated like any other file:
    unlike a deploy, a restore must end with the snapshot's exact bytes.
    """
    plan: dict[str, str] = {}
    for rel in list_files(tree):
        data = (tree / rel).read_bytes()
        if remote_sizes.get(rel) != len(data):
            plan[rel] = "upload"
        elif not is_content_hashed(rel) and live_bytes(rel) != data:
            plan[rel] = "pad"
    return plan
