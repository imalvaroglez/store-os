"""Local Store OS memory pilot. One trusted host, one provisioned database."""
import contextlib
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
import uuid

from resources import claim


def encode(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False,
                      separators=(",", ":")).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def require(condition, reason="invalid"):
    if not condition:
        raise ValueError(reason)


def frame(value):
    body = encode(value)
    require(len(body) <= 12000, "oversize")
    return encode(dict(data=value, bytes=len(body), sha256=digest(body))) + b"\n"


def unpack(raw):
    packet = json.loads(raw)
    require(frame(packet["data"]) == raw, "incomplete")
    return packet["data"]


SCHEMA = """
CREATE TABLE identity(id TEXT PRIMARY KEY);
CREATE TABLE events(
 seq INTEGER PRIMARY KEY, request TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL,
 key TEXT NOT NULL, issue INTEGER NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL,
 body TEXT NOT NULL);
CREATE INDEX history ON events(key,seq);
CREATE INDEX by_issue ON events(issue,kind,seq);
CREATE TABLE claims(resource TEXT PRIMARY KEY, key TEXT NOT NULL);
CREATE INDEX claims_key ON claims(key);
CREATE TABLE runs(owner TEXT PRIMARY KEY, seq INTEGER REFERENCES events);
CREATE TABLE stories(issue INTEGER, seq INTEGER REFERENCES events, PRIMARY KEY(issue,seq));
CREATE TABLE heads(key TEXT PRIMARY KEY, seq INTEGER UNIQUE REFERENCES events);
CREATE TABLE source(hash TEXT PRIMARY KEY, size INTEGER NOT NULL);
CREATE TABLE segments(
 id INTEGER PRIMARY KEY, line INTEGER, part INTEGER, offset INTEGER, size INTEGER,
 kind TEXT, hash TEXT, UNIQUE(line,part));
CREATE TABLE refs(issue INTEGER, segment INTEGER REFERENCES segments,
 PRIMARY KEY(issue,segment));
CREATE TABLE analysis(segment INTEGER PRIMARY KEY REFERENCES segments,
 facts TEXT, kind TEXT, body TEXT);
CREATE INDEX analysis_kind ON analysis(kind,segment);
CREATE TABLE mapping(segment INTEGER PRIMARY KEY REFERENCES segments,
 event INTEGER REFERENCES events, disposition TEXT NOT NULL);
"""


def private(path):
    require(path.is_absolute() and path.resolve() == path and
            path.stat().st_uid == os.getuid() and not path.stat().st_mode & 0o077,
            "private-path-required")


def init(folder):
    folder.mkdir(mode=0o700)
    private(folder)
    file = folder / "ledger.sqlite"
    file.touch(mode=0o600, exist_ok=False)
    identity = uuid.uuid4().hex
    with contextlib.closing(sqlite3.connect(file)) as db:
        db.executescript(SCHEMA)
        db.execute("INSERT INTO identity VALUES(?)", (identity,))
        db.commit()
    return identity


def connect(folder, identity):
    file = folder / "ledger.sqlite"
    private(folder)
    private(file)
    require(file.stat().st_nlink == 1)
    db = sqlite3.connect(file.as_uri() + "?mode=rw", uri=True, timeout=2,
                         isolation_level=None)
    db.row_factory = sqlite3.Row
    try:
        require(db.execute("SELECT id FROM identity").fetchone()[0] == identity,
                "wrong-database")
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA synchronous=FULL")
        require(db.execute("PRAGMA journal_mode").fetchone()[0] == "delete")
        return db
    except Exception:
        db.close()
        raise


@contextlib.contextmanager
def transaction(db, write=True):
    db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
    try:
        yield
        db.commit()
    except BaseException:
        db.rollback()
        raise


def record(row):
    return dict(seq=row["seq"], key=row["key"], issue=row["issue"],
                at=row["at"], **json.loads(row["body"]))


def latest(db, key):
    row = db.execute("SELECT e.* FROM heads h JOIN events e USING(seq) WHERE h.key=?",
                     (key,)).fetchone()
    return record(row) if row else None


