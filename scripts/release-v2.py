#!/usr/bin/env python3
"""Push the release-only CI fixes, wait for green workflows, and publish v2."""

from __future__ import annotations

import argparse
import ast
import getpass
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

OWNER = "imzlh"
VERSION = "2.0.0"
BRANCH = "master"
ROOT = Path(subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True).strip())
SCRIPT = ROOT / "scripts/release-v2.py"
STATE_DIR = Path(os.environ.get("XDG_STATE_HOME", Path.home() / ".local/state")) / "cno-cli/release-v2"
LOG_FILE = STATE_DIR / "release.log"
PID_FILE = STATE_DIR / "release.pid"
API = "https://api.github.com"
WORKFLOWS = {
    "circu.js": ".github/workflows/ci.yml",
    "cno-stdhttp": ".github/workflows/ci.yml",
    "cts": ".github/workflows/ci.yml",
    "cno": ".github/workflows/type-check.yml",
    "cno-cli": ".github/workflows/ci.yml",
}
SSH_REPOSITORIES: set[str] = set()
SUBMODULES = {
    "circu.js": "circu.js",
    "cno": "cno",
    "cts": "cts",
    "cno-stdhttp": "http",
}


def command(args: list[str], *, cwd: Path = ROOT, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(args, cwd=cwd, env=env, text=True, check=True)


def local_checks() -> None:
    print("Checking release version and focused CI gates...", flush=True)
    package = json.loads((ROOT / "package.json").read_text())
    if package.get("version") != VERSION:
        raise RuntimeError(f"package.json must declare version {VERSION}")
    ast.parse(SCRIPT.read_text(), filename=str(SCRIPT))
    command(["node", "--check", "scripts/ci/build.mjs"])
    command(["node", "--test", *sorted(glob.glob("tests/ci/*.test.mjs"))])
    command(["node", "--test", "tests/cts/module-id-cycle-guard.test.mjs", "tests/cts/pack-command.test.mjs"])
    command(["git", "diff", "--check", "--", "package.json", ".github/workflows/build.yml",
             ".github/workflows/release.yml", "tests/cts/fixtures/pack-command.ts"])
    command(["git", "-C", "circu.js", "diff", "--check", "--", ".github/workflows/ci.yml",
             ".github/workflows/build-native.yml", ".github/workflows/build-linux.yml",
             ".github/workflows/build-cross-linux.yml", ".github/workflows/release.yml"])
    command(["git", "-C", "cno", "diff", "--check", "--", ".github/workflows/build.yml"])
    command(["git", "-C", "cts", "diff", "--check", "--", ".github/workflows/build.yml"])
    command(["git", "-C", "http", "diff", "--check", "--", ".github/workflows/ci.yml"])


def repository_path(name: str) -> Path:
    return ROOT if name == "cno-cli" else ROOT / ("http" if name == "cno-stdhttp" else name)


def git(name: str, *args: str, token_file: Path | None = None, cwd: Path | None = None) -> str:
    path = cwd or repository_path(name)
    options = ["git", "-C", str(path)]
    if token_file is not None:
        url = (f"git@github.com:{OWNER}/{name}.git" if name in SSH_REPOSITORIES
               else f"https://github.com/{OWNER}/{name}.git")
        options.extend(["-c", f"remote.origin.url={url}", "-c", f"remote.origin.pushurl={url}",
                        "-c", "credential.helper="])
    environment = os.environ.copy()
    if token_file is not None:
        environment["GIT_ASKPASS"] = str(token_file.parent / "askpass")
        environment["CNO_RELEASE_TOKEN_FILE"] = str(token_file)
        environment["GIT_TERMINAL_PROMPT"] = "0"
        environment["GIT_SSH_COMMAND"] = "ssh -o BatchMode=yes -o ConnectTimeout=15"
    result = subprocess.run(options + list(args), cwd=path, env=environment, text=True,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if result.returncode:
        raise RuntimeError(f"git {' '.join(args)} failed in {name}:\n{result.stdout}")
    return result.stdout.strip()


class GitHub:
    def __init__(self, token: str):
        self.token = token.strip()

    def request(self, path: str, *, method: str = "GET") -> tuple[int, bytes, dict[str, str]]:
        request = urllib.request.Request(
            API + path,
            data=b"" if method != "GET" else None,
            method=method,
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {self.token}",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "cno-cli-release-v2",
            },
        )
        for attempt in range(5):
            try:
                with urllib.request.urlopen(request, timeout=60) as response:
                    return response.status, response.read(), dict(response.headers)
            except urllib.error.HTTPError as error:
                status, body, headers = error.code, error.read(), dict(error.headers)
                if status not in {429, 500, 502, 503, 504} or attempt == 4:
                    return status, body, headers
            except OSError as error:
                if attempt == 4:
                    raise
                status = None
                body = str(error).encode()
                headers = {}
            delay = 2 ** (attempt + 1)
            print(f"GitHub request to {path} failed transiently; retrying in {delay}s.", flush=True)
            time.sleep(delay)
        return status, body, headers

    def json(self, path: str) -> dict:
        status, body, _ = self.request(path)
        if status != 200:
            raise RuntimeError(f"GitHub API HTTP {status} for {path}: {body.decode(errors='replace')}")
        return json.loads(body)

    def download(self, path: str, destination: Path) -> bool:
        request = urllib.request.Request(
            API + path,
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {self.token}",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "cno-cli-release-v2",
            },
        )
        opener = urllib.request.build_opener(NoRedirect())
        try:
            with opener.open(request, timeout=60) as response:
                status = response.status
                headers = response.headers
        except urllib.error.HTTPError as error:
            status = error.code
            headers = error.headers
        if status != 302:
            print(f"Could not download {path} (HTTP {status})", flush=True)
            return False
        location = headers.get("Location")
        if not location:
            print(f"GitHub returned no signed download URL for {path}", flush=True)
            return False
        try:
            with urllib.request.urlopen(location, timeout=180) as response:
                with destination.open("wb") as output:
                    shutil.copyfileobj(response, output)
            return True
        except Exception as error:
            print(f"Download failed for {path}: {error}", flush=True)
            return False


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        return None


