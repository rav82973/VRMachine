#!/usr/bin/env python3
"""VRMachine helper: Git source control for the Salt state tree on the master.

VRMachine pipes this file to the master and runs it as root:

    python3 - status
    python3 - key
    python3 - connect <url> <branch> [commit name] [commit email]
    python3 - pull
    python3 - commit <message>
    python3 - disconnect

It prints one JSON object. /srv/salt itself is the Git working folder, so what
you pull is what the master serves to the minion.

Access to private repositories uses an SSH key that is created on the master
(/root/.ssh/vrmachine_git). You add its public half to the repository as a
deploy key, so no password or token is ever stored in the lab.
"""
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time

ROOT = os.environ.get("VRM_STATE_DIR", "/srv/salt")
KEY = os.environ.get("VRM_GIT_KEY", "/root/.ssh/vrmachine_git")
ALLOW_LOCAL = os.environ.get("VRM_GIT_ALLOW_LOCAL") == "1"    # tests only

URL_OK = re.compile(r"^(https://|ssh://|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:)[A-Za-z0-9@:/._~+%-]+$")
BRANCH_OK = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$")


class Fail(Exception):
    pass


def last_line(text):
    lines = [line for line in (text or "").strip().splitlines() if line.strip()]
    return lines[-1].strip() if lines else ""


