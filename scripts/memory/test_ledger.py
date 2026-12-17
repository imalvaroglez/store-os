import concurrent.futures
import contextlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

import archive
from ledger import connect, encode, frame, init, latest, mutate, query, unpack


def lease(owner):
    return dict(owner=owner, role="dev", branch="pilot", worktree="local", pr="-",
                sha="-", activity="review", progress="-", recovery="-")


def policy():
    return dict(date="2026-12-12", scope="status", ruling="labels", source="docs/STATUS-MODEL.md",
                stories="845,846", restrictions="no bypass", state="current", previous="-")


class Pilot(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name).resolve() / "test"
        self.identity = init(self.folder)
        self.db = connect(self.folder, self.identity)
        self.addCleanup(self.db.close)

    def cli(self, *args, data=None):
        return subprocess.run([sys.executable, str(Path(__file__).with_name("ledger.py")), *args],
                              env=dict(os.environ, STORE_MEMORY_DIR=str(self.folder),
                                       STORE_MEMORY_ID=self.identity), input=encode(data),
                              capture_output=True)

    def race(self, commands):
        barrier = threading.Barrier(len(commands))

        def writer(args):
            with contextlib.closing(connect(self.folder, self.identity)) as db:
                barrier.wait(timeout=5)
                try:
                    return mutate(db, *args)["receipt"]
                except ValueError as error:
                    return str(error)

        with concurrent.futures.ThreadPoolExecutor(len(commands)) as pool:
            return list(pool.map(writer, commands))

    def test_races(self):
        commands = [(x, "lease:global", 0, 0, "acquire", lease(x)) for x in "abcdefgh"]
        self.assertEqual(self.race(commands).count("stale"), 7)
        independent = [(f"r{i}", f"lease:{i}", i, 0, "acquire", lease(f"r{i}"))
                       for i in range(1, 9)]
        self.assertEqual(len(set(self.race(independent))), 8)
        self.assertEqual(self.db.execute("SELECT count(*) FROM heads").fetchone()[0], 9)
        updates = [(x, "decision:status", 845, 0, "put", dict(policy(), ruling=x))
                   for x in ("labels", "board")]
        self.assertEqual(self.race(updates).count("stale"), 1)

    def test_expiry_recovery_and_fence(self):
        def run(name, version, op, data):
            return mutate(self.db, name, "lease:1", 1, version, op, data)
        with patch("ledger.time.time", return_value=100):
            run("first", 0, "acquire", lease("a"))
            run("skip", 1, "skip", dict(caller="b"))
            self.assertEqual(latest(self.db, "lease:1")["until"], 1000)
            with self.assertRaisesRegex(ValueError, "busy"):
                run("second", 2, "acquire", lease("b"))
        with patch("ledger.time.time", return_value=300):
            data = lease("a")
            del data["role"], data["recovery"]
            run("renew", 2, "renew", data)
            self.assertEqual(latest(self.db, "lease:1")["until"], 1200)
        with patch("ledger.time.time", return_value=1200):
            with self.assertRaisesRegex(ValueError, "expired"):
                run("late", 3, "renew", data)
            with self.assertRaisesRegex(ValueError, "busy"):
                run("second", 3, "acquire", lease("b"))
            run("second", 3, "acquire", dict(lease("b"), recovery="issue:1"))
            with self.assertRaisesRegex(ValueError, "fenced"):
                mutate(self.db, "lost", "assignment:1", 1, 0, "put", {}, ["a", 3])
            with self.assertRaisesRegex(ValueError, "owner"):
                run("stop", 4, "fail", dict(owner="a", result="done"))
            run("stop", 4, "complete", dict(owner="b", result="done"))
            run("third", 5, "acquire", lease("c"))

    def test_lost_reply_and_outage(self):
        cmd = dict(request="r", key="lease:global", issue=0, expected=0,
                   op="acquire", data=lease("a"))
        self.assertEqual(self.cli("mutate", data=cmd).returncode, 0)
        self.assertEqual(unpack(self.cli("mutate", data=cmd).stdout)["receipt"], 1)
        with self.assertRaisesRegex(ValueError, "request-conflict"):
            mutate(self.db, **dict(cmd, data=lease("b")))
        with self.assertRaises(ValueError):
            connect(self.folder, "wrong")
        file = self.folder / "ledger.sqlite"
        file.rename(self.folder / "offline")
        self.assertNotEqual(self.cli("mutate", data=cmd).returncode, 0)
        self.assertFalse(file.exists())

    def test_kill_mid_write(self):
        mutate(self.db, "a", "decision:status", 845, 0, "put", policy())
        program = """import os,sys,ledger
db=ledger.connect(ledger.Path(sys.argv[1]),sys.argv[2])
db.execute('PRAGMA cache_size=1')
with ledger.transaction(db):
    db.execute('DELETE FROM heads')
    db.execute('UPDATE events SET body=zeroblob(500000)')
    os._exit(17)"""
        result = subprocess.run([sys.executable, "-c", program, str(self.folder), self.identity],
                                cwd=Path(__file__).parent)
        self.assertEqual(result.returncode, 17)
        self.assertEqual(latest(self.db, "decision:status")["ruling"], "labels")
        self.assertEqual(self.db.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_decisions_and_pagination(self):
        mutate(self.db, "a", "decision:status", 845, 0, "put", policy())
        with self.assertRaisesRegex(ValueError, "predecessor"):
            mutate(self.db, "b", "decision:status", 845, 1, "put", policy())
        mutate(self.db, "b", "decision:status", 845, 1, "put",
               dict(policy(), previous="1", ruling="updated"))
        self.assertEqual(query(self.db, "dev", 846)["items"][0]["ruling"], "updated")
        self.assertEqual(len(query(self.db, "retro", 845, history=True)["items"]), 2)
        for i in range(6):
            key = f"key{i}"
            mutate(self.db, key, "decision:"+key, 845, 0, "put", dict(policy(), scope=key))
        page = query(self.db, "dev", 845)
        self.assertEqual(len(query(self.db, "dev", 845, after=page["next"],
                                   snapshot=page["snapshot"])["items"]), 3)
        mutate(self.db, "x", "lease:global", 0, 0, "acquire", lease("x"))
        with self.assertRaisesRegex(ValueError, "restart"):
            query(self.db, "dev", 845, after=page["next"], snapshot=page["snapshot"])
        raw = frame(page)
        for bad in (raw[:-1], raw[:45], raw.replace(b"updated", b"altered")):
            with self.assertRaises(ValueError):
                unpack(bad)

    def test_role_and_transfer(self):
        sha = "a"*40
        mutate(self.db, "start", "lease:845", 845, 0, "acquire", lease("a"))
        assignment = dict(owner="a", branch="pilot", worktree="local", pr="9",
                          sha=sha, dependencies="-", next="private")
        mutate(self.db, "dev", "assignment:845", 845, 0, "put", assignment, ["a", 1])
        handoff = dict(pr="9", sha=sha, criteria="issue:845", evidence="pr:9", target="testing")
        mutate(self.db, "qa", "handoff:845", 845, 0, "put", handoff, ["a", 1])
        lesson = dict(problem="private", evidence="ref", cause="unknown", certainty="hypothesis",
                      action="trace", result="pending", reuse="qa", prevention="test", refs="ref")
        with self.assertRaises(ValueError):
            mutate(self.db, "l", "lesson:test", 845, 0, "put", {**lesson, "class":"approved"})
        mutate(self.db, "l", "lesson:test", 845, 0, "put", {**lesson, "class":"info"})
        self.assertNotIn(b"private", frame(query(self.db, "testing", 845, sha=sha)))
        self.assertEqual(len(query(self.db, "testing", 845, sha="b"*40)["items"]), 1)
        self.assertEqual(len(query(self.db, "testing", 845, sha=sha)["items"]), 2)
        self.assertEqual(len(query(self.db, "release", 845, sha=sha)["items"]), 2)
        mutate(self.db, "end", "lease:845", 845, 1, "complete", dict(owner="a", result="ok"))
        mutate(self.db, "next", "lease:845", 845, 5, "acquire", lease("b"))
        mutate(self.db, "transfer", "assignment:845", 845, 2, "put",
               dict(assignment, owner="b"), ["b", 6])
        self.assertEqual(latest(self.db, "assignment:845")["owner"], "b")

    def test_migration_rollback(self):
        file = self.folder / "sealed.jsonl"
        raw = encode(dict(type="entity", name="old", entityType="run",
                          observations=["#845", "ñ"*8000])) + b"\n"
        file.write_bytes(raw)
        file.chmod(0o400)
        for _ in range(2):
            self.assertEqual(unpack(self.cli("import").stdout)["segments"], 3)
        mutate(self.db, "a", "decision:status", 845, 0, "put", policy())
        for _ in range(2):
            self.assertEqual(self.cli("map", "2", "decision", "1").returncode, 0)
        self.assertEqual(unpack(self.cli("verify").stdout)["unclassified"], 2)
        self.assertEqual(unpack(self.cli("find", "845", "0").stdout)["ids"], [2])
        self.assertEqual(unpack(self.cli("part", "3", "0").stdout)["next"], 6000)
        for _ in range(2):
            self.assertEqual(self.cli("restore").returncode, 0)
        self.assertEqual((self.folder / "recovered.jsonl").read_bytes(), raw)
        with self.assertRaises(ValueError):
            archive.ingest(self.db, raw*2, True)
        self.db.execute("DELETE FROM refs")
        with self.assertRaisesRegex(ValueError, "refs"):
            archive.ingest(self.db, raw, False)

    def test_checkpoint_and_restore(self):
        mutate(self.db, "a", "decision:status", 845, 0, "put", policy())
        backup = self.folder.parent / "checkpoint"
        receipt = unpack(self.cli("checkpoint", str(backup)).stdout)
        self.assertEqual(receipt["events"], 1)
        mutate(self.db, "b", "decision:status", 845, 1, "put",
               dict(policy(), previous="1", ruling="later"))
        from recovery import clone
        target = self.folder.parent / "restore"
        with contextlib.closing(connect(backup, receipt["identity"])) as db:
            restored = clone(db, backup, target)
        with contextlib.closing(connect(target, restored["identity"])) as db:
            self.assertEqual(latest(db, "decision:status")["ruling"], "labels")
        self.assertEqual(latest(self.db, "decision:status")["ruling"], "later")
        with self.assertRaises(ValueError):
            connect(target, self.identity)

    def test_replay_reviewed_manifest(self):
        file = self.folder / "sealed.jsonl"
        file.write_bytes(encode(dict(type="entity", name="old", entityType="coordination",
                                     observations=["policy", "owner", "handoff", "run"])))
        file.chmod(0o400)
        signature = unpack(self.cli("import").stdout)["sha256"]
        mutate(self.db, "start", "lease:845", 845, 0, "acquire", lease("a"))
        sha = "a"*40
        assignment = dict(owner="a", branch="pilot", worktree="local", pr="9",
                          sha=sha, dependencies="-", next="review")
        handoff = dict(pr="9", sha=sha, criteria="issue:845", evidence="pr:9", target="testing")
        changes = []
        for i, (key, data) in enumerate([("decision:status", policy()),
                                        ("assignment:845", assignment),
                                        ("handoff:845", handoff)], 2):
            changes.append(dict(segments=[i], command=dict(request=f"m{i}", key=key, issue=845,
                                expected=0, op="put", data=data, fence=["a", 1])))
        plan = dict(sha256=signature, changes=changes, historical=[1, 5],
                    heads={"assignment:845": assignment, "handoff:845": handoff,
                           "decision:status": policy(), "lease:845": {"owner":"a"}})
        manifest = self.folder / "manifest"
        manifest.write_bytes(encode(plan))
        manifest.chmod(0o600)
        for _ in range(2):
            result = unpack(self.cli("promote", str(manifest)).stdout)
            self.assertEqual(result["unclassified"], 0)
            self.assertEqual(result["checked"], 4)
        self.assertEqual(self.db.execute("SELECT count(*) FROM events").fetchone()[0], 4)
        self.assertEqual(self.cli("checkpoint", str(self.folder.parent/"copy")).returncode, 0)

    def test_client_and_concurrent_processes(self):
        from client import call
        import client
        command = dict(key="lease:global", issue=0, expected=0, op="acquire")

        def compete(name):
            return self.cli("mutate", data=dict(command, request=name, data=lease(name)))

        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            results = list(pool.map(compete, "abcd"))
        self.assertEqual(sum(r.returncode == 0 for r in results), 1)
        self.assertEqual(sum(unpack(r.stdout).get("error") == "stale" for r in results), 3)
        with patch.dict(os.environ, STORE_MEMORY_DIR=str(self.folder), STORE_MEMORY_ID=self.identity):
            raw = encode(dict(role="testing", issue=0, key="lease:global"))
            self.assertEqual(call("query", raw)["items"][0]["state"], "RUNNING")
            with patch.object(client.subprocess, "run") as run:
                run.return_value.stdout = frame({"items":[]})[:-2]
                with self.assertRaises(ValueError):
                    call("query", raw)

    def test_blocked_and_redaction(self):
        mutate(self.db, "start", "lease:845", 845, 0, "acquire", lease("a"))
        data = dict(owner="a", cause="dependency", pending="PO", returnWhen="review", next="read")
        mutate(self.db, "block", "block:845", 845, 0, "put", data, ["a", 1])
        self.assertEqual(query(self.db, "blocked", 845)["items"][1]["pending"], "PO")
        with self.assertRaisesRegex(ValueError, "redact"):
            mutate(self.db, "secret", "block:845", 845, 2, "put",
                   dict(data, cause="password=synthetic"), ["a", 1])

    def test_pending_withdrawal_and_direct_lookup(self):
        mutate(self.db, "a", "decision:status", 845, 0, "put", dict(policy(), state="pending"))
        mutate(self.db, "b", "decision:status", 845, 1, "put", dict(policy(), previous="1"))
        mutate(self.db, "c", "decision:status", 845, 2, "put",
               dict(policy(), state="withdrawn", previous="2"))
        self.assertEqual(query(self.db, "dev", 846, key="decision:status")["items"][0]["state"],
                         "withdrawn")
        self.assertEqual(len(query(self.db, "retro", 846, history=True)["items"]), 3)
        with self.assertRaises(ValueError):
            query(self.db, "testing", 845, history=True, sha="a"*40)
        with self.assertRaises(ValueError):
            mutate(self.db, "d", "lease:0845", 845, 0, "acquire", lease("d"))
