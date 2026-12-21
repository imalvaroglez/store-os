import json
from unittest import TestCase

from semantic import classify


class Semantic(TestCase):
    def test_unknowns_and_contradictions_survive(self):
        raw = json.dumps(dict(type="entity", name="work", entityType="coordination",
                              observations=["???", "RUN|dev|run-1|COMPLETED|one",
                                            "RUN|dev|run-1|COMPLETED|two",
                                            "handoff #1 PR #2 " + "a"*40,
                                            "asignación #3", "RUN|dev|run-2|RUNNING"])).encode()
        facts = dict(issues=[[1,"open",False,["status:testing"],"date"],
                             [2,"open",True,[],"date"], [3,"closed",False,["status:done"],"date"]],
                     prs=[[2,"a"*40,["Refs #1"]]], comments=[["1",4,["a"*40]]], decisions={})
        rows = classify(raw, facts)
        self.assertEqual([r["kind"] for r in rows],
                         ["entity","unknown","run-conflict","run-conflict","handoff-current",
                          "assignment-history","run-open"])
        facts["prs"][0][1] = "b"*40
        self.assertEqual(classify(raw, facts)[4]["kind"], "handoff-check")

    def test_coverage_and_conflict(self):
        import contextlib
        from pathlib import Path
        import tempfile
        from archive import admin, ingest
        from ledger import connect, digest, encode, init, query
        from semantic import analyze, coverage, page, reconcile_handoffs
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp).resolve()/"demo"
            identity = init(folder)
            with contextlib.closing(connect(folder, identity)) as db:
                raw = encode(dict(type="entity", name="unknown", entityType="legacy",
                                  observations=["unparsed"]*11))
                file = folder/"sealed.jsonl"
                file.write_bytes(raw)
                file.chmod(0o400)
                ingest(db, raw, True)
                facts = dict(snapshot=digest(raw), issues=[[1,"open",False,["status:testing"],"date"],
                             [2,"open",True,[],"date"]], prs=[[2,"a"*40,["Refs #1"]]],
                             comments=[["1",4,["a"*40]]], decisions={})
                file = folder/"facts"
                file.write_bytes(encode(facts))
                file.chmod(0o600)
                self.assertEqual(analyze(db, folder, file), analyze(db, folder, file))
                self.assertEqual(page(db, "unknown", 0)["next"], 9)
                self.assertEqual(coverage(db, folder, file)["gaps"]["ledger-testing"], 1)
                for _ in range(2):
                    self.assertEqual(reconcile_handoffs(db, folder, file)["checked"], 1)
                self.assertEqual(coverage(db, folder, file)["gaps"], {})
                self.assertEqual(query(db, "testing", 1, sha="a"*40)["items"][0]["pr"], "2")
                admin(db, folder, "map", [2, "historical", "-"])
                self.assertEqual(coverage(db, folder, file)["gaps"]["unverified-exclusion"], 1)
                file.write_bytes(encode(dict(facts, comments=[])))
                with self.assertRaises(ValueError):
                    analyze(db, folder, file)
