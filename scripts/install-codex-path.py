#!/usr/bin/env python3
"""Manage AI Manager's macOS login-shell Codex path shim.

On macOS, login shells (`bash -lc`, `/bin/sh -lc`, `/bin/dash -lc`, `tcsh -l`)
run `/usr/libexec/path_helper`, which places `/etc/paths.d/homebrew`
(`/opt/homebrew/bin`) ahead of `~/.local/bin` when no personal `~/.bash_profile`
or `~/.profile` prepends `~/.local/bin`. That caused bare `codex` in login
Bash/sh to resolve `/opt/homebrew/bin/codex` and bypass AI Manager's managed
`~/.local/bin/codex` wrapper.

This installer manages only two administrator-owned paths on Darwin:
  - /opt/aimgr-codex-bin/codex     (Codex-only dispatcher shim, mode 0755)
  - /etc/paths.d/50-aimgr-codex    (sorts ahead of `homebrew`, mode 0644)

No personal shell files, vendor binaries, or running sessions are touched.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import platform
import pwd
import stat
import subprocess
import sys
import tempfile

SHIM_DIR = Path("/opt/aimgr-codex-bin")
PATHS_D_ENTRY_NAME = "50-aimgr-codex"
WRAPPER_MARKER = "# Managed by AI Manager: default-codex-approval-policy-v1"
SYSTEM_SHIM_MARKER = "# Managed by AI Manager: system-codex-path-shim-v1"
MAX_INSPECT_BYTES = 64 * 1024


def _shell_single_quote(value: str) -> str:
    return "'" + str(value).replace("'", "'\\''") + "'"


def _sync_directory(directory: Path) -> None:
    fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise RuntimeError(message)


def _default_paths_d_dir() -> Path:
    return Path(os.path.realpath("/etc")) / "paths.d"


def _validate_admin_dir(directory: Path, label: str) -> None:
    info = directory.lstat()
    _require(
        stat.S_ISDIR(info.st_mode)
        and not stat.S_ISLNK(info.st_mode)
        and info.st_uid == 0
        and (info.st_mode & 0o022) == 0,
        f"{label} ({directory}) is not a root-owned non-writable directory",
    )


def _ensure_admin_dir(directory: Path, label: str) -> None:
    _validate_admin_dir(directory.parent, f"parent of {label}")
    if not directory.exists() and not directory.is_symlink():
        directory.mkdir(mode=0o755)
        os.chmod(directory, 0o755)
        if os.geteuid() == 0:
            os.chown(directory, 0, 0)
        _sync_directory(directory.parent)
    _validate_admin_dir(directory, label)


def _write_atomic_root_file(target: Path, content: bytes, mode: int) -> bool:
    """Atomically write a root-owned regular file; exact no-op if unchanged."""
    try:
        info = target.lstat()
    except FileNotFoundError:
        info = None

    if info is not None:
        _require(
            stat.S_ISREG(info.st_mode) and not stat.S_ISLNK(info.st_mode),
            f"refusing to replace non-regular path {target}",
        )
        if (
            info.st_uid == 0
            and stat.S_IMODE(info.st_mode) == mode
            and target.read_bytes() == content
        ):
            return False

    fd, staged_name = tempfile.mkstemp(prefix=f".{target.name}.aimgr-", dir=target.parent)
    staged = Path(staged_name)
    try:
        with os.fdopen(fd, "wb") as out:
            os.fchmod(out.fileno(), mode)
            if os.geteuid() == 0:
                os.fchown(out.fileno(), 0, 0)
            out.write(content)
            out.flush()
            os.fsync(out.fileno())
        os.replace(staged, target)
        _sync_directory(target.parent)
        return True
    finally:
        if staged.exists():
            staged.unlink()


def _resolve_user_bin_dir(user: pwd.struct_passwd, bin_dir: str | None) -> Path:
    _require(user.pw_uid > 0, "choose an ordinary non-root user")
    home_real = Path(user.pw_dir).resolve()
    if bin_dir is None:
        resolved = (home_real / ".local" / "bin").resolve()
    else:
        _require(
            os.path.isabs(bin_dir) and not any(ch in bin_dir for ch in ("\n", "\r", "\x00")),
            f"invalid --bin-dir {bin_dir!r}",
        )
        resolved = Path(bin_dir).resolve()
        _require(
            resolved == home_real or resolved.is_relative_to(home_real),
            f"--bin-dir ({resolved}) must stay inside {user.pw_name}'s home directory ({home_real})",
        )
    return resolved


def is_managed_user_codex_wrapper(bin_dir: Path, expected_uid: int) -> bool:
    wrapper = bin_dir / "codex"
    try:
        info = wrapper.lstat()
    except OSError:
        return False
    if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
        return False
    if info.st_uid != expected_uid:
        return False
    if info.st_size <= 0 or info.st_size > MAX_INSPECT_BYTES:
        return False
    try:
        text = wrapper.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return False
    return WRAPPER_MARKER in text and SYSTEM_SHIM_MARKER not in text


def render_system_codex_shim(
    *,
    shim_dir: Path,
    installed_uid: int,
    installed_bin_dir: Path,
    id_bin: str = "/usr/bin/id",
) -> str:
    self_dir = _shell_single_quote(str(shim_dir))
    self_file = _shell_single_quote(str(shim_dir / "codex"))
    uid_lit = _shell_single_quote(str(installed_uid))
    bin_lit = _shell_single_quote(str(installed_bin_dir))
    id_lit = _shell_single_quote(id_bin)
    return "\n".join([
        "#!/bin/sh",
        SYSTEM_SHIM_MARKER,
        f"# Compatible skip marker for older AI Manager releases: {WRAPPER_MARKER}",
        "# Routes macOS login-shell bare `codex` lookups ahead of Homebrew to AI Manager's",
        "# managed user-level Codex wrapper without altering shell dotfiles or vendor binaries.",
        "set -eu",
        f"aimgr_self_dir={self_dir}",
        f"aimgr_self_file={self_file}",
        f"aimgr_installed_uid={uid_lit}",
        f"aimgr_installed_bin={bin_lit}",
        "aimgr_is_runnable_candidate() {",
        "  cand=$1",
        '  [ -n "$cand" ] || return 1',
        '  [ -f "$cand" ] && [ -x "$cand" ] || return 1',
        '  if [ "$cand" -ef "$aimgr_self_file" ]; then',
        "    return 1",
        "  fi",
        "  return 0",
        "}",
        f'aimgr_uid="$({id_lit} -u)"',
        'if [ "$aimgr_uid" -ne 0 ]; then',
        '  if [ -n "${XDG_BIN_HOME:-}" ]; then',
        '    if aimgr_is_runnable_candidate "$XDG_BIN_HOME/codex"; then',
        '      exec "$XDG_BIN_HOME/codex" "$@"',
        "    fi",
        "  fi",
        '  if [ -n "${HOME:-}" ]; then',
        '    if aimgr_is_runnable_candidate "$HOME/.local/bin/codex"; then',
        '      exec "$HOME/.local/bin/codex" "$@"',
        "    fi",
        "  fi",
        '  if [ "$aimgr_uid" = "$aimgr_installed_uid" ]; then',
        '    if aimgr_is_runnable_candidate "$aimgr_installed_bin/codex"; then',
        '      exec "$aimgr_installed_bin/codex" "$@"',
        "    fi",
        "  fi",
        "fi",
        'aimgr_rest="${PATH:-}:"',
        'while [ -n "$aimgr_rest" ]; do',
        '  aimgr_dir=${aimgr_rest%%:*}',
        '  aimgr_rest=${aimgr_rest#*:}',
        '  [ -n "$aimgr_dir" ] || continue',
        '  if [ "$aimgr_dir" = "$aimgr_self_dir" ] || [ "$aimgr_dir" -ef "$aimgr_self_dir" ]; then',
        "    continue",
        "  fi",
        '  if aimgr_is_runnable_candidate "$aimgr_dir/codex"; then',
        '    exec "$aimgr_dir/codex" "$@"',
        "  fi",
        "done",
        "printf 'codex: command not found\\n' >&2",
        "exit 127",
        "",
    ])


def read_path_helper_entries(path_helper: str = "/usr/libexec/path_helper") -> list[str]:
    result = subprocess.run(
        ["/bin/sh", "-c", f'eval "$({_shell_single_quote(path_helper)} -s)" && printf "%s" "$PATH"'],
        env={"LC_ALL": "C"},
        capture_output=True,
        text=True,
        timeout=10,
    )
    _require(result.returncode == 0, f"path_helper check failed: {result.stderr.strip()}")
    return [entry for entry in result.stdout.split(":") if entry]


def verify_path_helper_order(
    shim_dir: Path,
    *,
    path_helper_entries_fn=read_path_helper_entries,
) -> tuple[bool, str | None]:
    try:
        entries = path_helper_entries_fn()
    except Exception as error:
        return False, str(error)
    target = str(shim_dir)
    if target not in entries:
        return False, f"path_helper PATH does not include {target}"
    shim_idx = entries.index(target)
    for vendor_dir in ("/opt/homebrew/bin",):
        if vendor_dir in entries and shim_idx >= entries.index(vendor_dir):
            return False, f"path_helper places {vendor_dir} ahead of {target}"
    return True, None


def ensure_codex_login_path(
    *,
    user: pwd.struct_passwd,
    bin_dir: str | None = None,
    apply: bool = False,
    shim_dir: Path = SHIM_DIR,
    paths_d_dir: Path | None = None,
    system_name: str | None = None,
    path_helper_entries_fn=read_path_helper_entries,
    id_bin: str = "/usr/bin/id",
) -> dict:
    current_system = system_name if system_name is not None else platform.system()
    if current_system != "Darwin":
        return {"ok": True, "changed": False, "skipped": "non_darwin"}

    resolved_bin_dir = _resolve_user_bin_dir(user, bin_dir)
    resolved_paths_d = paths_d_dir if paths_d_dir is not None else _default_paths_d_dir()
    shim_file = shim_dir / "codex"
    paths_d_file = resolved_paths_d / PATHS_D_ENTRY_NAME
    expected_paths_d = f"{shim_dir}\n".encode("utf-8")
    wrapper_active = is_managed_user_codex_wrapper(resolved_bin_dir, user.pw_uid)

    if not wrapper_active:
        # Either Codex is not installed or managed administrator policy removed/restored
        # the user wrapper. Keep system login-shell PATH free of our shim too.
        paths_exists = paths_d_file.exists() or paths_d_file.is_symlink()
        shim_exists = shim_file.exists() or shim_file.is_symlink()
        if not apply:
            if paths_exists or shim_exists:
                return {
                    "ok": False,
                    "changed": False,
                    "active": False,
                    "reason": (
                        f"managed Codex login-shell shim still present at {paths_d_file} / {shim_file} "
                        f"while {resolved_bin_dir / 'codex'} is not an AI Manager wrapper"
                    ),
                }
            return {"ok": True, "changed": False, "active": False, "skipped": "wrapper_not_active"}

        _require(os.geteuid() == 0, "updating the managed Codex login-shell path shim requires root")
        changed = False
        if paths_exists:
            info = paths_d_file.lstat()
            _require(
                stat.S_ISREG(info.st_mode) and not stat.S_ISLNK(info.st_mode) and info.st_uid == 0,
                f"refusing to remove unmanaged {paths_d_file}",
            )
            _require(
                paths_d_file.read_bytes() == expected_paths_d,
                f"refusing to remove modified {paths_d_file}",
            )
            paths_d_file.unlink()
            _sync_directory(resolved_paths_d)
            changed = True
        if shim_exists:
            info = shim_file.lstat()
            _require(
                stat.S_ISREG(info.st_mode) and not stat.S_ISLNK(info.st_mode) and info.st_uid == 0,
                f"refusing to remove unmanaged {shim_file}",
            )
            text = shim_file.read_text(encoding="utf-8")
            _require(SYSTEM_SHIM_MARKER in text, f"refusing to remove non-AI Manager file {shim_file}")
            shim_file.unlink()
            _sync_directory(shim_dir)
            try:
                shim_dir.rmdir()
                _sync_directory(shim_dir.parent)
            except OSError:
                pass
            changed = True
        return {"ok": True, "changed": changed, "active": False, "removed": changed}

    expected_shim = render_system_codex_shim(
        shim_dir=shim_dir,
        installed_uid=user.pw_uid,
        installed_bin_dir=resolved_bin_dir,
        id_bin=id_bin,
    ).encode("utf-8")

    def inspect_installed() -> tuple[bool, str | None]:
        try:
            _validate_admin_dir(shim_dir, "Codex path shim directory")
        except Exception as error:
            return False, str(error)
        try:
            s_info = shim_file.lstat()
        except FileNotFoundError:
            return False, f"missing {shim_file}"
        if not (
            stat.S_ISREG(s_info.st_mode)
            and not stat.S_ISLNK(s_info.st_mode)
            and s_info.st_uid == 0
            and stat.S_IMODE(s_info.st_mode) == 0o755
        ):
            return False, f"{shim_file} has unsafe ownership, type, or mode"
        if shim_file.read_bytes() != expected_shim:
            return False, f"{shim_file} content differs from expected shim"
        try:
            p_info = paths_d_file.lstat()
        except FileNotFoundError:
            return False, f"missing {paths_d_file}"
        if not (
            stat.S_ISREG(p_info.st_mode)
            and not stat.S_ISLNK(p_info.st_mode)
            and p_info.st_uid == 0
            and stat.S_IMODE(p_info.st_mode) == 0o644
        ):
            return False, f"{paths_d_file} has unsafe ownership, type, or mode"
        if paths_d_file.read_bytes() != expected_paths_d:
            return False, f"{paths_d_file} content differs from expected entry"
        return verify_path_helper_order(shim_dir, path_helper_entries_fn=path_helper_entries_fn)

    if not apply:
        ok, reason = inspect_installed()
        return {
            "ok": ok,
            "changed": False,
            "active": True,
            "shimPath": str(shim_file),
            "pathsDPath": str(paths_d_file),
            **({"reason": reason} if reason else {}),
        }

    _require(os.geteuid() == 0, "installing the managed Codex login-shell path shim requires root")
    _ensure_admin_dir(shim_dir, "Codex path shim directory")
    _validate_admin_dir(resolved_paths_d, "macOS paths.d directory")
    shim_changed = _write_atomic_root_file(shim_file, expected_shim, 0o755)
    paths_changed = _write_atomic_root_file(paths_d_file, expected_paths_d, 0o644)
    ok, reason = inspect_installed()
    _require(ok, reason or "installed Codex login-shell path shim failed verification")
    return {
        "ok": True,
        "changed": bool(shim_changed or paths_changed),
        "active": True,
        "shimPath": str(shim_file),
        "pathsDPath": str(paths_d_file),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--check", action="store_true")
    parser.add_argument("--user", default=os.environ.get("SUDO_USER") or os.environ.get("USER"))
    parser.add_argument("--bin-dir", default=None)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)

    try:
        _require(bool(args.user), "--user is required")
        user = pwd.getpwnam(args.user)
        result = ensure_codex_login_path(user=user, bin_dir=args.bin_dir, apply=args.apply)
        if args.json:
            print(json.dumps(result, indent=2))
        elif not result["ok"] and result.get("reason"):
            print(result["reason"], file=sys.stderr)
        return 0 if result["ok"] else 1
    except Exception as error:
        print(f"Codex login-shell path shim error: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