def git(*args, check=True, timeout=120):
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_SSH_COMMAND"] = (
        "ssh -i %s -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new" % KEY
    )
    try:
        proc = subprocess.run(["git", "-C", ROOT] + list(args), capture_output=True, text=True, env=env, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise Fail("git %s took longer than %d seconds." % (args[0], timeout))
    if check and proc.returncode != 0:
        raise Fail(last_line(proc.stderr) or last_line(proc.stdout) or "git %s failed." % args[0])
    return proc


def ensure_git():
    if shutil.which("git"):
        return
    env = dict(os.environ, DEBIAN_FRONTEND="noninteractive")
    subprocess.run(["apt-get", "-y", "-o", "DPkg::Lock::Timeout=120", "install", "git"], capture_output=True, env=env)
    if not shutil.which("git"):
        raise Fail("git is not installed on the master and could not be installed.")


def public_key(create):
    pub = KEY + ".pub"
    if not os.path.exists(KEY) and create:
        os.makedirs(os.path.dirname(KEY), mode=0o700, exist_ok=True)
        comment = "vrmachine@" + socket.gethostname()
        proc = subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", KEY], capture_output=True, text=True)
        if proc.returncode != 0:
            raise Fail("Could not create the SSH key: " + last_line(proc.stderr))
    if os.path.exists(pub):
        with open(pub) as handle:
            return handle.read().strip()
    return ""


def is_repo():
    return os.path.isdir(os.path.join(ROOT, ".git"))


def current_branch():
    proc = git("symbolic-ref", "--short", "HEAD", check=False)
    return proc.stdout.strip() if proc.returncode == 0 else ""


def fix_permissions():
    """The master runs as the unprivileged "salt" user and must be able to read the states."""
    for folder, _dirs, files in os.walk(ROOT):
        try:
            os.chmod(folder, os.stat(folder).st_mode | 0o555)
            for name in files:
                path = os.path.join(folder, name)
                if not os.path.islink(path):
                    os.chmod(path, os.stat(path).st_mode | 0o444)
        except OSError:
            pass


def status():
    info = {
        "gitInstalled": bool(shutil.which("git")),
        "connected": False,
        "remote": "",
        "branch": "",
        "publicKey": public_key(create=False),
        "changes": [],
        "ahead": 0,
        "behind": 0,
        "commits": [],
        "folder": ROOT,
    }
    if not info["gitInstalled"] or not is_repo():
        return info
    info["branch"] = current_branch()
    remote = git("remote", "get-url", "origin", check=False)
    if remote.returncode == 0:
        info["remote"] = remote.stdout.strip()
        info["connected"] = True
    for line in git("status", "--porcelain", check=False).stdout.splitlines():
        if len(line) > 3:
            info["changes"].append({"code": line[:2].strip() or "M", "path": line[3:]})
    counts = git("rev-list", "--left-right", "--count", "HEAD...@{upstream}", check=False)
    if counts.returncode == 0 and len(counts.stdout.split()) == 2:
        info["ahead"], info["behind"] = (int(part) for part in counts.stdout.split())
    log = git("log", "-n", "8", "--pretty=format:%h%x09%an%x09%ar%x09%s", check=False)
    if log.returncode == 0:
        for line in log.stdout.splitlines():
            parts = line.split("\t", 3)
            if len(parts) == 4:
                info["commits"].append({"id": parts[0], "author": parts[1], "when": parts[2], "subject": parts[3]})
    return info


def connect(url, branch, name="", email=""):
    if not (URL_OK.match(url) or (ALLOW_LOCAL and os.path.isabs(url))):
        raise Fail("Use an SSH address (git@github.com:you/repo.git) or an https:// address.")
    if not BRANCH_OK.match(branch) or ".." in branch:
        raise Fail("That is not a valid branch name.")
    ensure_git()
    public_key(create=True)
    os.makedirs(ROOT, exist_ok=True)
    if not is_repo():
        git("init", "-q")
    if not git("rev-parse", "--verify", "--quiet", "HEAD", check=False).stdout.strip():
        git("symbolic-ref", "HEAD", "refs/heads/" + branch)    # no commits yet: just name the branch
    host = socket.gethostname()
    git("config", "user.name", name or "VRMachine lab")
    git("config", "user.email", email or ("vrmachine@" + host))
    if git("remote", "get-url", "origin", check=False).returncode == 0:
        git("remote", "set-url", "origin", url)
    else:
        git("remote", "add", "origin", url)

    fetch = git("fetch", "origin", check=False, timeout=90)
    if fetch.returncode != 0:
        reason = last_line(fetch.stderr)
        git("remote", "remove", "origin", check=False)
        hint = ""
        if "Permission denied" in fetch.stderr or "publickey" in fetch.stderr:
            hint = " Add the public key shown in VRMachine to the repository as a deploy key (with write access) and try again."
        raise Fail("Could not reach the repository: %s.%s" % (reason.rstrip("."), hint))

    has_commits = git("rev-parse", "--verify", "--quiet", "HEAD", check=False).returncode == 0
    remote_has = git("rev-parse", "--verify", "--quiet", "refs/remotes/origin/" + branch, check=False).returncode == 0
    if remote_has and not has_commits:
        backup = ""
        if any(entry != ".git" for entry in os.listdir(ROOT)):
            backup = "%s.before-git-%s" % (ROOT.rstrip("/"), time.strftime("%Y%m%d-%H%M%S"))
            shutil.copytree(ROOT, backup, ignore=shutil.ignore_patterns(".git"))
        git("reset", "-q", "--hard", "origin/" + branch)
        git("branch", "-q", "--set-upstream-to=origin/" + branch, branch)
        message = "Connected. %s now holds the repository's files." % ROOT
        if backup:
            message += " Files that were only in the lab were kept and show up as changes; a copy of the old folder is in %s." % backup
    elif remote_has:
        if current_branch() != branch:
            raise Fail("The lab folder is on branch '%s'. Connect with that branch name, or switch branches in a root terminal." % current_branch())
        git("branch", "-q", "--set-upstream-to=origin/" + branch, branch)
        message = "Connected. Use Pull to bring in the repository's changes."
    else:
        git("add", "-A")
        if git("diff", "--cached", "--quiet", check=False).returncode != 0 or not has_commits:
            git("commit", "-q", "--allow-empty", "-m", "Salt states from the VRMachine lab")
        push = git("push", "-q", "-u", "origin", "HEAD:refs/heads/" + branch, check=False, timeout=90)
        if push.returncode != 0:
            raise Fail("Connected for reading, but the first push failed: %s. A deploy key needs write access to push." % last_line(push.stderr).rstrip("."))
        message = "Connected. The lab's states were pushed to the repository as the first commit."
    fix_permissions()
    return message


def need_remote():
    if not is_repo() or git("remote", "get-url", "origin", check=False).returncode != 0:
        raise Fail("Connect a repository first.")
    branch = current_branch()
    if not branch:
        raise Fail("The lab folder is not on a branch. Fix it in a root terminal on the master.")
    return branch


def pull():
    branch = need_remote()
    before = git("rev-parse", "--verify", "--quiet", "HEAD", check=False).stdout.strip()
    proc = git("pull", "-q", "--ff-only", "origin", branch, check=False, timeout=90)
    if proc.returncode != 0:
        text = proc.stderr
        if "would be overwritten" in text:
            raise Fail("Pull stopped: files changed in the lab would be overwritten. Commit and push them first.")
        if "Not possible to fast-forward" in text or "divergent" in text or "diverging" in text:
            raise Fail("The lab and the repository both have new commits. Sort it out in a root terminal on the master (git pull --rebase).")
        raise Fail("Pull failed: " + (last_line(text) or "unknown error"))
    fix_permissions()
    after = git("rev-parse", "--verify", "--quiet", "HEAD", check=False).stdout.strip()
    if before == after:
        return "Already up to date."
    count = git("rev-list", "--count", "%s..%s" % (before, after), check=False).stdout.strip() if before else ""
    return "Pulled %s new commit%s. The States tab now shows the repository's states." % (count or "the", "" if count == "1" else "s")


def commit(message):
    branch = need_remote()
    message = (message or "").strip()
    if not message:
        raise Fail("Write a short commit message.")
    git("add", "-A")
    committed = False
    if git("diff", "--cached", "--quiet", check=False).returncode != 0:
        git("commit", "-q", "-m", message[:500])
        committed = True
    push = git("push", "-q", "-u", "origin", "HEAD:refs/heads/" + branch, check=False, timeout=90)
    if push.returncode != 0:
        text = push.stderr
        if "rejected" in text or "fetch first" in text or "non-fast-forward" in text:
            raise Fail("The repository has newer commits. Pull first, then push again.")
        raise Fail("Push failed: " + (last_line(text) or "unknown error"))
    return "Committed and pushed." if committed else "Nothing new to commit; the repository is up to date with the lab."


def disconnect():
    if is_repo():
        git("remote", "remove", "origin", check=False)
    return "Disconnected. The files and their history stay in %s." % ROOT


def main():
    args = sys.argv[1:]
    command = args[0] if args else "status"
    try:
        message = ""
        if command == "status":
            pass
        elif command == "key":
            public_key(create=True)
            message = "The SSH key is ready."
        elif command == "connect" and len(args) >= 3:
            message = connect(args[1], args[2], *(args[3:5]))
        elif command == "pull":
            message = pull()
        elif command == "commit" and len(args) >= 2:
            message = commit(args[1])
        elif command == "disconnect":
            message = disconnect()
        else:
            raise Fail("Unknown command.")
        print(json.dumps({"ok": True, "message": message, "status": status()}))
    except Fail as problem:
        try:
            current = status()
        except Exception:    # keep the original error if status also fails
            current = None
        print(json.dumps({"ok": False, "error": str(problem), "status": current}))


main()
