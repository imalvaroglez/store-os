"""Offline import. The sealed original is the lossless historical payload."""
import base64
import collections
import json
import re
from ledger import digest, private, require, transaction


def parse(raw):
    lines = raw.splitlines(keepends=True)
    require(lines)
    segments, refs = [], []
    offset = 0
    names = collections.Counter()
    edges = []
    observations = 0
    for number, line in enumerate(lines, 1):
        obj = json.loads(line)
        kind = obj["type"]
        if kind == "entity":
            names[obj["name"]] += 1
            require(isinstance(obj["entityType"], str) and isinstance(obj["observations"], list))
            parts = [obj["name"], *obj["observations"]]
            observations += len(parts)-1
        else:
            require(kind == "relation")
            edges.append((obj["from"], obj["to"]))
            parts = [obj["from"]+" "+obj["relationType"]+" "+obj["to"]]
        for i, value in enumerate(parts):
            index = len(segments)+1
            segments.append((index, number, i, offset, len(line),
                             "observation" if i else kind, digest(value.encode())))
            refs.extend((int(issue), index) for issue in
                        sorted(set(re.findall(r"#([1-9][0-9]{0,8})\b", value))))
        offset += len(line)
    stats = dict(lines=len(lines), entities=sum(names.values()), relations=len(edges),
                 observations=observations, segments=len(segments), refs=len(refs),
                 duplicates=sum(names.values())-len(names),
                 dangling=sum(a not in names or b not in names for a,b in edges))
    return segments, refs, stats


def ingest(db, raw, write):
    segments, refs, stats = parse(raw)
    signature = (digest(raw), len(raw))
    with transaction(db, write):
        if write and not db.execute("SELECT 1 FROM source").fetchone():
            db.execute("INSERT INTO source VALUES(?,?)", signature)
            db.executemany("INSERT INTO segments VALUES(?,?,?,?,?,?,?)", segments)
            db.executemany("INSERT INTO refs VALUES(?,?)", refs)
        require(list(map(tuple, db.execute("SELECT * FROM source"))) == [signature], "source")
        require(list(map(tuple, db.execute("SELECT * FROM segments ORDER BY id"))) == segments,
                "segments")
        require(sorted(map(tuple, db.execute("SELECT * FROM refs"))) == sorted(refs), "refs")
        require(db.execute("PRAGMA integrity_check").fetchone()[0] == "ok" and
                not db.execute("PRAGMA foreign_key_check").fetchall(), "integrity")
        stats["unclassified"] = db.execute("""SELECT count(*) FROM segments s
            LEFT JOIN mapping m ON m.segment=s.id WHERE m.segment IS NULL""").fetchone()[0]
        stats["sha256"] = signature[0]
        stats["bytes"] = signature[1]
        return stats


def restore(db, raw):
    ingest(db, raw, False)
    result = b"".join(raw[offset:offset+size] for offset, size in
                      db.execute("SELECT offset,size FROM segments WHERE part=0 ORDER BY line"))
    require(result == raw, "restore")
    return result


def admin(db, folder, command, args):
    if command == "map":
        segment, disposition, event = args
        require(disposition in ("historical", "decision", "assignment", "lease",
                                "handoff", "lesson", "block"))
        target = None if event == "-" else int(event)
        with transaction(db):
            if disposition == "historical":
                require(target is None)
            else:
                require(db.execute("SELECT 1 FROM events WHERE seq=? AND kind=?",
                                   (target, disposition)).fetchone(), "target")
            row = (int(segment), target, disposition)
            db.execute("INSERT OR IGNORE INTO mapping VALUES(?,?,?)", row)
            require(tuple(db.execute("SELECT * FROM mapping WHERE segment=?", row[:1]).fetchone())
                    == row, "mapping-conflict")
        return dict(segment=int(segment))
    if command == "find":
        issue, after = map(int, args)
        rows = db.execute("""SELECT segment FROM refs WHERE issue=? AND segment>?
                             ORDER BY segment LIMIT 101""", (issue, after)).fetchall()
        return dict(ids=[r[0] for r in rows[:100]], next=rows[99][0] if len(rows)>100 else None)
    file = folder / "sealed.jsonl"
    private(file)
    require(file.stat().st_nlink == 1 and not file.stat().st_mode & 0o222)
    raw = file.read_bytes()
    if command in ("import", "verify"):
        return ingest(db, raw, command == "import")
    if command == "restore":
        restored = restore(db, raw)
        destination = folder / "recovered.jsonl"
        if not destination.exists():
            with destination.open("xb") as out:
                out.write(restored)
        private(destination)
        require(destination.read_bytes() == raw, "existing-restore")
        return dict(sha256=digest(raw))
    require(command == "part")
    segment, start = map(int, args)
    require(db.execute("SELECT 1 FROM source WHERE hash=?", (digest(raw),)).fetchone())
    offset, size, i = db.execute("SELECT offset,size,part FROM segments WHERE id=?",
                                 (segment,)).fetchone()
    line = raw[offset:offset+size]
    obj = json.loads(line)
    data = obj["observations"][i-1].encode() if i else line
    require(0 <= start <= len(data))
    return dict(base64=base64.b64encode(data[start:start+6000]).decode(),
                next=start+6000 if start+6000 < len(data) else None, sha256=digest(data))
