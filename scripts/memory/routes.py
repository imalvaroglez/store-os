"""Prepare an offline launcher profile. No scheduler or MCP configuration access."""
import contextlib
import json
import os
from pathlib import Path
import sys

from client import call
from ledger import connect, encode, frame, private, require
from testing import read

ROLES = {"por-iniciar": "dev", "en-progreso": "dev", "testing": "testing",
         "bloqueado": "blocked", "release": "release", "retrospectiva": "retro"}


def prepare(folder, identity):
    with contextlib.closing(connect(folder, identity)):
        stat = (folder/"ledger.sqlite").stat()
        return dict(directory=str(folder), identity=identity, physical=[stat.st_dev, stat.st_ino],
                    consumers=ROLES, transport="local-cli")


def transition(profiles, schedules, prepared):
    """Render an allowlisted simulation, never read or patch a real runner."""
    require(set(profiles) == {"codex", "zcode"} and set(schedules) == set(ROLES))
    require(all(value == "store-os-memory-mcp" for value in profiles.values()))
    require(prepared["consumers"] == ROLES and prepared["transport"] == "local-cli")
    return dict(clients={name: prepared for name in profiles},
                schedules={name: dict(schedule=value, role=ROLES[name])
                           for name, value in schedules.items()})


def consume(profile, name, command, raw):
    private(profile)
    cfg = json.loads(profile.read_bytes())
    require(cfg == prepare(Path(cfg["directory"]), cfg["identity"]), "profile")
    os.environ.update(STORE_MEMORY_DIR=cfg["directory"], STORE_MEMORY_ID=cfg["identity"])
    role = ROLES[name]
    require(len(raw) <= 4096)
    if command == "mutate":
        request = json.loads(raw)
        if role == "testing":
            require(request["key"].split(":")[0] in ("lease", "handoff"))
        return call(command, raw)
    require(command == "query")
    if role == "testing":
        return read(raw)
    args = json.loads(raw)
    require("role" not in args)
    return call("query", encode(dict(args, role=role)))


if __name__ == "__main__":
    try:
        result = consume(Path(sys.argv[1]), sys.argv[2], sys.argv[3] if len(sys.argv)>3 else "query",
                         sys.stdin.buffer.read(4097))
        sys.stdout.buffer.write(frame(result))
    except Exception:
        sys.stdout.buffer.write(frame(dict(error="unavailable")))
        sys.exit(1)
