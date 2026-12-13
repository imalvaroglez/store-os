import concurrent.futures
import contextlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from ledger import connect, encode, init, unpack
from test_ledger import lease, policy


class Adoption(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.folder = self.root / "primary"
        self.identity = init(self.folder)
        self.env = dict(os.environ, STORE_MEMORY_DIR=str(self.folder), STORE_MEMORY_ID=self.identity)
        self.addCleanup(self.verify)

    def verify(self):
        with contextlib.closing(connect(self.folder, self.identity)) as db:
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def invoke(self, cmd, data, now=100, env=None):
        # Real process and database, deterministic clock for expiry boundaries.
        code = """import sys,ledger
ledger.time.time=lambda: int(sys.argv.pop())
try: sys.stdout.buffer.write(ledger.frame(ledger.main()))
except ValueError as e: sys.stdout.buffer.write(ledger.frame(dict(error=str(e))))"""
        result = subprocess.run([sys.executable, "-c", code, cmd, str(now)],
                                cwd=Path(__file__).parent, input=encode(data), env=env or self.env,
                                check=True, capture_output=True)
        return unpack(result.stdout)

    def acquire(self, n, scopes, owner=None, expected=0, recovery="-"):
        owner = owner or f"run{n}"
        return dict(request=owner, issue=n, key=f"lease:{n}", expected=expected,
                    op="acquire", data=dict(lease(owner), resources=scopes, recovery=recovery))

    def race(self, requests):
        with concurrent.futures.ThreadPoolExecutor(len(requests)) as pool:
            return list(pool.map(lambda x: self.invoke("mutate", x), requests))

    def test_independent_resources(self):
        commands = [self.acquire(n, [f"branch:codex/issue-{n}"]) for n in range(1, 5)]
        self.assertEqual(len({r["receipt"] for r in self.race(commands)}), 4)
        shared = [self.acquire(n, ["integration:main"]) for n in (5, 6)]
        results = self.race(shared)
        self.assertEqual(sum(r.get("error") == "resource-busy" for r in results), 1)
        self.assertEqual(sum("receipt" in r for r in results), 1)
        self.assertIn("receipt", self.invoke("mutate", self.acquire(7, ["reconcile:projects"])))
        for bad in ("branch:../main", "file:relative", "integration:other"):
            self.assertIn("error", self.invoke("mutate", self.acquire(8, [bad])))

    def test_external_flight_and_expiry(self):
        def step(req, seq, op, data, now):
            return self.invoke("mutate", dict(key="lease:1", issue=1, expected=seq,
                                               request=req, op=op, data=data), now)
        start = self.acquire(1, ["integration:main"])
        self.assertEqual(self.invoke("mutate", start)["receipt"], 1)
        self.assertEqual(step("send", 1, "dispatch", dict(owner="run1", operation="pr-8"), 101)["receipt"], 2)
        other = self.acquire(2, ["integration:main"], recovery="pr:8")
        self.assertEqual(self.invoke("mutate", other, 1001)["error"], "in-flight")
        self.assertEqual(self.invoke("mutate", self.acquire(1, [], "new", 2, "pr:8"), 1001)["error"], "in-flight")
        self.assertIn("receipt", self.invoke("mutate", self.acquire(3, []), 1001))
        resolved = step("check", 2, "settle", dict(operation="pr-8", evidence="pr:8", outcome="confirmed"), 1002)
        self.assertEqual(resolved["receipt"], 4)
        self.assertEqual(self.invoke("mutate", other, 1003)["receipt"], 5)
        self.assertEqual(step("late", 4, "complete", dict(owner="run1", result="ok"), 1004)["error"], "expired")
        new = self.acquire(1, [], "new", 4, "pr:8")
        self.assertEqual(self.invoke("mutate", new, 1004)["receipt"], 6)
        self.assertEqual(self.invoke("mutate", new, 1005)["receipt"], 6)
        self.assertEqual(step("old", 6, "complete", dict(owner="run1", result="ok"), 1006)["error"], "owner")

    def test_bound_testing(self):
        command = dict(key="decision:status", issue=845, expected=0, request="decision",
                       op="put", data=dict(policy(), ruling="private", restrictions="private",
                                          source="private"))
        self.assertIn("receipt", self.invoke("mutate", command))
        for role in ("retro", "testing"):
            request = dict(role=role, issue=845, sha="a"*40)
            result = subprocess.run([sys.executable, "testing.py"], cwd=Path(__file__).parent,
                                    input=encode(request), capture_output=True, env=self.env)
            self.assertEqual(result.returncode == 0, role == "testing")
            self.assertNotIn(b"private", result.stdout)

    def test_cutover_and_recovery_with_post_cut_events(self):
        from archive import ingest, restore
        from recovery import clone, recover
        from routes import ROLES, prepare, transition
        raw = b'{"name":"old","entityType":"policy","type":"entity","observations":["prior"]}\n'
        file = self.folder/"sealed.jsonl"
        file.write_bytes(raw)
        file.chmod(0o400)
        with contextlib.closing(connect(self.folder, self.identity)) as db:
            self.assertEqual(ingest(db, raw, True), ingest(db, raw, True))
            baseline = self.root/"base"
            receipt = clone(db, self.folder, baseline)
            active = prepare(self.folder, self.identity)
        # Only synthetic launcher profiles. Scheduling is outside the adapter.
        self.assertEqual(len(active["consumers"]), 6)
        schedules = {name: f"unchanged-{i}" for i,name in enumerate(ROLES)}
        output = transition(dict.fromkeys(["codex","zcode"], "store-os-memory-mcp"), schedules, active)
        self.assertNotIn("mcp", json.dumps(output))
        self.assertEqual(output["clients"]["codex"], output["clients"]["zcode"])
        self.assertEqual(schedules, {k: v["schedule"] for k,v in output["schedules"].items()})
        sha = "a"*40
        cmd = dict(key="decision:status", issue=845, expected=0, request="post",
                   op="put", data=policy())
        self.assertEqual(self.invoke("mutate", cmd)["receipt"], 1)
        cmd2 = dict(cmd, expected=1, request="post2", data=dict(policy(), previous="1", ruling="changed"))
        self.assertEqual(self.invoke("mutate", cmd2)["receipt"], 2)
        self.assertIn("receipt", self.invoke("mutate", self.acquire(845, ["integration:main"])))
        with self.assertRaisesRegex(ValueError, "drain"):
            recover(baseline, receipt["identity"], self.folder, self.identity, self.root/"blocked")
        self.invoke("mutate", dict(key="lease:845", issue=845, expected=3, request="finish",
                                   op="complete", data=dict(owner="run845", result="verified")))
        dest = self.root/"rollback"
        result = recover(baseline, receipt["identity"], self.folder, self.identity, dest)
        self.assertEqual(result["delta"], 4)
        self.assertNotEqual(result["identity"], self.identity)
        with contextlib.closing(connect(dest, result["identity"])) as db:
            self.assertEqual(restore(db, file.read_bytes()), raw)
            restored = prepare(dest, result["identity"])
        self.assertEqual(self.invoke("mutate", cmd2, env=dict(self.env, STORE_MEMORY_DIR=str(dest),
                         STORE_MEMORY_ID=result["identity"]))["receipt"], 2)
        for i, profile in enumerate((active, restored)):
            config = self.root/f"profile{i}"
            config.write_bytes(encode(profile))
            config.chmod(0o600)
            for name, role in ROLES.items():
                req = dict(issue=845)
                if role in ("testing", "release"):
                    req["sha"] = sha
                p = subprocess.run([sys.executable, str(Path(__file__).with_name("routes.py").resolve()),
                                    str(config), name], cwd=self.root, input=encode(req),
                                   capture_output=True, check=True)
                items = unpack(p.stdout)["items"]
                self.assertEqual(items[0]["seq"], 2)
                if role == "testing":
                    self.assertNotIn(b"changed", p.stdout)
                else:
                    self.assertEqual(items[0]["ruling"], "changed")

    def test_process_update_cas_and_path_aliases(self):
        start = self.acquire(4, [f"file:{self.root}/shared", "branch:codex/one"])
        self.assertEqual(self.invoke("mutate", start)["receipt"], 1)
        for path in (f"file:{self.root}/SHARED", "branch:Codex/one"):
            self.assertEqual(self.invoke("mutate", self.acquire(5, [path]))["error"], "resource-busy")
        requests = [dict(key="lease:4", issue=4, expected=1, request=f"skip-{n}",
                         op="skip", data=dict(caller=f"caller-{n}")) for n in range(6)]
        results = self.race(requests)
        self.assertEqual(sum(r.get("error") == "stale" for r in results), 5)
        seq = 2
        for req, result in zip(requests, results):
            if "error" in result:
                seq = self.invoke("mutate", dict(req, expected=seq))["receipt"]
        item = self.invoke("query", dict(role="dev", issue=4))["items"][0]
        self.assertEqual((item["skipped"], item["until"]), (6, 1000))

    def test_external_effect_is_not_cancelled(self):
        import threading
        waiting = threading.Event()
        release = threading.Event()

        def external():
            waiting.set()
            if release.wait(5):
                (self.root/"remote-receipt").write_text("accepted")

        start = self.acquire(7, ["reconcile:projects"])
        self.invoke("mutate", start)
        dispatch = dict(key="lease:7", issue=7, expected=1, request="dispatch",
                        op="dispatch", data=dict(owner="run7", operation="sync"))
        self.invoke("mutate", dispatch)
        with concurrent.futures.ThreadPoolExecutor(1) as worker:
            future = worker.submit(external)
            self.assertTrue(waiting.wait(2))
            next_run = self.acquire(8, ["reconcile:projects"], recovery="verified")
            self.assertEqual(self.invoke("mutate", next_run, 1100)["error"], "in-flight")
            release.set()
            future.result()
        self.assertEqual((self.root/"remote-receipt").read_text(), "accepted")
        self.assertEqual(self.invoke("mutate", next_run, 1101)["error"], "in-flight")
