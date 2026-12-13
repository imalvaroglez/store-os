"""Claim only physical resources changed by an operation."""
from pathlib import Path
import re
import unicodedata


def canonical(value):
    kind, sep, name = value.partition(":")
    if sep and kind in ("file", "worktree"):
        path = Path(name)
        if path.is_absolute() and path.resolve() == path and str(path) == name:
            if kind == "file" and path.exists() and path.stat().st_nlink != 1:
                raise ValueError("alias")
            return kind + ":" + unicodedata.normalize("NFC", name).casefold()
    if kind == "branch" and re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9_./-]*", name):
        if not any(x in name for x in ("..", "//", "/.")) and not name.endswith(("/", ".")):
            return value.casefold()
    if value in ("integration:main", "reconcile:projects"):
        return value
    raise ValueError("resource")


def claim(db, key, resources, recovery, now, latest):
    if not isinstance(resources, list):
        raise ValueError("resources")
    names = sorted(set(canonical(r) for r in resources))
    db.execute("DELETE FROM claims WHERE key=?", (key,))
    for resource in names:
        row = db.execute("SELECT key FROM claims WHERE resource=?", (resource,)).fetchone()
        if row:
            holder = latest(db, row[0])
            if holder["state"] == "RUNNING":
                if holder.get("flight"):
                    raise ValueError("in-flight")
                if holder["until"] > now or recovery == "-":
                    raise ValueError("resource-busy")
        db.execute("INSERT OR REPLACE INTO claims VALUES(?,?)", (resource, key))