def token(s):
    require(isinstance(s, str) and re.fullmatch("[a-z0-9][a-z0-9._-]{0,79}", s))
    return s


def fields(data, names):
    require(set(data) == set(names.split()))
    require(all(isinstance(v, str) and v.strip() for v in data.values()))


def validate(data):
    require(isinstance(data, dict) and len(encode(data)) <= 1800)
    require(not re.search(rb"(?i)bearer |gh[pousr]_|github_pat_|-----BEGIN|AIza|"
                          rb"password[=:]|[\w.+-]+@(?![a-f0-9]{40}\b)[\w.-]+", encode(data)), "redact")


def candidate(data):
    require(re.fullmatch("[0-9a-f]{40}", data["sha"]) and
            re.fullmatch("[1-9][0-9]*", data["pr"]))


def change(kind, op, data, old, now, issue, key):
    validate(data)
    if kind == "lease":
        if op == "acquire":
            fields({k: v for k,v in data.items() if k != "resources"},
                   "owner role branch worktree pr sha activity progress recovery")
            token(data["owner"])
            require(len(encode(data)) <= 1200)
            if old:
                require(old["owner"] != data["owner"], "reuse")
                if old["state"] == "RUNNING":
                    require(old["until"] <= now and data["recovery"] != "-", "busy")
            return dict(data, start=now, heartbeat=now, until=now+900,
                        state="RUNNING", skipped=0)
        require(old and old["state"] == "RUNNING", "expired")
        result = {k: v for k, v in old.items() if k not in ("seq", "key", "issue", "at")}
        if op == "settle":
            fields(data, "operation evidence outcome")
            require(old.get("flight") == data["operation"] and data["evidence"] != "-"
                    and data["outcome"] in ("confirmed", "not-applied"), "unresolved")
            del result["flight"]
            return dict(result, resolution=data)
        require(old["until"] > now, "expired")
        if op == "skip":
            fields(data, "caller")
            require(token(data["caller"]) != old["owner"])
            return dict(result, skipped=old["skipped"]+1, lastSkip=data["caller"])
        require(data.get("owner") == old["owner"], "owner")
        if op == "renew":
            fields(data, "owner activity progress branch worktree pr sha")
            result.update(data)
            require(len(encode(result)) <= 1550)
            return dict(result, heartbeat=now, until=now+900)
        require(not old.get("flight"), "in-flight")
        if op == "dispatch":
            fields(data, "owner operation")
            result.pop("resolution", None)
            return dict(result, flight=token(data["operation"]))
        require(op in ("complete", "fail"))
        fields(data, "owner result")
        return dict(result, state="COMPLETED" if op == "complete" else "FAILED",
                    end=now, until=now, result=data["result"])
    require(op == "put")
    if kind == "decision":
        fields(data, "date scope ruling source stories restrictions state previous")
        datetime.date.fromisoformat(data["date"])
        require(data["state"] in ("pending", "current", "withdrawn"))
        require(data["source"] != "-")
        require(data["previous"] == (str(old["seq"]) if old else "-"), "predecessor")
        require(re.fullmatch("[1-9][0-9]{0,8}(,[1-9][0-9]{0,8})*|global", data["stories"]))
        require((issue == 0 and data["stories"] == "global") or
                str(issue) in data["stories"].split(","))
        require(token(data["scope"]) == key.split(":")[1])
        if old:
            require(data["date"] >= old["date"] and data["state"] != "pending")
            require(data["stories"] == old["stories"], "scope-change")
    elif kind == "lesson":
        fields(data, "problem evidence cause certainty action result reuse prevention refs class")
        require(data["certainty"] in ("hypothesis", "proven"))
        require(data["class"] in ("info", "approved", "preventive"))
        require(data["class"] != "approved" or
                (data["certainty"] == "proven" and data["refs"] != "-"))
        require(not old, "immutable")
    elif kind == "block":
        fields(data, "cause owner pending returnWhen next")
    elif kind == "handoff":
        fields(data, "pr sha criteria evidence target")
        candidate(data)
        require(data["target"] in ("testing", "release", "dev", "closed"))
        require(data["criteria"].split("#")[0] == f"issue:{issue}")
        require(data["evidence"].split("#")[0] == "pr:"+data["pr"])
        for name in ("criteria", "evidence"):
            require(re.fullmatch(r"(issue|pr):[1-9][0-9]*(#(issuecomment-|pullrequestreview-)\d+)?",
                                 data[name]))
    elif kind == "assignment":
        fields(data, "owner branch worktree pr sha dependencies next")
    else:
        raise ValueError("kind")
    return data


