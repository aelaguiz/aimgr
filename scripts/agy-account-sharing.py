#!/usr/bin/env python3
"""Read the signed-in plan or check the sharing setting in the native empty-workspace UI."""
import errno
import fcntl
import hashlib
import os
from pathlib import Path
import pty
import re
import select
import signal
import stat
import struct
import sys
import termios
import time
import tty

CSI = re.compile(rb'\x1b\[[0-?]*[ -/]*[@-~]')
SETTING = re.compile(rb'Enable Telemetry[ \t]+(off|on)\b', re.I)
SETUP_KEYS = {b'\r', b'\n', b'\t', b' ', b'\x1b', b'\x1b[A', b'\x1b[B', b'\x1b[C', b'\x1b[D'}
FAILURES = (b'failed to read telemetry setting from server', b'failed to propagate telemetry setting', b'failed to persist disabled telemetry setting')


class Unverified(Exception):
    pass


def checked_log(log, required=True):
    try:
        fd = os.open(log, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        if not required:
            return False
        raise Unverified("Google’s client did not produce its privacy-check log.")
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid() or info.st_size > 8 * 1024 * 1024:
            raise Unverified("Google’s privacy-check log could not be verified.")
        authenticated = synced = False
        for line in stream:
            if any(marker in line.lower() for marker in FAILURES):
                raise Unverified("Google’s client could not confirm the saved sharing preference. Check this account’s connection and retry.")
            if b'OAuth: authenticated successfully as ' in line:
                authenticated, synced = True, False
            # In the pinned 1.5.18 auth callback the experimentsRefresh loop
            # is triggered after syncTelemetryFromServer returns. The native
            # settings menu can display its initial off value before then.
            elif authenticated and b'Experiments refreshed after login' in line:
                synced = True
        if required and not synced:
            raise Unverified("Google’s client did not complete its signed-in privacy check.")
        return synced


# In 1.5.18 the welcome card's second line holds the signed-in account.
# Some plans arrive asynchronously in a cursor-only update to that cell.
def signed_in_plan(raw, owner):
    cards = list(re.finditer(rb'Antigravity CLI v?\d+\.\d+\.\d+', raw))
    if not cards:
        return None
    card = raw[cards[-1].end():]
    lines = CSI.sub(b'', card).splitlines()
    if len(lines) < 2:
        return None
    account = re.search(rb'([^\s@()]+@[^\s@()]+)(?: +\(([^()\r\n]{1,63})\))? *$', lines[1])
    if not account or hashlib.sha256(account[1].lower()).hexdigest() != owner:
        return None
    if account[2]:
        return account[2].decode('ascii', 'replace')
    # An incremental paint appends the branded tier by itself at the cursor.
    # The renderer can update other rows in this frame or the next one.
    update = re.search(rb'\x1b\[\d{1,3}C \(((?:Google (?:One )?AI|Antigravity) [A-Za-z0-9 +_-]{1,45})\)(?=[\r\n\x1b])', card)
    if update:
        return update[1].decode('ascii')


def check(command, log, console, plan_owner=None):
    log.unlink(missing_ok=True)
    fixed_size = struct.pack('HHHH', 42, 140, 0, 0)
    size = fcntl.ioctl(0, termios.TIOCGWINSZ, fixed_size) if console else fixed_size
    pid, master = pty.fork()
    if pid == 0:
        try:
            fcntl.ioctl(0, termios.TIOCSWINSZ, size)
            os.set_inheritable(3, True)
            os.execv(command[0], command)
        finally:
            os._exit(125)

    deadline = time.monotonic() + (12 if plan_owner else 30)
    recent = b''
    phase = 'startup'
    onboarding = False
    changed = False
    saved_tty = None
    ready = False
    identified_terminal = False
    try:
        while time.monotonic() < deadline:
            if ready and phase == 'waiting' and checked_log(log, required=False):
                phase = 'settings'
                recent = b''
                os.write(master, b'/config')
                time.sleep(0.12)
                os.write(master, b'\r')
            watched = [master, 0] if saved_tty and phase == 'setup' else [master]
            readable, _, _ = select.select(watched, [], [], min(0.20 if phase == "waiting" else 300, max(0, deadline - time.monotonic())))
            if master in readable:
                try:
                    chunk = os.read(master, 65536)
                except OSError as error:
                    if error.errno == errno.EIO:
                        break
                    raise
                if not chunk:
                    break
                recent = (recent + chunk)[-160000:]
                # The Mac client waits for a secondary device-attributes reply.
                # This PTY belongs to the checker, so it has no terminal emulator.
                if not identified_terminal and b'\x1b[>c' in recent:
                    os.write(master, b'\x1b[>0;0;0c')
                    identified_terminal = True
                screen = CSI.sub(b'', recent)
                setup = any(text in screen for text in (b'Choose your color scheme', b'Terms of Service', b'Data Use'))
                if plan_owner:
                    if setup:
                        raise Unverified("Account setup is incomplete.")
                    plan = signed_in_plan(recent, plan_owner)
                    if plan:
                        return plan
                    continue
                if phase == 'startup' and setup:
                    if not console:
                        raise Unverified("Finish Google’s first-run setup once with aim agy run in a terminal.")
                    sys.stderr.write("Google’s first-run setup is opening in an empty workspace. Leave optional interaction sharing off.\n")
                    sys.stderr.flush()
                    saved_tty = termios.tcgetattr(0)
                    tty.setraw(0)
                    phase = 'setup'
                    deadline = time.monotonic() + 300
                    onboarding = True
                    os.write(2, recent)
                elif phase == 'setup':
                    os.write(2, chunk)
                if phase == 'setup' and re.search(rb'>\s*\[x\]\s*Yes, I agree to help improve', screen, re.I):
                    os.write(master, b'\r')
                    recent = b''
                    continue
                if phase in ('startup', 'setup') and b'? for shortcuts' in screen:
                    if saved_tty:
                        termios.tcsetattr(0, termios.TCSADRAIN, saved_tty)
                        saved_tty = None
                        os.write(2, b'\x1b[?2004l\x1b[?1049l\x1b[?25h')
                    fcntl.ioctl(master, termios.TIOCSWINSZ, fixed_size)
                    phase = 'waiting'
                    ready = True
                    deadline = time.monotonic() + 25
                    recent = b''
                    continue
                matches = list(SETTING.finditer(screen)) if phase in ('settings', 'select', 'saving') else []
                match = matches[-1] if matches else None
                if match and match[1].lower() == b'off':
                    checked_log(log)
                    return changed or onboarding
                if match and phase == 'settings':
                    os.write(master, b'Enable Telemetry')
                    recent = b''
                    phase = 'select'
                elif phase == 'select' and re.search(rb'>\s*Enable Telemetry\s+on\b', screen, re.I):
                    os.write(master, b'\x1b[D')
                    recent = b''
                    phase = 'saving'
                    changed = True
            if 0 in readable and phase == 'setup':
                key = os.read(0, 16)
                if not key or key == b'\x03':
                    raise Unverified("Antigravity setup was cancelled.")
                if key in SETUP_KEYS:
                    os.write(master, key)
        if plan_owner:
            raise Unverified("The signed-in account plan was unavailable.")
        raise Unverified("Google’s client did not confirm that interaction sharing is off.")
    finally:
        if saved_tty:
            termios.tcsetattr(0, termios.TCSADRAIN, saved_tty)
            os.write(2, b'\x1b[?2004l\x1b[?1049l\x1b[?25h')
        # A Darwin session leader can stay in ttywait during exit while the
        # unread master is open. Release it before waiting for the child.
        os.close(master)
        try:
            if os.waitpid(pid, os.WNOHANG)[0]:
                pid = 0
            if pid:
                os.killpg(pid, signal.SIGTERM)
            end = time.monotonic() + 2
            while pid and time.monotonic() < end:
                if os.waitpid(pid, os.WNOHANG)[0]:
                    pid = 0
                    break
                time.sleep(0.05)
            if pid:
                os.killpg(pid, signal.SIGKILL)
                os.waitpid(pid, 0)
        except (ProcessLookupError, PermissionError):
            # Darwin can report EPERM for a group whose last child just exited.
            if pid and os.waitpid(pid, os.WNOHANG)[0] == 0:
                os.kill(pid, signal.SIGKILL)
            try: os.waitpid(pid, 0)
            except ChildProcessError: pass


if __name__ == '__main__':
    log = Path(sys.argv[1]) / 'privacy.log'
    def cancel(_signum, _frame):
        raise Unverified("Antigravity privacy check was interrupted.")
    signal.signal(signal.SIGTERM, cancel)
    signal.signal(signal.SIGINT, cancel)
    try:
        if sys.argv[2] == '--plan':
            if not re.fullmatch('[a-f0-9]{64}', sys.argv[3]):
                raise Unverified("Missing account identity.")
            print(check(sys.argv[4:], log, False, plan_owner=sys.argv[3]))
            sys.exit(0)
        changed = check(sys.argv[2:], log, os.isatty(0) and os.isatty(2))
        checked_log(log)
        if changed:
            if check(sys.argv[2:], log, False):
                raise Unverified("Google’s client did not retain the account privacy change.")
            checked_log(log)
    except (Unverified, OSError) as error:
        print(f"Antigravity privacy: {error}", file=sys.stderr)
        sys.exit(1)
