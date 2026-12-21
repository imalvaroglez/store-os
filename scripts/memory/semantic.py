"""Deterministic private inventory. Candidate evidence never creates a lease."""
from collections import Counter, defaultdict
import json
import re

from archive import ingest
from ledger import digest, encode, private, require, transaction

AUTOMATIC = {"entity", "relation", "run-closed", "assignment-history", "handoff-history",
             "evidence", "lesson-index", "decision-replaced"}
TERMINAL = {"status:done", "status:cancelado"}


def references(value):
    return {int(n) for n in re.findall(r"#([1-9][0-9]{0,8})\b", value)}


def github(facts):
    issues = {n: (state, is_pr, labels) for n, state, is_pr, labels, _ in facts["issues"]}
    require(len(issues) == len(facts["issues"]), "duplicate-reference")
    matches = defaultdict(list)
    for pr, sha, links in facts["prs"]:
        require(re.fullmatch("[a-f0-9]{40}", sha), "sha")
        for n in references(" ".join(links)):
            comments = [cid for issue, cid, hashes in facts["comments"]
                        if int(issue) == n and sha in hashes]
            evidence = facts.get("release", {}).get(str(n), {})
            if evidence.get("sha") == sha and evidence.get("source") and issues.get(n, (None,None,[]))[2] == ["status:por-liberar"]:
                comments.append(evidence["source"])
            if comments and issues.get(pr, ())[:2] == ("open", True):
                matches[n].append((pr, sha, comments))
    return issues, matches


def classify(raw, facts):
    issues, matches = github(facts)
    rows, runs = [], defaultdict(list)
    for line, encoded in enumerate(raw.splitlines(), 1):
        obj = json.loads(encoded)
        entity = obj["type"] == "entity"
        name = obj.get("name", "")
        group = (obj.get("entityType", "") + " " + name).lower()
        for part, text in enumerate(["", *obj.get("observations", [])]):
            ids = sorted(references(name+" "+text))
            h = digest(text.encode() if part else encoded)
            row = dict(segment=len(rows)+1, line=line, part=part, hash=h, refs=ids)
            rows.append(row)
            if not part:
                row["kind"] = "entity" if entity else "relation"
                continue
            value = text.lower()
            decision = facts["decisions"].get(h)
            related = [n for n in ids if n in issues and not issues[n][1]]
            closed = bool(related) and all(n in issues and issues[n][0] == "closed" for n in ids)
            closed = closed and all(len(issues[n][2]) == 1 and issues[n][2][0] in TERMINAL
                                    for n in related)
            if decision:
                require(decision["kind"] in ("decision-current", "decision-replaced",
                                              "decision-pending") and decision["source"], "decision")
                row.update(kind=decision["kind"], source=decision["source"])
            elif text.startswith("RUN|"):
                parts = text.split("|")
                key = next((s for s in parts[1:3] if re.fullmatch(r"[\w.-]*\d[\w.-]*", s)), "")
                state = re.search(r"\|(?:estado=)?(RUNNING|FAILED|STALE|COMPLETED)(?:\||$)", text)
                row["kind"] = "run-open"
                if state and key:
                    row["state"] = state[1]
                    runs[key].append(row)
            elif re.search(r"mandato|decisi[oó]n (?:del )?po|\bpo (?:autoriza|aprueba|decide)|"
                           r"regla permanente|pol[ií]tica (?:vigente|del po)", value):
                row["kind"] = "decision-check"
            elif re.search(r"handoff|entrega a testing|pasa a testing", value+" "+group):
                row["kind"] = "handoff-history" if closed else "handoff-check"
                if len(related) == 1:
                    n = related[0]
                    candidates = matches[n]
                    if len(candidates) == 1 and issues[n] == ("open", False, ["status:testing"]):
                        pr, sha, comments = candidates[0]
                        if pr in ids and re.search(r"\b"+sha+r"\b", value):
                            row.update(kind="handoff-current", pr=pr, sha=sha, comment=comments[-1])
            elif re.search(r"asignaci[oó]n|assignment|reserv[ao] |worktree|responsable activo",
                           value+" "+group):
                row["kind"] = "assignment-history" if closed else "assignment-check"
            elif re.search(r"aprendizaje continuo|reflexi[oó]n|learning|editorial|retrospectiv", group):
                row["kind"] = "lesson-index"
            elif re.search(r"pol[ií]tica|policy|mandato", group):
                row["kind"] = "decision-check"
            elif closed and re.search(r"\b(merged|cerrad[ao]|publicad[ao]|liberad[ao]|done)\b", value):
                row["kind"] = "evidence"
            else:
                row["kind"] = "unknown"
    for events in runs.values():
        ends = [r for r in events if r["state"] != "RUNNING"]
        if len({r["hash"] for r in ends}) > 1:
            for r in events:
                r["kind"] = "run-conflict"
        elif ends:
            # Only one explicit ending, no later re-use, same source stream.
            for r in ends:
                r["kind"] = "run-closed"
            if len(ends) == 1 and events[-1] == ends[0] and len({r["line"] for r in events}) == 1:
                for r in events[:-1]:
                    r["kind"] = "run-linked"
                    r["end"] = ends[0]["segment"]
    return rows