def mutate(db, request, key, issue, expected, op, data, fence=None):
    token(request)
    kind, name = key.split(":")
    token(name)
    require(type(issue) is int and 0 <= issue < 10**10 and type(expected) is int)
    require(isinstance(op, str) and isinstance(key, str))
    if kind == "lease":
        require(name == (str(issue) if issue else "global"))
    if kind in ("assignment", "handoff", "block"):
        require(issue and name == str(issue))
    fp = digest(encode([key, issue, expected, op, data, fence]))
    with transaction(db):
        prior = db.execute("SELECT * FROM events WHERE request=?", (request,)).fetchone()
        if prior:
            require(prior["fingerprint"] == fp, "request-conflict")
            seq = prior["seq"]
        else:
            old = latest(db, key)
            require((old["seq"] == expected and old["issue"] == issue)
                    if old else expected == 0, "stale")
            now = int(time.time())
            if kind in ("assignment", "handoff", "block"):
                lease = latest(db, f"lease:{issue}")
                require(lease and lease["state"] == "RUNNING" and lease["until"] > now
                        and fence == [lease["owner"], lease["seq"]], "fenced")
                if kind == "assignment":
                    require(data["owner"] == lease["owner"], "owner")
            if kind == "lease" and op == "acquire":
                require(not old or not old.get("flight"), "in-flight")
            body = change(kind, op, data, old, now, issue, key)
            if kind == "lease" and op == "acquire":
                claim(db, key, data.get("resources", []), data["recovery"], now, latest)
            if kind == "lease" and op in ("complete", "fail"):
                db.execute("DELETE FROM claims WHERE key=?", (key,))
            validate(body)
            seq = db.execute("INSERT INTO events VALUES(NULL,?,?,?,?,?,?,?)",
                             (request, fp, key, issue, kind, now, encode(body).decode())).lastrowid
            if op == "acquire":
                db.execute("INSERT INTO runs VALUES(?,?)", (body["owner"], seq))
            if kind == "decision" and issue:
                db.executemany("INSERT INTO stories VALUES(?,?)",
                               [(n, seq) for n in set(data["stories"].split(","))])
            db.execute("INSERT INTO heads VALUES(?,?) ON CONFLICT(key) DO UPDATE SET seq=excluded.seq",
                       (key, seq))
            require(latest(db, key)["seq"] == seq)
    saved = db.execute("SELECT * FROM events WHERE seq=?", (seq,)).fetchone()
    require(saved["fingerprint"] == fp, "verify")
    return dict(receipt=seq, current=latest(db, key)["seq"] == seq)


ROLES = dict(dev=("assignment", "lease", "decision", "handoff", "block", "lesson"),
             testing=("handoff", "decision", "lease"), release=("handoff", "decision", "lease", "assignment"),
             blocked=("assignment", "decision", "lease", "block"),
             retro=("lesson", "decision", "lease", "assignment", "block", "handoff"))