def verify_token(client: GitHub, token_file: Path) -> None:
    user = client.json("/user")
    print(f"Authenticated as {user['login']}.", flush=True)
    for repository in ("cno-cli", "circu.js", "cno", "cts", "cno-stdhttp"):
        client.json(f"/repos/{OWNER}/{repository}")
        client.json(f"/repos/{OWNER}/{repository}/actions/runs?per_page=1")
    for repository in WORKFLOWS:
        SSH_REPOSITORIES.add(repository)
        push_source = "HEAD"
        if repository == "cno":
            git(repository, "fetch", "--no-tags", "origin", BRANCH, token_file=token_file)
            push_source = git(repository, "rev-parse", "FETCH_HEAD")
        try:
            git(repository, "push", "--dry-run", "origin", f"{push_source}:refs/heads/{BRANCH}", token_file=token_file)
            print(f"{repository}: SSH Git access preflight passed.", flush=True)
        except RuntimeError as ssh_error:
            SSH_REPOSITORIES.discard(repository)
            try:
                git(repository, "push", "--dry-run", "origin", f"{push_source}:refs/heads/{BRANCH}", token_file=token_file)
                print(f"{repository}: HTTPS Git access preflight passed.", flush=True)
            except RuntimeError as https_error:
                raise RuntimeError(
                    f"Git push access denied for {repository}. SSH: {ssh_error}; HTTPS: {https_error}"
                ) from None


