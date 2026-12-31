"""Remove installed releases over a week old that nothing on this machine uses.

Arguments: the releases folder and the release just installed. A release is in use while a running
program or a saved setting names it. Claude's per-account settings name the release that wrote them,
and a resumed session reads them again. Prime names it in each session's journal. If any of that
can't be read, every release stays.
"""
import fcntl
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

WEEK = 7 * 24 * 3600
NAMED = re.compile(rb"/releases/([a-f0-9]{40})")
FOLDER = re.compile(r"(?:\.(?:building|incomplete)-)?([a-f0-9]{40})(?:-\d+)?")
# Folders that hold settings, and how many levels below each one to read.
SETTINGS = [
    (".aimgr", 5), (".claude", 0), (".codex", 1), (".pi", 2), (".prime", 5), (".hermes", 1),
    (".config/herdr", 4), (".local/state/herdr", 4), (".config/pod-dashboard", 2), (".config/systemd", 3),
    (".local/bin", 0), (".", 0), ("Library/LaunchAgents", 0), ("/Library/LaunchAgents", 0),
    ("/Library/LaunchDaemons", 0), ("/etc/systemd/system", 1), ("/etc/cron.d", 0),
]
SUFFIXES = {"", ".json", ".jsonl", ".toml", ".yaml", ".yml", ".plist", ".service", ".timer", ".conf", ".sh", ".js", ".mjs", ".py"}
# What sessions wrote or downloaded under an account's folder, and the records of who started each one (a busy Mac has
# over 150,000, one file each). None of it starts a program.
CONTENT = {"projects", "sessions", "session-owners", "conversations", "brain", "plugins", "skills", "pod-skill-projects", "cache",
           "node_modules", ".git", "file-history", "shell-snapshots", "tasks", "todos", "telemetry", "Library"}
# A copy of an account's settings for one start, with that session's skill list. A resume writes its own, and a session
# still running has its release in its command line.
SKILL_SETTINGS = ".aimgr-user-hooks-skills-"


def named_in(folder, depth, accounts):
    found = set()
    try:
        entries = list(os.scandir(folder))
    except (FileNotFoundError, NotADirectoryError):
        return found
    for entry in entries:
        try:
            if entry.is_dir(follow_symlinks=False):
                if depth and not (accounts and entry.name in CONTENT):
                    found |= named_in(entry.path, depth - 1, accounts)
            elif entry.is_file() and Path(entry.name).suffix in SUFFIXES and "_history" not in entry.name \
                    and not entry.name.startswith(SKILL_SETTINGS):
                found.update(NAMED.findall(Path(entry.path).read_bytes()))
        except FileNotFoundError:
            continue  # A session replaced or removed it.
    return found


def output(*command):
    result = subprocess.run(command, capture_output=True, timeout=60)
    if not result.stdout:
        raise RuntimeError(f"{command[0]} listed nothing")
    return result.stdout


def main():
    root, current = Path(sys.argv[1]), sys.argv[2]
    old = [(path, match[1]) for path in root.iterdir()
           if (match := FOLDER.fullmatch(path.name)) and match[1] != current
           and path.is_dir() and not path.is_symlink() and time.time() - path.stat().st_mtime > WEEK]
    if not old:
        return
    lock = os.open(root, os.O_RDONLY)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)  # The nightly cleanup may be sharing files between releases.
    used = set()
    for folder, depth in SETTINGS:
        used |= named_in(Path.home() / folder, depth, folder == ".aimgr")
    used.update(NAMED.findall(subprocess.run(["crontab", "-l"], capture_output=True, timeout=10).stdout))
    # Read last, so a session that started meanwhile counts.
    used.update(NAMED.findall(output("ps", "-axww", "-o", "command=")))
    used.update(NAMED.findall(output("lsof", "-nP", "-w", "-u", str(os.getuid()), "-Fn")))
    removed = 0
    for path, commit in old:
        if commit.encode() in used:
            continue
        # Off its real name first, so a removal cut short never looks like an installed release.
        doomed = path if path.name.startswith(".") else path.rename(root / f".incomplete-{commit}-{os.getpid()}")
        shutil.rmtree(doomed)
        removed += 1
    print(f"Removed {removed} releases over a week old")


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
        sys.exit(f"Old releases kept: {exc}")
