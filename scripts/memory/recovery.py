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
