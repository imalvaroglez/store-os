"""Offline checkpoint and recovery drill. Never replace an operating file."""
import contextlib
import os
from pathlib import Path
import sqlite3
import uuid

from archive import ingest
from ledger import digest, private, require


def audit(db):
    require(db.execute("PRAGMA integrity_check").fetchone()[0] == "ok" and
            not db.execute("PRAGMA foreign_key_check").fetchall(), "integrity")
    require(not db.execute("""SELECT key,max(seq) FROM events GROUP BY key
                            EXCEPT SELECT key,seq FROM heads""").fetchall(), "heads")
    require(not db.execute("""SELECT h.key FROM heads h JOIN events e USING(seq)
                            WHERE h.key!=e.key""").fetchall(), "heads")
    return db.execute("SELECT count(*) FROM events").fetchone()[0]


def clone(db, folder, destination):
    target = Path(destination)
    target.mkdir(mode=0o700)
    private(target)
    file = target / "ledger.sqlite"
    file.touch(mode=0o600, exist_ok=False)
    with contextlib.closing(sqlite3.connect(file)) as copy:
        db.backup(copy)
        identity = uuid.uuid4().hex
        copy.execute("UPDATE identity SET id=?", (identity,))
        copy.commit()
        count = audit(copy)
        if copy.execute("SELECT 1 FROM source").fetchone():
            source = folder / "sealed.jsonl"
            private(source)
            raw = source.read_bytes()
            ingest(copy, raw, False)
            sealed = target / "sealed.jsonl"
            with sealed.open("xb") as out:
                out.write(raw)
                out.flush()
                os.fsync(out.fileno())
            sealed.chmod(0o400)
            require(digest(sealed.read_bytes()) == digest(raw))
        return dict(identity=identity, events=count, checksum=digest(file.read_bytes()))


def recover(baseline, base_id, final, final_id, destination):
    """Offline rollback into a NEW directory. Require both verified checkpoints."""
    from ledger import connect, transaction
    with contextlib.closing(connect(baseline, base_id)) as base, \
            contextlib.closing(connect(final, final_id)) as tail:
        start = audit(base)
        end = audit(tail)
        require(start <= end and not tail.execute("""SELECT 1 FROM events JOIN heads USING(seq)
                WHERE kind='lease' AND json_extract(body,'$.state')='RUNNING'""").fetchone(), "drain")
        for db in (base, tail):
            require(db.execute("SELECT coalesce(max(seq),0) FROM events").fetchone()[0]
                    == audit(db), "gap")
        for table in ("source", "segments", "refs", "analysis"):
            require(base.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall() ==
                    tail.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall(), "origin")
        if tail.execute("SELECT 1 FROM source").fetchone():
            file = final / "sealed.jsonl"
            private(file)
            ingest(tail, file.read_bytes(), False)
        require(base.execute("SELECT * FROM events ORDER BY seq").fetchall() ==
                tail.execute("SELECT * FROM events WHERE seq<=? ORDER BY seq", (start,)).fetchall(),
                "divergence")
        result = clone(base, baseline, destination)
        with contextlib.closing(connect(destination, result["identity"])) as rebuilt:
            with transaction(rebuilt):
                rebuilt.executemany("INSERT INTO events VALUES(?,?,?,?,?,?,?,?)",
                                    tail.execute("SELECT * FROM events WHERE seq>? ORDER BY seq", (start,)))
                for table in ("heads", "claims", "runs", "stories", "mapping"):
                    rebuilt.execute(f"DELETE FROM {table}")
                    rows = tail.execute(f"SELECT * FROM {table} ORDER BY rowid")
                    marks = ",".join("?" for _ in rows.description)
                    rebuilt.executemany(f"INSERT INTO {table} VALUES({marks})", rows)
                for table in ("events", "heads", "claims", "runs", "stories", "mapping"):
                    sql = f"SELECT * FROM {table} ORDER BY rowid"
                    require(rebuilt.execute(sql).fetchall() == tail.execute(sql).fetchall(), "delta")
                require(audit(rebuilt) == end, "verify")
        result.update(events=end, delta=end-start, checksum=digest((destination/"ledger.sqlite").read_bytes()))
        return result
