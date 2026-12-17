"""Six months of synthetic run history. Report only verified CLI responses."""
import contextlib
import os
from pathlib import Path
import statistics
import subprocess
import sys
import tempfile
import time

from ledger import connect, encode, init, mutate, unpack
from test_ledger import lease, policy


def measure(folder, identity):
    times, sizes = [], []
    for _ in range(20):
        start = time.perf_counter()
        raw = subprocess.check_output([sys.executable, str(Path(__file__).with_name("client.py")),
                                       "query"], input=encode(dict(issue=845, role="dev")),
                                      env=dict(os.environ, STORE_MEMORY_DIR=str(folder),
                                               STORE_MEMORY_ID=identity))
        data = unpack(raw)
        times.append((time.perf_counter()-start)*1000)
        assert data["next"] is None and {x["key"] for x in data["items"]} == {
            "decision:status", "assignment:845", "lease:845", "lease:global"}
        sizes.append(len(raw))
    print("20/20 complete, max bytes", max(sizes), "median ms", round(statistics.median(times), 2),
          "db bytes", (folder / "ledger.sqlite").stat().st_size)


def main():
    with tempfile.TemporaryDirectory() as temp:
        folder = Path(temp).resolve() / "pilot"
        identity = init(folder)
        with contextlib.closing(connect(folder, identity)) as db:
            mutate(db, "policy", "decision:status", 845, 0, "put", policy())
            mutate(db, "owner", "lease:845", 845, 0, "acquire", lease("pilot"))
            mutate(db, "work", "assignment:845", 845, 0, "put",
                   dict(owner="pilot", branch="codex/memory-v2", worktree="pilot", pr="-",
                        sha="-", dependencies="-", next="review"), ["pilot", 2])
            version = 0
            for i in range(180*24):
                owner = f"run-{i}"
                version = mutate(db, owner, "lease:global", 0, version,
                                 "acquire", lease(owner))["receipt"]
                version = mutate(db, "end-"+owner, "lease:global", 0, version, "complete",
                                 dict(owner=owner, result="verified"))["receipt"]
                if i in (0, 180*24-1):
                    measure(folder, identity)
            assert db.execute("SELECT count(*) FROM events").fetchone()[0] == 8643


if __name__ == "__main__":
    main()
