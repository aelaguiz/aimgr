#!/usr/bin/env python3
"""Read the signed-in plan or check the sharing setting in the native empty-workspace UI."""
import errno
import fcntl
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
# A hangup is a closed tab. The client ignores it, so the checker has to end the client.
CANCEL_SIGNALS = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)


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


def check(command, log, console, plan_screen=False, api_key=False):
    log.unlink(missing_ok=True)
    fixed_size = struct.pack('HHHH', 42, 140, 0, 0)
    size = fcntl.ioctl(0, termios.TIOCGWINSZ, fixed_size) if console else fixed_size
    pid, master = pty.fork()
    if pid == 0:
        try:
            fcntl.ioctl(0, termios.TIOCSWINSZ, size)
            if sys.platform == 'darwin':
                # sandbox-exec starts Google's client directly, so give it the
                # staged environment and none of this Python process's own.
                staged = os.pread(3, os.fstat(3).st_size, 0).decode().split('\0')
                os.close(3)
                os.execve(command[0], command, dict(entry.split('=', 1) for entry in staged if entry))
            os.set_inheritable(3, True)  # The Linux launcher reads its environment here.
            os.execv(command[0], command)
        finally:
            os._exit(125)

    deadline = time.monotonic() + (12 if plan_screen else 30)
    recent = b''
    phase = 'startup'
    key_setup = 'start'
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
                if plan_screen:
                    if setup:
                        raise Unverified("Account setup is incomplete.")
                    sys.stdout.buffer.write(chunk)
                    sys.stdout.buffer.flush()
                    continue
                if phase == 'startup' and setup:
                    if not console and not api_key:
                        raise Unverified("Finish Google’s first-run setup once with aim agy run in a terminal.")
                    if not api_key:
                        sys.stderr.write("Google’s first-run setup is opening in an empty workspace. Leave optional interaction sharing off.\n")
                        sys.stderr.flush()
                        saved_tty = termios.tcgetattr(0)
                        tty.setraw(0)
                    phase = 'setup'
                    deadline = time.monotonic() + 300
                    onboarding = True
                    if not api_key:
                        os.write(2, recent)
                elif phase == 'setup' and not api_key:
                    os.write(2, chunk)
                if phase == 'setup' and api_key:
                    key = None
                    if key_setup == 'start' and b'Choose your color scheme' in screen:
                        key, key_setup = b'\r', 'terms'
                    elif key_setup in ('start', 'terms') and re.search(rb'>\s*\[x\]\s*Yes, I agree to help improve', screen, re.I):
                        key, key_setup = b'\r', 'unchecked'
                    # The client redraws only the cells that change, so unticking
                    # rewrites just the box, as " ]".
                    elif key_setup == 'unchecked' and b' ]' in screen:
                        key, key_setup = b'\t', 'previous'
                    elif key_setup == 'previous' and re.search(rb'>\s*Previous\b', screen):
                        key, key_setup = b'\x1b[C', 'done'
                    elif key_setup == 'done' and re.search(rb'>\s*Done\b', screen):
                        key, key_setup = b'\r', 'finished'
                    if key:
                        os.write(master, key)
                        recent = b''
                        continue
                if phase == 'setup' and not api_key and re.search(rb'>\s*\[x\]\s*Yes, I agree to help improve', screen, re.I):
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
        if plan_screen:
            raise Unverified("The signed-in account plan was unavailable.")
        raise Unverified("Google’s client did not confirm that interaction sharing is off.")
    finally:
        # A closing tab can signal twice. The second must not interrupt this cleanup.
        signal.pthread_sigmask(signal.SIG_BLOCK, CANCEL_SIGNALS)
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
        if saved_tty:  # Last, because a closed tab makes this fail and the client must already be gone.
            termios.tcsetattr(0, termios.TCSADRAIN, saved_tty)
            os.write(2, b'\x1b[?2004l\x1b[?1049l\x1b[?25h')
        signal.pthread_sigmask(signal.SIG_UNBLOCK, CANCEL_SIGNALS)


if __name__ == '__main__':
    log = Path(sys.argv[1]) / 'privacy.log'
    def cancel(_signum, _frame):
        raise Unverified("Antigravity privacy check was interrupted.")
    for number in CANCEL_SIGNALS:
        signal.signal(number, cancel)
    try:
        if sys.argv[2] == '--plan-screen':
            check(sys.argv[3:], log, False, plan_screen=True)
            sys.exit(1)
        api_key = sys.argv[2] == '--api-key'
        command = sys.argv[3:] if api_key else sys.argv[2:]
        changed = check(command, log, os.isatty(0) and os.isatty(2), api_key=api_key)
        checked_log(log)
        if changed:
            if check(command, log, False, api_key=api_key):
                raise Unverified("Google’s client did not retain the account privacy change.")
            checked_log(log)
    except (Unverified, OSError) as error:
        print(f"Antigravity privacy: {error}", file=sys.stderr)
        sys.exit(1)