def query(db, role, issue, key=None, sha=None, after=0, snapshot=None, history=False):
    kinds = ROLES[role]
    require(type(issue) is int and issue >= 0 and type(after) is int and after >= 0)
    require(not history or role == "retro")
    require(type(history) is bool)
    if key:
        require(len(key) <= 100)
    if issue == 0 and role in ("testing", "release"):
        require(key == "lease:global")
    if role in ("testing", "release"):
        require(not issue or re.fullmatch("[a-f0-9]{40}", sha or ""), "sha")
    with transaction(db, False):
        version = db.execute("SELECT coalesce(max(seq),0) FROM events").fetchone()[0]
        require(not after or snapshot == version, "restart")
        sql = "SELECT e.* FROM events e "
        if not history:
            sql += "JOIN heads h USING(seq) "
        sql += """WHERE e.seq>? AND (e.issue IN (0,?) OR e.seq IN
                  (SELECT seq FROM stories WHERE issue=?)) AND e.kind IN ("""
        sql += ",".join("?"*len(kinds)) + ")"
        args = [after, issue, issue, *kinds]
        if role == "dev" and not key:
            sql += " AND e.kind!='lesson'"
        if key:
            sql += " AND e.key=?"
            args.append(key)
        if role in ("testing", "release"):
            sql += """ AND (e.kind!='handoff' OR (json_extract(body,'$.target')=?
                      AND (? IS NULL OR json_extract(body,'$.sha')=?)))"""
            args.extend([role, sha, sha])
        rows = db.execute(sql+" ORDER BY e.seq LIMIT 5", args).fetchall()
        items = [record(r) for r in rows[:4]]
        if role == "testing":
            for i, item in enumerate(items):
                if item["key"].startswith("decision:"):
                    items[i] = {k: item[k] for k in ("key", "seq", "date", "state", "issue")}
                    source = item["source"].split(" ")[0]
                    if re.fullmatch(r"(?:AGENTS|LOOPS|docs/[A-Za-z0-9_-]+)\.md(?:@[a-f0-9]{40})?", source):
                        items[i]["source"] = source
                    else:
                        items[i]["needsSource"] = True
                if item["key"].startswith("lease:"):
                    items[i] = {k: item[k] for k in ("key", "seq", "state", "owner", "until",
                                                      "heartbeat", "skipped", "start")}
                    items[i]["pendingExternal"] = bool(item.get("flight"))
        return dict(items=items, snapshot=version, now=int(time.time()),
                    next=items[-1]["seq"] if len(rows) > 4 else None)


def main():
    os.umask(0o077)
    folder = Path(os.environ["STORE_MEMORY_DIR"])
    command = sys.argv[1]
    if command == "init":
        return dict(identity=init(folder))
    with contextlib.closing(connect(folder, os.environ["STORE_MEMORY_ID"])) as db:
        if command in ("query", "mutate"):
            raw = sys.stdin.buffer.read(4097)
            require(len(raw) <= 4096)
            return {"query": query, "mutate": mutate}[command](db, **json.loads(raw))
        if command in ("coverage", "handoffs", "owners"):
            from semantic import coverage, reconcile_handoffs, reconcile_owners
            handler = {"coverage": coverage, "handoffs": reconcile_handoffs, "owners": reconcile_owners}[command]
            return handler(db, folder, Path(sys.argv[2]))
        if command in ("analyze", "queue"):
            from semantic import analyze, page
            if command == "analyze":
                return analyze(db, folder, Path(sys.argv[2]))
            return page(db, *sys.argv[2:])
        if command == "promote":
            from promote import load
            return load(db, folder, sys.argv[2])
        if command == "profile":
            from routes import prepare
            file = Path(sys.argv[2])
            with file.open("xb") as out:
                out.write(encode(prepare(folder, os.environ["STORE_MEMORY_ID"])))
            return dict(profile=digest(file.read_bytes()))
        if command == "recover":
            from recovery import recover
            return recover(Path(sys.argv[2]), sys.argv[3], folder,
                           os.environ["STORE_MEMORY_ID"], Path(sys.argv[4]))
        if command == "checkpoint":
            from recovery import clone
            return clone(db, folder, sys.argv[2])
        from archive import admin
        return admin(db, folder, command, sys.argv[2:])


if __name__ == "__main__":
    try:
        sys.stdout.buffer.write(frame(main()))
    except Exception as exc:
        reason = str(exc) if type(exc) is ValueError and re.fullmatch("[a-z-]{1,40}", str(exc)) else "unavailable"
        sys.stdout.buffer.write(frame(dict(error=reason)))
        sys.exit(1)
