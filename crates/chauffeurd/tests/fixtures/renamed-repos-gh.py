#!/usr/bin/python3
"""A stand-in `gh` over `github.json`: the repos `acme` lists, and the names it answers for by another
one, as GitHub does for a renamed repo. Calls are logged in `gh.jsonl`; with `offline`, all fail."""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

root = Path(os.environ["RENAMED_REPOS_FIXTURE"])
args = sys.argv[1:]
github = json.loads((root / "github.json").read_text())


def answer(kind, value, output):
    with (root / "gh.jsonl").open("a") as log:
        log.write(json.dumps({kind: value}) + "\n")
    if (root / "offline").exists():
        sys.exit("error connecting to api.github.com")
    print(json.dumps(output))


def owned(name):
    return {"name": name.split("/")[1], "nameWithOwner": name, "defaultBranchRef": {"name": "main"},
            "default_branch": {"name": "main"}, "full_name": name, "private": False, "owner": {"type": "Organization"}}


if args[:2] == ["repo", "list"]:
    answer("list", args[2], [owned(name) for name in github["listed"]])
elif args[:2] == ["repo", "clone"]:
    answer("clone", args[2], None)
    url = f"https://github.com/{args[2]}.git"
    subprocess.run(["/usr/bin/git", "clone", "-q", str(root / "origin.git"), args[3]], check=True)
    subprocess.run(["/usr/bin/git", "-C", args[3], "remote", "set-url", "origin", url], check=True)
elif args[:2] == ["api", "graphql"]:
    query = next(arg for arg in args if arg.startswith("query="))
    asked = [f"{owner}/{name}" for owner, name in re.findall(r'\(owner: "([^"]+)", name: "([^"]+)"\)', query)]
    if asked:
        now = [github["renamed"].get(name, name) for name in asked]
        found = [{"nameWithOwner": name} if name in [*github["listed"], *github["renamed"].values()] else None for name in now]
        answer("asked", sorted(asked), {"data": {f"r{i}": repo for i, repo in enumerate(found)}})
        sys.exit(0 if all(found) else 1)
    # The first of its pages: the last repo only.
    page = {"nodes": [owned(name) for name in github["listed"][-1:]], "pageInfo": {"hasNextPage": False, "endCursor": None}}
    answer("page", True, {"data": {"repositoryOwner": {"repositories": page}}})
else:
    sys.exit(f"unsupported: {args}")