def check_branch(name: str, token_file: Path) -> str:
    path = repository_path(name)
    if name != "cno":
        current_branch = git(name, "branch", "--show-current")
        if current_branch != BRANCH:
            raise RuntimeError(f"{name} must be on {BRANCH}, currently {current_branch}")
    for identity in ("GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"):
        result = subprocess.run(["git", "-C", str(path), "var", identity],
                                text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if result.returncode:
            raise RuntimeError(f"Set Git author and committer identity in {name} before release")
    if name != "cno":
        staged_status = subprocess.run(["git", "-C", str(path), "diff", "--cached", "--quiet"]).returncode
        if staged_status != 0:
            raise RuntimeError(f"{name} has staged changes. Commit or unstage them before release")
    current = git(name, "rev-parse", "HEAD")
    remote_ref = git(name, "ls-remote", "origin", f"refs/heads/{BRANCH}", token_file=token_file).split()
    if len(remote_ref) != 2:
        raise RuntimeError(f"Could not resolve origin/{BRANCH} for {name}")
    remote = remote_ref[0]
    if name == "cno" or current != remote:
        git(name, "fetch", "--no-tags", "origin", BRANCH, token_file=token_file)
        remote = git(name, "rev-parse", "FETCH_HEAD")
    if name == "cno":
        if current != remote:
            print("cno checkout differs from remote; its release workflow will be committed from an isolated remote-based worktree.", flush=True)
        return remote
    if current != remote:
        ancestor = subprocess.run(["git", "-C", str(path), "merge-base", "--is-ancestor", remote, current]).returncode == 0
        if not ancestor:
            raise RuntimeError(f"{name} is behind or diverged from origin/{BRANCH}. Update it before release")
        commits = git(name, "rev-list", "--reverse", f"{remote}..{current}").splitlines()
        for commit_id in commits:
            subject = git(name, "show", "-s", "--format=%s", commit_id)
            if not subject.startswith("release(v2): "):
                raise RuntimeError(f"{name} has an unpushed commit outside this release: {subject}")
    return remote


def commit_and_push(name: str, message: str, paths: tuple[str, ...], token_file: Path,
                    link_revisions: dict[str, str] | None = None) -> str:
    remote = check_branch(name, token_file)
    worktree_parent: Path | None = None
    worktree: Path | None = None
    commit_path = repository_path(name)
    try:
        if name == "cno":
            worktree_parent = Path(tempfile.mkdtemp(prefix="cno-release-v2-worktree-"))
            worktree = worktree_parent / "checkout"
            git(name, "worktree", "add", "--detach", str(worktree), remote)
            for relative in paths:
                source = repository_path(name) / relative
                destination = worktree / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source, destination)
            commit_path = worktree

        if name == "cno-cli" and link_revisions is not None:
            git(name, "add", "--", *(path for path in paths if path not in link_revisions))
            for path, revision in link_revisions.items():
                git(name, "update-index", "--cacheinfo", f"160000,{revision},{path}")
        else:
            git(name, "add", "--", *paths, cwd=commit_path)

        staged = subprocess.run(["git", "-C", str(commit_path), "diff", "--cached", "--quiet"]).returncode == 1
        if staged:
            git(name, "diff", "--cached", "--check", cwd=commit_path)
            print(git(name, "commit", "-m", message, cwd=commit_path), flush=True)
        current = git(name, "rev-parse", "HEAD", cwd=commit_path)
        if current != remote:
            print(git(name, "push", "origin", f"HEAD:refs/heads/{BRANCH}", token_file=token_file,
                      cwd=commit_path), flush=True)
        return current
    finally:
        if worktree is not None:
            subprocess.run(["git", "-C", str(repository_path(name)), "worktree", "remove", "--force", str(worktree)],
                           check=False, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        if worktree_parent is not None:
            shutil.rmtree(worktree_parent, ignore_errors=True)


def remote_tag_commit(client: GitHub) -> str | None:
    path = f"/repos/{OWNER}/cno-cli/git/ref/tags/v{VERSION}"
    status, body, _ = client.request(path)
    if status == 404:
        return None
    if status != 200:
        raise RuntimeError(f"Could not check remote tag v{VERSION}: HTTP {status} {body.decode(errors='replace')}")
    target = json.loads(body).get("object", {})
    for _ in range(8):
        if target.get("type") == "commit":
            return target.get("sha")
        if target.get("type") != "tag" or not target.get("sha"):
            raise RuntimeError(f"Remote tag v{VERSION} does not resolve to a commit")
        target = client.json(f"/repos/{OWNER}/cno-cli/git/tags/{target['sha']}").get("object", {})
    raise RuntimeError(f"Remote tag v{VERSION} has too many annotated-tag layers")


def root_submodule_revisions() -> dict[str, str]:
    revisions = {"cno-cli": git("cno-cli", "rev-parse", "HEAD")}
    for repository, path in SUBMODULES.items():
        entry = git("cno-cli", "ls-tree", "HEAD", path).split()
        if len(entry) < 3 or entry[0] != "160000" or entry[1] != "commit":
            raise RuntimeError(f"cno-cli HEAD does not contain the expected {path} submodule")
        revisions[repository] = entry[2]
    return revisions


def prepare_and_push(client: GitHub, token_file: Path) -> dict[str, str]:
    for repository in ("cno-cli", "circu.js", "cno", "cts", "cno-stdhttp"):
        check_branch(repository, token_file)
    if remote_tag_commit(client) is not None:
        raise RuntimeError(f"Remote tag v{VERSION} already exists")
    local_tag = subprocess.run(
        ["git", "-C", str(ROOT), "rev-parse", "--verify", f"refs/tags/v{VERSION}^{{commit}}"],
        text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if local_tag.returncode == 0:
        head = git("cno-cli", "rev-parse", "HEAD")
        if local_tag.stdout.strip() != head:
            raise RuntimeError(f"Local tag v{VERSION} points to a different commit")
        if json.loads(git("cno-cli", "show", "HEAD:package.json")).get("version") != VERSION:
            raise RuntimeError(f"Local tag v{VERSION} is attached to a commit without package version {VERSION}")

    revisions = {}
    revisions["circu.js"] = commit_and_push(
        "circu.js", "release(v2): retain failing native build logs",
        (".github/workflows/ci.yml", ".github/workflows/build-native.yml",
         ".github/workflows/build-linux.yml", ".github/workflows/build-cross-linux.yml",
         ".github/workflows/release.yml"), token_file)
    revisions["cno-stdhttp"] = commit_and_push(
        "cno-stdhttp", "release(v2): align native declarations in CI",
        (".github/workflows/ci.yml",), token_file)
    revisions["cts"] = commit_and_push(
        "cts", "release(v2): pin pnpm and current native declarations",
        (".github/workflows/build.yml",), token_file)
    revisions["cno"] = commit_and_push(
        "cno", "release(v2): pin pnpm and current library declarations",
        (".github/workflows/build.yml",), token_file)
    link_revisions = {path: revisions[repository] for repository, path in SUBMODULES.items()}
    revisions["cno-cli"] = commit_and_push(
        "cno-cli", "release(v2): prepare v2.0.0 and repair Windows CI",
        ("package.json", ".github/actions/setup-macos/action.yml", ".github/workflows/build.yml",
         ".github/workflows/ci.yml", ".github/workflows/release.yml",
         "tests/cts/fixtures/pack-command.ts",
         "scripts/release-v2.py", "circu.js", "cno", "cts", "http"), token_file,
        link_revisions=link_revisions)
    return revisions


def find_run(client: GitHub, repository: str, sha: str, workflow: str) -> dict | None:
    data = client.json(f"/repos/{OWNER}/{repository}/actions/runs?head_sha={sha}&per_page=100")
    matches = [run for run in data.get("workflow_runs", [])
               if run.get("head_sha") == sha and run.get("path") == workflow
               and run.get("event") in {"push", "workflow_dispatch"}]
    matches.sort(key=lambda run: (run.get("id", 0), run.get("run_attempt", 0)), reverse=True)
    return matches[0] if matches else None


def extract_archive(archive: Path, destination: Path) -> None:
    destination.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(archive) as source:
        for item in source.infolist():
            target = (destination / item.filename).resolve()
            if target != destination.resolve() and destination.resolve() not in target.parents:
                raise RuntimeError(f"Unsafe path in GitHub artifact {archive.name}: {item.filename}")
        source.extractall(destination)


def extract_log_download(archive: Path, destination: Path, name: str) -> None:
    with archive.open("rb") as source:
        signature = source.read(4)
    if signature.startswith(b"PK\x03\x04"):
        extract_archive(archive, destination / name)
    else:
        archive.replace(destination / f"{name}.log")


def collect_failure_diagnostics(client: GitHub, repository: str, run_id: int) -> None:
    destination = STATE_DIR / "logs" / f"{repository}-{run_id}"
    destination.mkdir(parents=True, exist_ok=True)
    jobs = client.json(f"/repos/{OWNER}/{repository}/actions/runs/{run_id}/jobs?per_page=100")
    (destination / "jobs.json").write_text(json.dumps(jobs, indent=2))
    for job in jobs.get("jobs", []):
        if job.get("conclusion") not in {"failure", "timed_out", "action_required"}:
            continue
        name = re.sub(r"[^A-Za-z0-9]+", "-", job["name"]).strip("-") or str(job["id"])
        archive = destination / f"{name}.zip"
        if client.download(f"/repos/{OWNER}/{repository}/actions/jobs/{job['id']}/logs", archive):
            extract_log_download(archive, destination, name)
    artifacts = client.json(f"/repos/{OWNER}/{repository}/actions/runs/{run_id}/artifacts?per_page=100")
    (destination / "artifacts.json").write_text(json.dumps(artifacts, indent=2))
    for artifact in artifacts.get("artifacts", []):
        if artifact.get("expired"):
            continue
        if not artifact["name"].startswith(("diagnostics-", "logs-")):
            continue
        name = re.sub(r"[^A-Za-z0-9]+", "-", artifact["name"]).strip("-") or str(artifact["id"])
        archive = destination / f"{name}.zip"
        if client.download(f"/repos/{OWNER}/{repository}/actions/artifacts/{artifact['id']}/zip", archive):
            extract_log_download(archive, destination, name)
    print(f"Failure diagnostics saved under {destination}", flush=True)
    recent_errors = []
    for path in destination.rglob("*.log"):
        try:
            lines = path.read_text(errors="replace").splitlines()
        except OSError:
            continue
        matches = [line for line in lines if "error" in line.lower() or "failed" in line.lower()]
        recent_errors.extend(f"{path.name}: {line}" for line in matches[-20:])
    if recent_errors:
        print("Recent error lines:", flush=True)
        print("\n".join(recent_errors[-80:]), flush=True)


def wait_for_project_checks(client: GitHub, revisions: dict[str, str]) -> None:
    pending = set(revisions)
    failures: list[str] = []
    deadline = time.monotonic() + 6 * 60 * 60
    while pending and time.monotonic() < deadline:
        for repository in list(pending):
            run = find_run(client, repository, revisions[repository], WORKFLOWS[repository])
            if not run:
                print(f"Waiting for {repository} {WORKFLOWS[repository]} to start", flush=True)
                continue
            print(f"{repository} {run['name']} {run['status']} {run.get('conclusion') or 'pending'} {run['html_url']}", flush=True)
            if run["status"] != "completed":
                continue
            pending.remove(repository)
            if run.get("conclusion") != "success":
                failures.append(repository)
                try:
                    collect_failure_diagnostics(client, repository, run["id"])
                except Exception as error:
                    print(f"Could not collect {repository} diagnostics: {error}", flush=True)
        if pending:
            time.sleep(30)
    failures.extend(sorted(pending))
    if failures:
        raise RuntimeError("These project checks did not pass: " + ", ".join(failures) + ". The v2 tag was not created")


def expected_assets() -> set[str]:
    assets = set()
    for target in ("x86_64", "i386", "arm64", "armv7", "armv6"):
        assets.update({f"cno-linux-{target}.tar.gz", f"cno-linux-minimal-{target}.tar.gz"})
    for target in ("x86_64", "i386", "arm64", "armv7", "armv6", "mips", "mipsel", "mips64", "riscv64", "armv5"):
        assets.update({f"cno-linux-musl-{target}.tar.gz", f"cno-linux-musl-dynamic-{target}.tar.gz"})
    assets.update({"cno-macos-x86_64.tar.gz", "cno-macos-arm64.tar.gz", "cno-windows-x64.zip",
                   "cno-windows-arm64.zip", "SHA256SUMS.txt"})
    return assets


def create_release_tag(client: GitHub, token_file: Path) -> None:
    package = json.loads(git("cno-cli", "show", "HEAD:package.json"))
    if package.get("version") != VERSION:
        raise RuntimeError(f"package.json must declare version {VERSION}")
    sha = git("cno-cli", "rev-parse", "HEAD")
    remote_tag = remote_tag_commit(client)
    if remote_tag is not None:
        if remote_tag != sha:
            raise RuntimeError(f"Remote tag v{VERSION} points to {remote_tag}, expected {sha}")
        print(f"Remote tag v{VERSION} already points to {sha}; resuming release verification.", flush=True)
    else:
        local_tag = subprocess.run(
            ["git", "-C", str(ROOT), "rev-parse", "--verify", f"refs/tags/v{VERSION}^{{commit}}"],
            text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        if local_tag.returncode == 0:
            if local_tag.stdout.strip() != sha:
                raise RuntimeError(f"Local tag v{VERSION} points to a different commit")
        else:
            git("cno-cli", "tag", "-a", f"v{VERSION}", sha, "-m", f"cno-cli v{VERSION}")
        print(git("cno-cli", "push", "origin", f"refs/tags/v{VERSION}", token_file=token_file), flush=True)
        print(f"Pushed annotated tag v{VERSION} at {sha}", flush=True)

    deadline = time.monotonic() + 6 * 60 * 60
    while time.monotonic() < deadline:
        data = client.json(f"/repos/{OWNER}/cno-cli/actions/runs?head_sha={sha}&per_page=100")
        runs = [run for run in data.get("workflow_runs", [])
                if run.get("name") == "Release" and run.get("event") == "push" and run.get("head_branch") == f"v{VERSION}"]
        runs.sort(key=lambda run: (run.get("run_attempt", 0), run.get("updated_at", "")), reverse=True)
        if not runs:
            print(f"Waiting for Release workflow v{VERSION} to start", flush=True)
            time.sleep(30)
            continue
        run = runs[0]
        print(f"Release {run['status']} {run.get('conclusion') or 'pending'} {run['html_url']}", flush=True)
        if run["status"] == "completed":
            if run.get("conclusion") != "success":
                try:
                    collect_failure_diagnostics(client, "cno-cli", run["id"])
                finally:
                    raise RuntimeError(f"Release workflow failed. Diagnostics are under {STATE_DIR / 'logs'}")
            release = client.json(f"/repos/{OWNER}/cno-cli/releases/tags/v{VERSION}")
            actual = {asset["name"] for asset in release.get("assets", [])}
            expected = expected_assets()
            missing = sorted(expected - actual)
            extra = sorted(actual - expected)
            if release.get("tag_name") != f"v{VERSION}" or missing or extra:
                raise RuntimeError(f"Published assets differ. Missing={missing}; extra={extra}")
            print(f"Published {release['tag_name']} with all {len(actual)} assets: {release['html_url']}", flush=True)
            return
        time.sleep(30)
    raise TimeoutError("Timed out waiting for the v2 release workflow")


def worker(secret_dir: Path) -> None:
    token_file = secret_dir / "token"
    token = token_file.read_text().strip()
    client = GitHub(token)
    askpass = secret_dir / "askpass"
    askpass.write_text("#!/bin/sh\ncase \"$1\" in\n  *sername*) printf '%s\\n' x-access-token ;;\n  *) cat \"$CNO_RELEASE_TOKEN_FILE\" ;;\nesac\n")
    askpass.chmod(0o700)
    os.environ["GIT_ASKPASS"] = str(askpass)
    os.environ["CNO_RELEASE_TOKEN_FILE"] = str(token_file)
    os.environ["GIT_TERMINAL_PROMPT"] = "0"
    print(f"Release v{VERSION} started at {time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}", flush=True)
    verify_token(client, token_file)
    remote_tag = remote_tag_commit(client)
    if remote_tag is None:
        revisions = prepare_and_push(client, token_file)
    else:
        head = git("cno-cli", "rev-parse", "HEAD")
        if remote_tag != head:
            raise RuntimeError(f"Remote tag v{VERSION} points to {remote_tag}, local cno-cli HEAD is {head}")
        package = json.loads(git("cno-cli", "show", "HEAD:package.json"))
        if package.get("version") != VERSION:
            raise RuntimeError(f"Remote tag v{VERSION} points to a commit without package version {VERSION}")
        print(f"Remote tag v{VERSION} matches local HEAD; resuming CI and release checks.", flush=True)
        revisions = root_submodule_revisions()
    wait_for_project_checks(client, revisions)
    create_release_tag(client, token_file)
    print(f"Release v{VERSION} completed at {time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}", flush=True)


def start_background(source_token_file: Path | None = None) -> None:
    local_checks()
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    if PID_FILE.exists():
        try:
            os.kill(int(PID_FILE.read_text()), 0)
            print(f"Release already running as PID {PID_FILE.read_text().strip()}")
            print(f"Log: {LOG_FILE}")
            return
        except (ValueError, ProcessLookupError, PermissionError):
            PID_FILE.unlink(missing_ok=True)
    token = (source_token_file.read_text().strip() if source_token_file is not None else
             getpass.getpass("GitHub token (contents/workflows write, Actions read; hidden input): "))
    if not token:
        raise RuntimeError("A GitHub token is required to push workflow fixes and publish v2")
    secret_dir = Path(tempfile.mkdtemp(prefix="cno-release-v2-"))
    secret_dir.chmod(0o700)
    token_file = secret_dir / "token"
    token_file.write_text(token)
    token_file.chmod(0o600)
    del token

    pid = os.fork()
    if pid:
        PID_FILE.write_text(f"{pid}\n")
        print(f"Release started as PID {pid}. You can close this terminal.")
        print("Use python3 scripts/release-v2.py --status to check progress.")
        print(f"Log: {LOG_FILE}")
        return

    os.setsid()
    with LOG_FILE.open("a", buffering=1) as log:
        os.dup2(log.fileno(), 1)
        os.dup2(log.fileno(), 2)
        os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
        os.chdir(ROOT)
        while not PID_FILE.exists():
            time.sleep(0.05)
        try:
            worker(secret_dir)
        except BaseException:
            traceback.print_exc()
            raise SystemExit(1)
        finally:
            shutil.rmtree(secret_dir, ignore_errors=True)
            PID_FILE.unlink(missing_ok=True)
    os._exit(0)


def show_status() -> None:
    if PID_FILE.exists():
        pid = int(PID_FILE.read_text())
        try:
            os.kill(pid, 0)
            print(f"Release is running as PID {pid}")
        except ProcessLookupError:
            print("Release process has stopped")
            if LOG_FILE.exists():
                print("\n".join(LOG_FILE.read_text(errors="replace").splitlines()[-30:]))
    else:
        print("No release process is running")
        if LOG_FILE.exists():
            print("\n".join(LOG_FILE.read_text(errors="replace").splitlines()[-30:]))
    print(f"Log: {LOG_FILE}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--status", action="store_true")
    mode.add_argument("--logs", action="store_true")
    mode.add_argument("--start", action="store_true")
    mode.add_argument("--diagnostics", nargs=2, metavar=("REPOSITORY", "RUN_ID"))
    mode.add_argument("--rerun", nargs=2, metavar=("REPOSITORY", "RUN_ID"))
    parser.add_argument("--token-file", type=Path, help="Read the token inside the script without displaying it")
    args = parser.parse_args()
    if args.check:
        local_checks()
    elif args.status:
        show_status()
    elif args.logs:
        print(LOG_FILE.read_text(errors="replace") if LOG_FILE.exists() else "No release log exists yet")
    elif args.diagnostics:
        repository, run_id = args.diagnostics
        if repository not in WORKFLOWS or not run_id.isdigit() or args.token_file is None:
            parser.error("--diagnostics requires a known repository, numeric run ID, and --token-file")
        collect_failure_diagnostics(GitHub(args.token_file.read_text()), repository, int(run_id))
    elif args.rerun:
        repository, run_id = args.rerun
        if repository not in WORKFLOWS or not run_id.isdigit() or args.token_file is None:
            parser.error("--rerun requires a known repository, numeric run ID, and --token-file")
        client = GitHub(args.token_file.read_text())
        status, body, _ = client.request(
            f"/repos/{OWNER}/{repository}/actions/runs/{run_id}/rerun", method="POST")
        if status != 201:
            raise RuntimeError(f"GitHub rerun request returned HTTP {status}: {body.decode(errors='replace')}")
        print(f"Requested a fresh run of {repository} Actions run {run_id}.")
    else:
        if Path.cwd().resolve() != ROOT:
            raise RuntimeError(f"Run from the repository root: cd {ROOT}")
        start_background(args.token_file)


if __name__ == "__main__":
    main()
