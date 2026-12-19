"""Quiet-window detection for the memory cut.

Fails closed: a RUNNING record inside the idle window, a stale RUNNING record,
a record that cannot be verified, or an active GitHub run blocks the window.
Stale records only stop blocking after an explicit --allow-stale reviewed by
the coordinator; unverifiable records never stop blocking.
"""
import argparse
import datetime
import json
from pathlib import Path
import re
import subprocess
import sys

MARKER = re.compile(r"RUN\|[^|]*\|([^|]+)\|(RUNNING|COMPLETED|FAILED)")


def parse_time(value):
    parsed = datetime.datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        raise ValueError("naive")
    return parsed


def inspect_record(path, idle_minutes):
    detail = dict(id=path.stem, source=path.name)
    try:
        data = json.loads(path.read_text())
    except ValueError:
        return dict(detail, kind="unverifiable", status="-", reason="invalid-json")
    status = data.get("status") or data.get("state")
    role = data.get("role") or data.get("automation") or "-"
    if not isinstance(status, str) or not status:
        # Observed schemas always carry status (new) or state (legacy).
        return dict(detail, kind="unverifiable", reason="unknown-schema")
    detail.update(role=role, status=status)
    run_id = data.get("id") or data.get("run_id") or path.stem
    if not isinstance(run_id, str) or not run_id:
        return dict(detail, id=path.stem, kind="unverifiable", reason="missing-id")
    detail["id"] = run_id
    if status != "RUNNING":
        return dict(detail, kind=None)
    heartbeat = data.get("heartbeat")
    if not isinstance(heartbeat, str):
        return dict(detail, kind="unverifiable", reason="missing-heartbeat")
    try:
        moment = parse_time(heartbeat)
    except ValueError:
        return dict(detail, kind="unverifiable", reason="unreadable-heartbeat")
    age = (moment - datetime.datetime.now(moment.tzinfo)).total_seconds() / 60
    detail.update(heartbeat=heartbeat, age_minutes=round(age, 1))
    if age > 1:
        return dict(detail, kind="unverifiable", reason="heartbeat-in-future")
    return dict(detail, kind="running" if age >= -idle_minutes else "stale")


def scan_runs(runs_dir, idle_minutes):
    records = []
    for path in sorted(runs_dir.glob("*.json")):
        records.append(inspect_record(path, idle_minutes))
    last = {}
    for item in records:
        prefix = item["id"].split("-")[0]
        key = str(item.get("heartbeat") or item["source"])
        if prefix not in last or key >= last[prefix][0]:
            last[prefix] = (key, item)
    roles = {prefix: dict(id=item["id"], role=item.get("role", "-"),
                          last_status=item.get("status", "-"),
                          heartbeat=item.get("heartbeat", "-"))
             for prefix, (_, item) in last.items()}
    return records, roles


def scan_graph(graph):
    result = dict(heuristic=True, latest_running=[], unverifiable_lines=[], markers=0)
    latest = {}
    for number, line in enumerate(graph.read_text().splitlines(), 1):
        try:
            json.loads(line)
        except ValueError:
            result["unverifiable_lines"].append(number)
            continue
        for match in MARKER.finditer(line):
            result["markers"] += 1
            latest[match.group(1)] = match.group(2)
    result["latest_running"] = sorted(k for k, v in latest.items() if v == "RUNNING")
    return result


def scan_github(gh_bin):
    try:
        done = subprocess.run(
            [gh_bin, "run", "list", "--status", "in_progress", "--limit", "100",
             "--json", "databaseId,headBranch,workflowName,createdAt"],
            capture_output=True, text=True, timeout=30)
        runs = json.loads(done.stdout)
        done.check_returncode()
    except (subprocess.SubprocessError, ValueError):
        return None
    return dict(in_progress=len(runs),
                runs=[dict(id=r.get("databaseId"), branch=r.get("headBranch"),
                           workflow=r.get("workflowName")) for r in runs[:20]])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs-dir", required=True)
    parser.add_argument("--idle-minutes", type=int, default=10)
    parser.add_argument("--graph")
    parser.add_argument("--github", action="store_true")
    parser.add_argument("--gh-bin", default="gh")
    parser.add_argument("--allow-stale", action="store_true")
    args = parser.parse_args()
    runs_dir = Path(args.runs_dir)
    if not (runs_dir.is_absolute() and runs_dir.is_dir()):
        parser.error("runs-dir-unreadable: --runs-dir must be an absolute existing directory")
    if args.idle_minutes < 1:
        parser.error("idle-minutes must be >= 1")

    records, roles = scan_runs(runs_dir, args.idle_minutes)
    blocking = [dict(item, where="runs") for item in records
                if item["kind"] and not (args.allow_stale and item["kind"] == "stale")]
    stale = [item["id"] for item in records if item["kind"] == "stale"]
    report = dict(quiet=not blocking, now=datetime.datetime.now(
        datetime.timezone.utc).astimezone().isoformat(timespec="seconds"),
        idle_minutes=args.idle_minutes, blocking=sorted(
            blocking, key=lambda item: (item["kind"], item["id"])),
        stale=stale, roles=dict(sorted(roles.items())))

    if args.graph:
        graph = Path(args.graph)
        if not (graph.is_absolute() and graph.is_file()):
            parser.error("graph-unreadable: --graph must be an absolute existing file")
        result = scan_graph(graph)
        report["graph"] = result
        for run_id in result["latest_running"]:
            report["blocking"].append(dict(kind="graph-running", id=run_id, where="graph"))
        if result["unverifiable_lines"]:
            report["blocking"].append(dict(kind="unverifiable", id="graph",
                                           where="graph",
                                           lines=result["unverifiable_lines"]))
        report["quiet"] = not report["blocking"]

    if args.github:
        result = scan_github(args.gh_bin)
        if result is None:
            sys.stderr.write("github-unavailable\n")
            report["quiet"] = False
            report["github"] = dict(in_progress=None, error="github-unavailable")
        else:
            report["github"] = result
            if result["in_progress"]:
                report["blocking"].append(dict(kind="github-ci", where="github",
                                               count=result["in_progress"]))
            report["quiet"] = not report["blocking"]

    sys.stdout.write(json.dumps(report, ensure_ascii=False, sort_keys=True) + "\n")
    return 0 if report["quiet"] else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except Exception:
        sys.stderr.write("unavailable\n")
        sys.exit(1)
