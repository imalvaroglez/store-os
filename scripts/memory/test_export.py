"""Verified snapshot export for the legacy memory store. Fixtures only."""
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

from ledger import encode


def entity(name, observations):
    return {"type": "entity", "name": name, "entityType": "lease", "observations": observations}


def relation(a, rel, b):
    return {"type": "relation", "from": a, "relationType": rel, "to": b}


class Export(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        os.chmod(self.base, 0o700)
        self.fixture = self.base / "fixture.jsonl"
        self.lines = [entity("lease:845", ["RUN|dev|devpi-20261219-01|RUNNING|heartbeat=x"]),
                      relation("lease:845", "owns", "assignment:845"),
                      entity("decision:status", ["labels canonical"])]
        payload = b"".join(encode(obj) + b"\n" for obj in self.lines)
        self.fixture.write_bytes(payload)
        os.chmod(self.fixture, 0o644)
        self.digest = hashlib.sha256(payload).hexdigest()
        self.dest = self.base / "backups" / "snap"

    def run_cli(self, *args):
        return subprocess.run(
            [sys.executable, str(Path(__file__).with_name("export_snapshot.py")), *args],
            capture_output=True, text=True, cwd=str(Path(__file__).parent))

    def report(self, result):
        self.assertEqual(len(result.stdout.splitlines()), 1, result.stdout + result.stderr)
        return json.loads(result.stdout)

    def test_dry_run_reports_without_writing(self):
        result = self.run_cli("--source", str(self.fixture), "--dest-dir", str(self.dest),
                              "--dry-run")
        self.assertEqual(result.returncode, 0, result.stderr)
        report = self.report(result)
        self.assertTrue(report["dry_run"])
        self.assertEqual(report["sha256"], self.digest)
        self.assertEqual(report["bytes"], self.fixture.stat().st_size)
        self.assertEqual(report["lines"], 3)
        self.assertEqual(report["types"], {"entity": 2, "relation": 1, "other": 0})
        self.assertTrue(report["lossless"])
        self.assertFalse(self.dest.exists())

    def test_export_writes_verified_snapshot_and_manifest(self):
        result = self.run_cli("--source", str(self.fixture), "--dest-dir", str(self.dest))
        self.assertEqual(result.returncode, 0, result.stderr)
        report = self.report(result)
        self.assertFalse(report["dry_run"])
        exported = Path(report["path"])
        self.assertEqual(hashlib.sha256(exported.read_bytes()).hexdigest(), self.digest)
        self.assertEqual(exported.read_bytes(), self.fixture.read_bytes())
        self.assertEqual(stat.S_IMODE(exported.stat().st_mode), 0o400)
        self.assertEqual(stat.S_IMODE(self.dest.stat().st_mode), 0o700)
        manifest = json.loads(Path(report["manifest"]).read_text())
        self.assertEqual(manifest["sha256"], self.digest)
        self.assertEqual(manifest["bytes"], exported.stat().st_size)
        self.assertEqual(manifest["lines"], 3)
        self.assertEqual(manifest["source"], str(self.fixture))
        self.assertEqual(stat.S_IMODE(Path(report["manifest"]).stat().st_mode), 0o600)

    def test_reexport_refused_and_existing_files_intact(self):
        first = self.run_cli("--source", str(self.fixture), "--dest-dir", str(self.dest))
        self.assertEqual(first.returncode, 0)
        exported = self.dest / "snapshot.jsonl"
        before = exported.read_bytes()
        second = self.run_cli("--source", str(self.fixture), "--dest-dir", str(self.dest))
        self.assertEqual(second.returncode, 1)
        self.assertIn("exists", second.stderr)
        self.assertEqual(exported.read_bytes(), before)

    def test_source_untouched(self):
        before = (self.fixture.stat().st_mtime_ns, self.fixture.read_bytes())
        result = self.run_cli("--source", str(self.fixture), "--dest-dir", str(self.dest))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.fixture.stat().st_mtime_ns, self.fixture.read_bytes()), before)

    def test_invalid_json_fails_closed_without_output(self):
        broken = self.base / "broken.jsonl"
        broken.write_bytes(self.fixture.read_bytes() + b"{not json\n")
        os.chmod(broken, 0o644)
        for dry in (["--dry-run"], []):
            result = self.run_cli("--source", str(broken), "--dest-dir", str(self.dest), *dry)
            self.assertEqual(result.returncode, 1)
            self.assertIn("invalid-jsonl", result.stderr)
            self.assertIn("4", result.stderr)
        self.assertFalse(self.dest.exists())

    def test_empty_source_refused(self):
        empty = self.base / "empty.jsonl"
        empty.write_bytes(b"")
        result = self.run_cli("--source", str(empty), "--dest-dir", str(self.dest))
        self.assertEqual(result.returncode, 1)
        self.assertIn("empty-source", result.stderr)
        self.assertFalse(self.dest.exists())

    def test_dest_not_empty_refused(self):
        self.dest.mkdir(parents=True)
        (self.dest / "stray.txt").write_text("x")
        result = self.run_cli("--source", str(self.fixture), "--dest-dir", str(self.dest))
        self.assertEqual(result.returncode, 1)
        self.assertIn("dest-not-empty", result.stderr)

    def test_relative_source_refused(self):
        result = self.run_cli("--source", "fixture.jsonl", "--dest-dir", str(self.dest))
        self.assertEqual(result.returncode, 2)
        self.assertIn("absolute", result.stderr)

    def test_dest_inside_source_directory_refused(self):
        result = self.run_cli("--source", str(self.fixture), "--dest-dir", str(self.base))
        self.assertEqual(result.returncode, 2)
        self.assertIn("dest-separate-required", result.stderr)

    def test_missing_source_refused(self):
        result = self.run_cli("--source", str(self.base / "missing.jsonl"),
                              "--dest-dir", str(self.dest))
        self.assertEqual(result.returncode, 2)
        self.assertIn("source", result.stderr)

    def test_verify_rejects_tampered_bytes(self):
        from export_snapshot import scan
        meta = scan(self.fixture)
        tampered = self.fixture.read_bytes() + b"\n"
        with self.assertRaises(ValueError):
            scan_bytes = (meta["sha256"], meta["bytes"], meta["lines"])
            from export_snapshot import verify
            verify(scan_bytes, tampered)

    def test_snapshot_shape_of_real_store_copy(self):
        """Fixture shaped like the live store (graph + RUN markers inside observations)."""
        wide = self.base / "wide.jsonl"
        rows = [entity("Registro global de ejecuciones automatizadas",
                       [f"RUN|Bloqueados|blq-20261219-{n:02d}|RUNNING|heartbeat=x" for n in range(50)]),
                entity("Aprendizaje continuo", ["regla " * 300])]
        payload = b"".join(encode(obj) + b"\n" for obj in rows)
        wide.write_bytes(payload)
        os.chmod(wide, 0o644)
        result = self.run_cli("--source", str(wide), "--dest-dir", str(self.dest))
        self.assertEqual(result.returncode, 0, result.stderr)
        report = self.report(result)
        self.assertEqual(report["lines"], 2)
        self.assertEqual(report["types"]["entity"], 2)


if __name__ == "__main__":
    unittest.main()
