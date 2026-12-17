"""Verified local agent entry point. Emit a single complete JSON response."""
from pathlib import Path
import subprocess
import sys

from ledger import frame, require, unpack


def call(command, raw):
    require(command in ("query", "mutate") and len(raw) <= 4096)
    result = subprocess.run([sys.executable, str(Path(__file__).with_name("ledger.py")), command],
                            input=raw, capture_output=True, timeout=6)
    response = unpack(result.stdout)
    require(result.returncode == 0 and "error" not in response, response.get("error", "failed"))
    return response


if __name__ == "__main__":
    try:
        sys.stdout.buffer.write(frame(call(sys.argv[1], sys.stdin.buffer.read(4097))))
    except Exception as exc:
        message = str(exc) if type(exc) is ValueError else "unavailable"
        sys.stdout.buffer.write(frame(dict(error=message)))
        sys.exit(1)
