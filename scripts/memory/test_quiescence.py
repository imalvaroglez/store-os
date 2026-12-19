"""Quiet-window detection for the memory cut. Fixtures and fake gh only."""
import datetime
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest

NOW = datetime.datetime.now(datetime.timezone.utc).astimezone()


def stamp(**delta):
    return (NOW + datetime.timedelta(**delta)).isoformat(timespec="seconds")


def record(run_id, role, status, **fields):
    return dict(id=run_id, role=role, status=status, started=stamp(minutes=-30),
                heartbeat=stamp(minutes=-1), expires=stamp(minutes=14), **fields)


class Quiescence(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.runs = Path(temp.name).resolve() / "runs"
        self.runs.mkdir(mode=0o700)
        self.gh = Path(temp.name).resolve() / "gh.sh"

    def write_record(self, data, name=None):
        target = self.runs / (name or f"{data['id']}.json")
        target.write_text(json.dumps(data, ensure_ascii=False))
        return target

    def write_gh(self, payload):
        self.gh.write_text("#!/bin/sh\nexec cat <<'GH'\n" + json.dumps(payload) + "\nGH\n")
        self.gh.chmod(0o755)
        return str(self.gh)

    def run_cli(self, *args):
        return subprocess.run(
            [sys.executable, str(Path(__file__).with_name("quiescence.py")), *args],
            capture_output=True, text=True, cwd=str(Path(__file__).parent))

    def report(self, result):
        self.assertEqual(len(result.stdout.splitlines()), 1, result.stdout + result.stderr)
        return json.loads(result.stdout)

    def test_completed_records_are_quiet(self):
        self.write_record(record("devpi-20261219-01", "por-iniciar", "COMPLETED", result="ok"))
        self.write_record(record("qa-20261219-01", "testing", "FAILED", result="x"))
        result = self.run_cli("--runs-dir", str(self.runs))
        self.assertEqual(result.returncode, 0, result.stderr)
        report = self.report(result)
        self.assertTrue(report["quiet"])
        self.assertEqual(report["roles"]["qa"]["last_status"], "FAILED")
        self.assertEqual(report["blocking"], [])

    def test_fresh_running_record_blocks(self):
        self.write_record(record("blq-20261219-01", "bloqueados", "RUNNING", scope="#845"))
        result = self.run_cli("--runs-dir", str(self.runs))
        self.assertEqual(result.returncode, 1)
        report = self.report(result)
        self.assertFalse(report["quiet"])
        self.assertEqual(report["blocking"][0]["kind"], "running")
        self.assertEqual(report["blocking"][0]["id"], "blq-20261219-01")

    def test_idle_window_threshold(self):
        stale = record("rel-20261219-01", "release", "RUNNING")
        stale["heartbeat"] = stamp(hours=-2)
        self.write_record(stale)
        default = self.run_cli("--runs-dir", str(self.runs))
        self.assertEqual(default.returncode, 1)
        self.assertEqual(self.report(default)["blocking"][0]["kind"], "stale")
        allowed = self.run_cli("--runs-dir", str(self.runs), "--allow-stale")
        self.assertEqual(allowed.returncode, 0, allowed.stderr)
        self.assertEqual(self.report(allowed)["stale"], ["rel-20261219-01"])
        widened = self.run_cli("--runs-dir", str(self.runs), "--idle-minutes", "180")
        self.assertEqual(widened.returncode, 1)
        self.assertEqual(self.report(widened)["blocking"][0]["kind"], "running")

    def test_missing_or_naive_heartbeat_is_unverifiable(self):
        no_heartbeat = record("devep-20261219-01", "en-progreso", "RUNNING")
        del no_heartbeat["heartbeat"]
        naive = record("devep-20261219-02", "en-progreso", "RUNNING")
        naive["heartbeat"] = "2026-12-19T12:00:00"  # no offset: unverifiable clock
        broken = self.runs / "qa-20261219-99.json"
        broken.write_text("{not json")
        self.write_record(no_heartbeat)
        self.write_record(naive)
        for extra in ([], ["--allow-stale"]):
            result = self.run_cli("--runs-dir", str(self.runs), *extra)
            self.assertEqual(result.returncode, 1)
            kinds = {item["kind"] for item in self.report(result)["blocking"]}
            self.assertEqual(kinds, {"unverifiable"})

    def test_missing_runs_dir_fails_closed(self):
        result = self.run_cli("--runs-dir", str(self.runs / "absent"))
        self.assertEqual(result.returncode, 2)
        self.assertIn("runs-dir", result.stderr)

    def graph_file(self, rows):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        graph = Path(temp.name).resolve() / "memory.jsonl"
        graph.write_text("".join(json.dumps(row) + "\n" for row in rows))
        return graph

    def test_graph_latest_marker_decides(self):
        rows = [
            {"type": "entity", "name": "Registro global", "entityType": "log", "observations": [
                "RUN|Bloqueados|blq-1|RUNNING|heartbeat=a", "RUN|Bloqueados|blq-1|COMPLETED|fin"]},
            {"type": "entity", "name": "Workflow", "entityType": "log", "observations": [
                "RUN|Testing|qa-1|RUNNING|heartbeat=b", "RUN|Testing|qa-1|COMPLETED|fin"]},
        ]
        graph = self.graph_file(rows)
        done = self.run_cli("--runs-dir", str(self.runs), "--graph", str(graph))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(self.report(done)["graph"]["latest_running"], [])
        pending = dict(rows[1])
        pending["observations"] = rows[1]["observations"] + ["RUN|Testing|qa-1|RUNNING|heartbeat=c"]
        graph = self.graph_file([rows[0], pending])
        busy = self.run_cli("--runs-dir", str(self.runs), "--graph", str(graph))
        self.assertEqual(busy.returncode, 1)
        self.assertEqual(self.report(busy)["graph"]["latest_running"], ["qa-1"])

    def test_graph_invalid_line_is_unverifiable(self):
        graph = self.graph_file([{"type": "entity"}])
        graph.write_text('{"type":"entity"}\nbroken\n')
        result = self.run_cli("--runs-dir", str(self.runs), "--graph", str(graph))
        self.assertEqual(result.returncode, 1)
        report = self.report(result)
        self.assertEqual(report["graph"]["unverifiable_lines"], [2])

    def test_github_active_runs_block(self):
        self.write_record(record("devpi-20261219-01", "por-iniciar", "COMPLETED"))
        busy = self.run_cli("--runs-dir", str(self.runs), "--github", "--gh-bin", self.write_gh(
            [{"databaseId": 1, "headBranch": "codex/memory-v2", "name": "ci-required"}]))
        self.assertEqual(busy.returncode, 1)
        self.assertEqual(self.report(busy)["github"]["in_progress"], 1)
        quiet = self.run_cli("--runs-dir", str(self.runs), "--github", "--gh-bin",
                             self.write_gh([]))
        self.assertEqual(quiet.returncode, 0, quiet.stderr)
        self.assertEqual(self.report(quiet)["github"]["in_progress"], 0)

    def test_github_failure_fails_closed(self):
        script = Path(tempfile.mkdtemp()).resolve() / "gh-fail.sh"
        script.write_text("#!/bin/sh\nexit 3\n")
        script.chmod(0o755)
        result = self.run_cli("--runs-dir", str(self.runs), "--github", "--gh-bin", str(script))
        self.assertEqual(result.returncode, 1)
        self.assertIn("github-unavailable", result.stderr)

    def test_record_without_id_uses_filename(self):
        nameless = record("", "testing", "RUNNING")
        self.write_record(nameless, name="qa-20261219-77.json")
        result = self.run_cli("--runs-dir", str(self.runs))
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.report(result)["blocking"][0]["id"], "qa-20261219-77")

    def test_legacy_schema_state_key_blocks_when_running(self):
        """Observed 2026-12-19 in ~/.local/share/store-os-runs: older records use
        run_id/automation/state instead of id/role/status."""
        legacy = {"automation": "Bloqueados", "run_id": "blq-20261214-32",
                  "state": "RUNNING", "started": stamp(minutes=-30),
                  "heartbeat": stamp(minutes=-1), "expires": stamp(minutes=14),
                  "activity": "x", "omitted_by_others": 0, "progress": "-", "result": "-"}
        self.write_record(legacy, name="blq-20261214-32.json")
        legacy_done = {"automation": "Testing", "run_id": "qa-20261214-11",
                       "state": "COMPLETED", "started": stamp(minutes=-60),
                       "heartbeat": stamp(minutes=-61), "expires": stamp(minutes=-46),
                       "finished": stamp(minutes=-55), "result": "ok",
                       "activity": "x", "omitted_by_others": 0, "progress": "-"}
        self.write_record(legacy_done, name="qa-20261214-11.json")
        result = self.run_cli("--runs-dir", str(self.runs))
        self.assertEqual(result.returncode, 1)
        report = self.report(result)
        self.assertEqual(report["blocking"][0]["id"], "blq-20261214-32")
        self.assertEqual(report["roles"]["qa"]["last_status"], "COMPLETED")

    def test_record_without_status_or_state_is_unverifiable(self):
        unknown = {"run_id": "rel-20261217-prep", "automation": "release",
                   "started": stamp(minutes=-30), "heartbeat": stamp(minutes=-1)}
        self.write_record(unknown, name="rel-20261217-prep.json")
        result = self.run_cli("--runs-dir", str(self.runs))
        self.assertEqual(result.returncode, 1)
        kinds = {item["kind"] for item in self.report(result)["blocking"]}
        self.assertEqual(kinds, {"unverifiable"})


if __name__ == "__main__":
    unittest.main()
