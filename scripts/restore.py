#!/usr/bin/env python3
"""
Roll the live site back to a snapshot (#565). Runbook: docs/DEPLOY.md "Rollback".

  python3 scripts/restore.py --site go --from <snapshot dir | .tar.gz> --dry-run   # verify + show the plan
  python3 scripts/restore.py --site go --from <snapshot dir | .tar.gz>             # upload it
  python3 scripts/restore.py --pack dist --out release/xm-player-v1.0.0-go.tar.gz  # make a snapshot of a build

No build, Node or git checkout of the old commit is needed. It never prunes: files a newer release added stay
(nothing refers to them once index.html and sw.js are back).
"""

from __future__ import annotations

import argparse
import io
import sys
import tempfile
import time
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / "scripts" / "lib")]

from deploy_plan import exact_pass_files, live_mismatches, pad_for_server  # noqa: E402
from restore_plan import (  # noqa: E402
    SnapshotError,
    check_profile,
    open_snapshot,
    plan_restore,
    stage,
    within,
    write_snapshot,
)


def restore(tree: Path, *, site: str, dry_run: bool) -> bool:
    import requests  # noqa: PLC0415
    import deploy  # noqa: PLC0415 — the upload API, token and paced live reader
    from coi_headers import FAIL, print_probe, probe_live_coi, worst_status  # noqa: PLC0415

    host = deploy.live_host_for_target(site)
    base = f"https://{host}/{deploy.PROJECT_NAME}"
    sizes = deploy.fetch_remote_sizes(deploy.PROJECT_NAME, site)
    if not sizes:
        print("ERROR: could not list the live files; nothing uploaded")
        return False
    def live() -> object:
        # A fresh budget each for planning and verifying. Unread while planning = treated as changed and uploaded.
        return within(time.monotonic() + deploy.VERIFY_BUDGET_SECONDS, time.monotonic,
                      lambda rel: deploy.polite_get(f"{base}/{rel}"))

    plan = plan_restore(tree, sizes, live())
    print(f"{len(plan)} file(s) to restore on {host} ({len(exact_pass_files(plan))} need the two-pass upload)")
    for rel, action in sorted(plan.items()):
        print(f"  {action:6} {rel}")
    if dry_run:
        print("DRY RUN: nothing uploaded.")
        return True

    started = time.monotonic()
    if plan:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for rel, action in sorted(plan.items()):
                data = (tree / rel).read_bytes()
                zf.writestr(rel, pad_for_server(data) if action == "pad" else data)
        headers = {"X-Deploy-Token": deploy.DEPLOY_TOKEN} if deploy.DEPLOY_TOKEN else {}
        response = requests.post(
            f"{deploy.CONTABO_BASE_URL}/api/deploy/{deploy.PROJECT_NAME}/bundle",
            files={"bundle": ("restore.zip", buf.getvalue(), "application/zip")},
            data={"target_folder": deploy.PROJECT_NAME, "target_site": site},
            headers=headers,
            timeout=600,
        )
        if response.status_code != 200 or response.json().get("failed"):
            print(f"ERROR: upload failed ({response.status_code}): {response.text[:600]}")
            return False
        if not deploy.upload_exact_pass(
            tree, exact_pass_files(plan), target_folder=deploy.PROJECT_NAME, target_site=site, headers=headers
        ):
            return False

    files = sorted(p.relative_to(tree).as_posix() for p in tree.rglob("*") if p.is_file())
    bad = live_mismatches(tree, files, live())
    probes = probe_live_coi(host)
    print_probe(probes)
    print(f"\nRestore took {time.monotonic() - started:.0f} s; {len(files) - len(bad)}/{len(files)} files match "
          "(dot-files cannot be read back: judge .htaccess by the headers above)")
    for entry in bad:
        print(f"  ✗ {entry}")
    return not bad and worst_status([r for _, r in probes]) != FAIL


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--from", dest="source", type=Path, help="snapshot directory or .tar.gz to restore")
    parser.add_argument("--site", choices=("test", "go"), help="live site to restore")
    parser.add_argument("--dry-run", action="store_true", help="verify and plan only")
    parser.add_argument("--pack", type=Path, help="build directory to pack as a snapshot")
    parser.add_argument("--out", type=Path, help="output .tar.gz for --pack")
    args = parser.parse_args()

    try:
        if args.pack:
            if not args.out or not args.out.name.endswith(".tar.gz"):
                parser.error("--pack needs --out <name>.tar.gz")
            print(f"{args.out}: {write_snapshot(args.pack, args.out)} files")
            return 0
        if not args.source or not args.site:
            parser.error("--from and --site are required")
        with tempfile.TemporaryDirectory() as scratch:
            tree = Path(scratch) / "tree"
            tree.mkdir()
            root = open_snapshot(args.source, Path(scratch) / "unpacked")
            stage(root, tree, args.source.name)
            check_profile(tree, args.site)
            print(f"Snapshot {args.source} verified")
            return 0 if restore(tree, site=args.site, dry_run=args.dry_run) else 1
    except SnapshotError as exc:
        print(f"ERROR: {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
