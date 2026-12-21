"""Print aggregates only. Run against a private sealed copy."""
import collections
import json
import re
import sys
from pathlib import Path
from ledger import private
from archive import parse

file = Path(sys.argv[1])
private(file)
raw = file.read_bytes()
print(len(raw), parse(raw)[2])
entities = [json.loads(line) for line in raw.splitlines() if json.loads(line)["type"] == "entity"]
for obj in sorted(entities, key=lambda x: -len(str(x))):
    observations = obj["observations"]
    size = lambda values: sum(len(v.encode()) for v in values)
    if size(observations) < 50000 and "Registro global" not in obj["name"]:
        continue
    dates = collections.Counter()
    ids = collections.Counter()
    for value in observations:
        day = re.search(r"2026-\d\d-\d\d", value)
        dates[day[0] if day else "?"] += len(value.encode())
        if value.startswith("RUN|"):
            ids[value.split("|")[1]] += 1
    print(obj["name"], len(observations), size(observations),
          "exact repeats", len(observations)-len(set(observations)),
          "first date proxy Dec12/13", dates["2026-12-12"], dates["2026-12-13"],
          "repeated RUN fields", sum(v>1 for v in ids.values()))
