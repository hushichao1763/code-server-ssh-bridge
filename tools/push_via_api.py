"""Push the current local HEAD tree to GitHub via REST API.

Used when the git HTTPS transport is blocked by an HTTP proxy.
Requires GITHUB_TOKEN, optionally GITHUB_OWNER / GITHUB_REPO.
"""
import base64
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request

TOKEN = os.environ["GITHUB_TOKEN"]
OWNER = os.environ.get("GITHUB_OWNER", "hushichao1763")
REPO = os.environ.get("GITHUB_REPO", "code-server-ssh-bridge")
API = f"https://api.github.com/repos/{OWNER}/{REPO}"


def api(method, path, payload=None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        API + path,
        data=data,
        method=method,
        headers={
            "Authorization": "Bearer " + TOKEN,
            "Accept": "application/vnd.github+json",
            "Content-Type": "application/json",
            "User-Agent": "code-server-ssh-bridge-push",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")
        print(f"API ERROR {method} {path}: {e.code} {detail}", file=sys.stderr)
        raise


def git(*args):
    return subprocess.check_output(["git", *args])


def repo_empty():
    try:
        api("GET", "/git/ref/heads/main")
        return False
    except urllib.error.HTTPError as e:
        if e.code in (404, 409):
            return True
        raise


files = git("ls-tree", "-r", "--name-only", "HEAD").decode("utf-8").splitlines()
message = git("log", "-1", "--pretty=%B").decode("utf-8").strip()
print(f"Pushing {len(files)} files; local HEAD message: {message}")

if repo_empty():
    # GitHub's Git Data API rejects all calls on an empty repository;
    # bootstrap the default branch with the root README via Contents API.
    readme = git("cat-file", "blob", "HEAD:README.md")
    api("PUT", "/contents/README.md", {
        "message": "init: bootstrap repository",
        "content": base64.b64encode(readme).decode("ascii"),
        "branch": "main",
    })
    print("BOOTSTRAPPED main with README.md")

base_commit = api("GET", "/git/ref/heads/main")["object"]["sha"]
base_tree = api("GET", "/git/commits/" + base_commit)["tree"]["sha"]

tree_entries = []
for i, rel in enumerate(files, 1):
    mode = git("ls-tree", "HEAD", "--", rel).decode("utf-8").split()[0]
    content = git("cat-file", "blob", "HEAD:" + rel)
    blob = api("POST", "/git/blobs", {
        "content": base64.b64encode(content).decode("ascii"),
        "encoding": "base64",
    })
    tree_entries.append({"path": rel, "mode": mode, "type": "blob", "sha": blob["sha"]})
    print(f"  [{i}/{len(files)}] blob {rel} -> {blob['sha'][:10]}")

tree = api("POST", "/git/trees", {"base_tree": base_tree, "tree": tree_entries})
print("TREE:", tree["sha"])

commit = api("POST", "/git/commits", {
    "message": message,
    "tree": tree["sha"],
    "parents": [base_commit],
})
print("COMMIT:", commit["sha"])

api("PATCH", "/git/refs/heads/main", {"sha": commit["sha"], "force": False})
print("UPDATED refs/heads/main")
print("DONE: https://github.com/" + OWNER + "/" + REPO)
