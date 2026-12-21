"""Verified, dry-run-capable snapshot export of the legacy memory store.

Reads the source read-only, never writes to it, and publishes a sealed copy
plus a manifest only after an independent verification pass. An unreadable or
mutating source fails closed: unknown is never zero, nothing is published.
Usage errors exit 2; verification failures exit 1 and publish nothing.
"""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import sys

NAME = "snapshot.jsonl"
MANIFEST = "manifest.json"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def scan_bytes(raw):
    digest = hashlib.sha256(raw).hexdigest()
    lines = raw.splitlines()
    require(lines, "empty-source")
    types = {"entity": 0, "relation": 0, "other": 0}
    for number, line in enumerate(lines, 1):
        require(line.strip(), f"invalid-jsonl:line-{number}")
        try:
            kind = json.loads(line).get("type")
        except (ValueError, AttributeError):
            raise ValueError(f"invalid-jsonl:line-{number}") from None
        types[kind if kind in ("entity", "relation") else "other"] += 1
    return dict(sha256=digest, bytes=len(raw), lines=len(lines), types=types)


def scan(path):
    return scan_bytes(path.read_bytes())


def verify(expected, raw):
    actual = scan_bytes(raw)
    require(all(actual[k] == expected[k] for k in ("sha256", "bytes", "lines")), "verify")
    require(actual["types"] == expected["types"], "verify")


def public(report):
    sys.stdout.write(json.dumps(report, ensure_ascii=False, sort_keys=True) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True)
    parser.add_argument("--dest-dir", required=True)
    parser.add_argument("--name", default=NAME)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    source = Path(args.source)
    dest = Path(args.dest_dir)
    require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", args.name), "name")
    if not (source.is_absolute() and source.resolve() == source):
        parser.error("absolute-path-required: --source")
    if not source.is_file():
        parser.error("source-unreadable: --source")
    if not (dest.is_absolute() and dest.resolve() == dest):
        parser.error("absolute-path-required: --dest-dir")
    if dest == source.parent:
        parser.error("dest-separate-required: --dest-dir must differ from the store directory")
    final = dest / args.name
    manifest_path = dest / MANIFEST
    require(not final.exists() and not manifest_path.exists(), "exists")
    if dest.exists():
        require(dest.is_dir() and not any(dest.iterdir()), "dest-not-empty")
        require(dest.stat().st_uid == os.getuid(), "private-path-required")
        require(not dest.stat().st_mode & 0o077, "private-path-required")

    meta = scan(source)

    if args.dry_run:
        meta.update(source=str(source), dest=str(dest), name=args.name, dry_run=True,
                    lossless=True, path=str(final), manifest=str(manifest_path))
        return meta

    dest.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(dest, 0o700)
    require(dest.stat().st_uid == os.getuid() and not dest.stat().st_mode & 0o077,
            "private-path-required")
    raw = source.read_bytes()
    first = scan_bytes(raw)
    require(first["sha256"] == meta["sha256"], "source-changed")
    partial = dest / f".{args.name}.partial"
    require(not partial.exists(), "exists")
    with partial.open("wb") as out:
        out.write(raw)
        out.flush()
        os.fsync(out.fileno())
    partial.chmod(0o400)
    os.replace(partial, final)
    verify(first, final.read_bytes())

    # The store may have gained writers between capture and publish.
    require(scan(source)["sha256"] == meta["sha256"], "source-changed")

    manifest = dict(tool="export_snapshot.py", created_utc=datetime.datetime.now(
        datetime.timezone.utc).isoformat(timespec="seconds"), source=str(source),
        source_inode=source.stat().st_ino, source_size=source.stat().st_size, **first)
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, sort_keys=True, indent=1))
    manifest_path.chmod(0o600)
    # Independent final pass: both artifacts re-read from disk.
    verify(first, final.read_bytes())
    require(json.loads(manifest_path.read_text()) == manifest, "manifest")

    meta.update(source=str(source), dest=str(dest), name=args.name, dry_run=False,
                lossless=True, path=str(final), manifest=str(manifest_path))
    return meta


if __name__ == "__main__":
    try:
        public(main())
    except ValueError as exc:
        sys.stderr.write(str(exc) + "\n")
        sys.exit(1)
    except Exception:
        sys.stderr.write("unavailable\n")
        sys.exit(1)
