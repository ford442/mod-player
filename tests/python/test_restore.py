"""Tests for scripts/lib/restore_plan.py and scripts/restore.py (stdlib only, no network)."""

import io
import json
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "lib"))

from restore_plan import (  # noqa: E402
    UNKNOWN_SHA,
    SnapshotError,
    check_profile,
    open_snapshot,
    plan_restore,
    stage,
    within,
    write_snapshot,
)

OLD = {
    "index.html": b"<old>",
    "sw.js": b"cache-v5",
    ".htaccess": b"credentialless",
    ".deploy-inventory.json": b"{}",
    "assets/index-AAAAAAAA.js": b"old entry",
}


def make_tree(root: Path, files: dict) -> Path:
    for rel, data in files.items():
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_bytes(data)
    return root


class RestoreTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.archive = self.tmp / "snap.tar.gz"
        write_snapshot(make_tree(self.tmp / "old", OLD), self.archive)

    def staged(self) -> Path:
        tree = self.tmp / "tree"
        tree.mkdir()
        stage(open_snapshot(self.archive, self.tmp / "unpacked"), tree, "snap")
        return tree

    def test_a_pre_version_json_snapshot_gets_a_marker_and_no_stale_prune_list(self):
        tree = self.staged()
        self.assertEqual(json.loads((tree / "version.json").read_text())["sha"], UNKNOWN_SHA)
        self.assertFalse((tree / ".deploy-inventory.json").exists())

    def test_a_test_profile_build_never_goes_to_production(self):
        tree = make_tree(self.tmp / "dev", {"version.json": b'{"profile": "test"}'})
        check_profile(tree, "test")
        with self.assertRaisesRegex(SnapshotError, "'test' build"):
            check_profile(tree, "go")
        check_profile(self.staged(), "go")  # the pre-version.json marker counts as public

    def test_live_reads_stop_at_the_deadline(self):
        now = [0.0]
        read = within(10.0, lambda: now[0], lambda rel: b"live")
        self.assertEqual(read("a"), b"live")
        now[0] = 11.0
        self.assertIsNone(read("a"))

    def test_a_tampered_snapshot_is_refused(self):
        root = open_snapshot(self.archive, self.tmp / "unpacked")
        (root / "files" / "sw.js").write_bytes(b"cache-v6")
        with self.assertRaisesRegex(SnapshotError, "checksum differs: sw.js"):
            stage(root, self.tmp / "tree", "snap")

    def test_path_traversal_in_an_archive_is_refused(self):
        evil = self.tmp / "evil.tar.gz"
        with tarfile.open(evil, "w:gz") as tar:
            info = tarfile.TarInfo("../escape")
            info.size = 1
            tar.addfile(info, io.BytesIO(b"x"))
        with self.assertRaisesRegex(SnapshotError, "unsafe entry"):
            open_snapshot(evil, self.tmp / "unpacked")

    def test_two_passes_end_on_the_snapshot_even_though_the_server_skips_equal_sizes(self):
        tree = self.staged()
        live = {
            "index.html": b"<new>",  # same size, different content
            "sw.js": b"cache-v9",
            ".htaccess": b"require-corp!!",
            "assets/index-AAAAAAAA.js": b"old entry",
            "assets/index-BBBBBBBB.js": b"new entry",
        }
        plan = plan_restore(tree, {k: len(v) for k, v in live.items()}, live.get)
        self.assertEqual(plan["index.html"], "pad")
        self.assertEqual(plan["version.json"], "upload")
        self.assertNotIn("assets/index-AAAAAAAA.js", plan)

        def server(rel: str, data: bytes) -> None:
            if rel not in live or len(live[rel]) != len(data):
                live[rel] = data

        for rel, action in plan.items():
            server(rel, (tree / rel).read_bytes() + (b"\n" if action == "pad" else b""))
        for rel, action in plan.items():
            if action == "pad":
                server(rel, (tree / rel).read_bytes())
        for rel in ("index.html", "sw.js", ".htaccess"):
            self.assertEqual(live[rel], OLD[rel], rel)


if __name__ == "__main__":
    unittest.main()
