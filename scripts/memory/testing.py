"""Read-only, pinned Testing projection. Never accept arbitrary CLI commands."""
import json
import sys

from client import call
from ledger import encode, frame, require


def read(raw):
    require(len(raw) <= 4096)
    args = json.loads(raw)
    require(set(args) <= {"role", "issue", "sha", "after", "snapshot", "key"})
    require(args.get("role", "testing") == "testing" and args["issue"] > 0)
    args["role"] = "testing"
    return call("query", encode(args))


if __name__ == "__main__":
    try:
        sys.stdout.buffer.write(frame(read(sys.stdin.buffer.read(4097))))
    except Exception:
        sys.stdout.buffer.write(frame(dict(error="unavailable")))
        sys.exit(1)