def analyze(db, folder, file):
    private(file)
    facts = json.loads(file.read_bytes())
    sealed = folder / "sealed.jsonl"
    private(sealed)
    raw = sealed.read_bytes()
    require(digest(raw) == facts["snapshot"], "snapshot")
    stats = ingest(db, raw, False)
    rows = classify(raw, facts)
    require(len(rows) == stats["segments"])
    signature = digest(encode(facts))
    with transaction(db):
        for row in rows:
            sid = row["segment"]
            item = (sid, signature, row["kind"], encode(row).decode())
            db.execute("INSERT OR IGNORE INTO analysis VALUES(?,?,?,?)", item)
            require(tuple(db.execute("SELECT * FROM analysis WHERE segment=?", (sid,)).fetchone())
                    == item, "facts-changed")
            if row["kind"] in AUTOMATIC:
                disposition = "index" if row["kind"] in ("entity", "relation", "lesson-index") else "historical"
                db.execute("INSERT OR IGNORE INTO mapping VALUES(?,NULL,?)", (sid, disposition))
    counts = dict(Counter(r["kind"] for r in rows))
    return dict(facts=signature, counts=counts, **ingest(db, raw, False))


def page(db, kind, after):
    rows = db.execute("""SELECT segment,body FROM analysis
                         WHERE kind=? AND segment>? ORDER BY segment LIMIT 9""",
                      (kind, int(after))).fetchall()
    items = []
    for sid, body in rows[:8]:
        item = json.loads(body)
        item["refCount"] = len(item["refs"])
        item["refs"] = item["refs"][:12]
        items.append(item)
    return dict(items=items, next=rows[7][0] if len(rows) > 8 else None)


def coverage(db, folder, file):
    """Compare latest heads to the independent, source-bound GitHub inventory."""
    from ledger import latest
    private(file)
    facts = json.loads(file.read_bytes())
    issues, matches = github(facts)
    signature = digest(encode(facts))
    private(folder/"sealed.jsonl")
    stats = ingest(db, (folder/"sealed.jsonl").read_bytes(), False)
    require(facts["snapshot"] == stats["sha256"] and db.execute(
        "SELECT count(*) FROM analysis WHERE facts=?", (signature,)).fetchone()[0]
        == stats["segments"], "facts")
    counts = Counter()
    samples = defaultdict(list)

    def mark(reason, n):
        counts[reason] += 1
        if len(samples[reason]) < 8:
            samples[reason].append(n)

    for n, (state, pr, labels) in issues.items():
        if pr or state != "open":
            continue
        if len(labels) != 1:
            mark("status", n)
            continue
        status = labels[0]
        if status in ("status:en-progreso", "status:bloqueado"):
            key = "block" if status == "status:bloqueado" else "assignment"
            assignment = latest(db, f"{key}:{n}")
            evidence = facts.get("owners", {}).get(str(n))
            if not assignment or not evidence or not evidence.get("source") or \
                    assignment["owner"] != evidence.get("owner"):
                mark(key, n)
        if status in ("status:testing", "status:por-liberar"):
            target = "testing" if status == "status:testing" else "release"
            if len(matches[n]) != 1:
                mark("github-"+target, n)
                continue
            pr_id, sha, _ = matches[n][0]
            item = latest(db, f"handoff:{n}")
            if not item or (item["pr"], item["sha"], item["target"]) != (str(pr_id), sha, target):
                mark("ledger-"+target, n)
    for sid, body, disposition in db.execute("""SELECT a.segment,a.body,m.disposition
            FROM analysis a LEFT JOIN mapping m ON a.segment=m.segment
            WHERE m.segment IS NOT NULL"""):
        row = json.loads(body)
        if row["kind"] not in AUTOMATIC and disposition == "historical":
            reviewed = facts.get("resolutions", {}).get(row["hash"], {})
            if not reviewed.get("source") or reviewed.get("result") != "historical":
                mark("unverified-exclusion", sid)
        if row["kind"] == "decision-current" and disposition != "decision":
            mark("decision", sid)
    running = db.execute("""SELECT count(*) FROM heads JOIN events USING(seq)
        WHERE kind='lease' AND json_extract(body,'$.state')='RUNNING'""").fetchone()[0]
    return dict(unresolved=stats["unclassified"], gaps=dict(counts), samples=dict(samples),
                running=running, facts=signature, snapshot=stats["sha256"])


