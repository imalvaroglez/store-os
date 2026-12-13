"""Private, read-only REST evidence exporter. No issue bodies or prompts on disk."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from ledger import digest, encode, private, require


def rest(path, projection):
    command = ["gh", "api", "repos/imalvaroglez/store-os/"+path, "--paginate", "--jq", projection]
    result = subprocess.run(command, capture_output=True, check=True)
    return [json.loads(line) for line in result.stdout.splitlines()]


def collect(sealed, overrides):
    private(sealed)
    private(overrides)
    facts = json.loads(overrides.read_bytes())
    require(facts["snapshot"] == digest(sealed.read_bytes()), "snapshot")
    facts["issues"] = rest("issues?state=all&per_page=100",
        '.[]|[.number,.state,(.pull_request!=null),[.labels[].name|select(startswith("status:"))],.updated_at]')
    facts["prs"] = rest("pulls?state=open&per_page=100",
        '.[]|[.number,.head.sha,[.body//""|scan("(?i)refs #[0-9]+")]]')
    for pr, sha, links in facts["prs"]:
        extra = facts.get("links", {}).get(str(pr))
        if extra:
            require(extra["sha"] == sha and extra["source"], "stale-pr")
            links.append("Refs #"+str(int(extra["issue"])))
    facts["comments"] = []
    for n, state, pr, labels, _ in facts["issues"]:
        if pr or state != "open" or labels not in (["status:testing"], ["status:por-liberar"]):
            continue
        facts["comments"].extend(rest(f"issues/{n}/comments?per_page=100",
            r'.[]|select(.body|test("handoff|entrega a testing|development → testing";"i"))'
            r'|[(.issue_url|split("/")[-1]),.id,[.body|scan("[a-f0-9]{40}")]]'))
    return facts


if __name__ == "__main__":
    os.umask(0o077)
    result = collect(Path(sys.argv[1]), Path(sys.argv[2]))
    with Path(sys.argv[3]).open("xb") as out:
        out.write(encode(result))
