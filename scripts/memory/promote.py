"""Replay a reviewed, snapshot-bound migration plan. Offline only."""
import json
from pathlib import Path

from archive import admin
from ledger import latest, mutate, private, require
from recovery import audit


def apply(db, folder, plan):
    stats = admin(db, folder, "verify", [])
    require(stats["sha256"] == plan["sha256"], "snapshot")
    for item in plan["changes"]:
        command = item["command"]
        kind = command["key"].split(":")[0]
        require(item["segments"] and kind != "lease", "no-live-leases")
        for segment in item["segments"]:
            require(db.execute("SELECT 1 FROM segments WHERE id=?", (segment,)).fetchone())
        result = mutate(db, **command)
        for segment in item["segments"]:
            admin(db, folder, "map", [segment, kind, result["receipt"]])
    for segment in plan["historical"]:
        admin(db, folder, "map", [segment, "historical", "-"])
    for key, expected in plan["heads"].items():
        current = latest(db, key)
        require(current and all(current.get(k) == v for k,v in expected.items()), "head")
    audit(db)
    stats = admin(db, folder, "verify", [])
    stats["checked"] = len(plan["heads"])
    return stats


def load(db, folder, name):
    file = Path(name)
    private(file)
    return apply(db, folder, json.loads(file.read_bytes()))