def reconcile_handoffs(db, folder, file):
    """Offline candidate only. Match a unique open PR and full SHA in issue evidence."""
    from ledger import latest, mutate
    coverage(db, folder, file)
    facts = json.loads(file.read_bytes())
    issues, matches = github(facts)
    count = 0
    for n, (state, pr, labels) in issues.items():
        if state != "open" or pr or len(matches[n]) != 1 or labels not in (
                ["status:testing"], ["status:por-liberar"]):
            continue
        pr_id, sha, _ = matches[n][0]
        target = "testing" if labels == ["status:testing"] else "release"
        if target == "release":
            authorization = facts.get("release", {}).get(str(n), {})
            if authorization.get("sha") != sha or not authorization.get("source"):
                continue
        owner = f"import-{n}-{sha}"
        data = dict(owner=owner, role="migration", branch="-", worktree="-", pr=str(pr_id),
                    sha=sha, activity="offline", progress="-", recovery="-")
        receipt = mutate(db, owner, f"lease:{n}", n, 0, "acquire", data)["receipt"]
        handoff = dict(pr=str(pr_id), sha=sha, criteria=f"issue:{n}",
                       evidence=f"pr:{pr_id}", target=target)
        mutate(db, owner+"-ref", f"handoff:{n}", n, 0, "put", handoff, [owner, receipt])
        mutate(db, owner+"-end", f"lease:{n}", n, receipt, "complete",
               dict(owner=owner, result="offline"))
        current = latest(db, f"handoff:{n}")
        require(all(current[k] == v for k,v in handoff.items()), "head")
        count += 1
    return dict(checked=count)


def reconcile_owners(db, folder, file):
    """Use only reviewed source records. Imported owners never receive live leases."""
    from ledger import latest, mutate
    coverage(db, folder, file)
    facts = json.loads(file.read_bytes())
    issues, _ = github(facts)
    for number, record in facts.get("owners", {}).items():
        n = int(number)
        require(record["source"] and record["owner"] == record["data"]["owner"], "source")
        kind = record["kind"]
        status = {"block": "status:bloqueado", "assignment": "status:en-progreso"}[kind]
        require(issues[n] == ("open", False, [status]), "status")
        name = record["owner"] if kind == "assignment" else "offline-block-"+number
        start = dict(owner=name, role="migration", branch="-", worktree="-", pr="-", sha="-",
                     activity="offline", progress="-", recovery="-")
        request = "import-owner-"+number
        seq = mutate(db, request, f"lease:{n}", n, 0, "acquire", start)["receipt"]
        mutate(db, request+"-put", f"{kind}:{n}", n, 0, "put", record["data"], [name, seq])
        mutate(db, request+"-end", f"lease:{n}", n, seq, "complete",
               dict(owner=name, result="offline"))
        current = latest(db, f"{kind}:{n}")
        require(all(current[k] == v for k,v in record["data"].items()), "head")
    return dict(checked=len(facts.get("owners", {})))
