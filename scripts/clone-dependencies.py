"""Clone an installed release's dependencies into a private build."""
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile

SEAL = '.aimgr-deps-seal'


def fingerprint(build, modules, node, fresh=False):
    """Only fresh npm output in a private build may have its permissions changed."""
    if not modules.is_dir() or modules.is_symlink() or not (modules / '.package-lock.json').is_file():
        raise ValueError('incomplete install')
    root = modules.resolve(strict=True)
    freeze = []
    digest = hashlib.sha256()
    for path in sorted(modules.rglob('*')):
        info = path.lstat()
        mode = info.st_mode
        if info.st_uid != os.getuid() or mode & 0o7000:
            raise ValueError(path)
        if stat.S_ISLNK(mode):
            value = os.readlink(path)
            if os.path.isabs(value) or root not in path.resolve(strict=True).parents:
                raise ValueError(path)
        elif stat.S_ISDIR(mode):
            value = None
        elif stat.S_ISREG(mode) and path.suffix != '.node':
            if fresh:
                if info.st_nlink != 1:
                    raise ValueError(path)
                mode &= ~0o222
                freeze.append((path, stat.S_IMODE(mode)))
            if mode & 0o222:
                raise ValueError(path)
            value = hashlib.sha256(path.read_bytes()).hexdigest()
        else:
            raise ValueError(path)
        digest.update(json.dumps([str(path.relative_to(modules)), mode, value]).encode())
    version = subprocess.check_output([node, '-v'], text=True).strip()
    inputs = [hashlib.sha256((build / name).read_bytes()).hexdigest()
              for name in ('package.json', 'package-lock.json', '.npmrc') if (build / name).exists()]
    # Validate the entire installation before making regular files read-only.
    for path, mode in freeze:
        path.chmod(mode)
    return json.dumps([node, version, inputs, digest.hexdigest()])


def seal(build, node):
    if (build / '.aimgr-release').exists():
        return False
    value = fingerprint(build, build / 'node_modules', node, fresh=True)
    with (build / SEAL).open('x') as f:
        f.write(value)
    return True


def link_linux(build, src, node):
    if (src.parent / SEAL).is_symlink():
        return False
    expected = (src.parent / SEAL).read_text()

    def check_directory(directory, names):
        # copytree preserves modes. Reject a directory we could not clean up on failure.
        info = os.lstat(directory)
        if not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o700 != 0o700:
            raise ValueError(directory)
        return ()

    # Check the actual staged tree. Discard partial links before falling back to npm.
    with tempfile.TemporaryDirectory(dir=build) as tmp:
        staged = Path(tmp) / 'node_modules'
        shutil.copytree(src, staged, symlinks=True, copy_function=os.link, ignore=check_directory)
        if fingerprint(build, staged, node) != expected:
            return False
        pending = Path(tmp) / SEAL
        pending.write_text(expected)
        staged.rename(build / 'node_modules')
        pending.rename(build / SEAL)
    return True


def clone(build, wrapper, node):
    # Only trust the active immutable release under this installation root.
    match = re.search(r'^exec "([^"]+)" "([^"]+)/bin/aimgr\.js" "\$@"$',
                      wrapper.read_text(), re.MULTILINE)
    if not match or match[1] != node:
        return False
    old = Path(match[2])
    if (old.parent.resolve() != build.parent.resolve() or not re.fullmatch('[a-f0-9]{40}', old.name)
            or old.is_symlink() or (old / '.aimgr-release').read_text().strip() != old.name):
        return False
    for name in ('package.json', 'package-lock.json', '.npmrc'):
        if name == '.npmrc' and not (build / name).exists() and not (old / name).exists():
            continue
        if (build / name).read_bytes() != (old / name).read_bytes():
            return False
    src = old / 'node_modules'
    if src.is_symlink() or not (src / '.package-lock.json').is_file():
        return False
    if sys.platform == "linux":
        return link_linux(build, src, node)
    # One directory clone keeps distinct inodes, including for future writes.
    clonefile = ctypes.CDLL(None).clonefile
    clonefile.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint)
    dest = build / 'node_modules'
    nofollow = 1  # CLONE_NOFOLLOW
    return clonefile(os.fsencode(src), os.fsencode(dest), nofollow) == 0 and not dest.is_symlink()


if __name__ == '__main__':
    try:
        if sys.argv[1] == '--seal':
            ok = sys.platform == 'linux' and seal(Path(sys.argv[2]), sys.argv[3])
        else:
            ok = sys.platform in ('darwin', 'linux') and clone(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3])
    except (OSError, AttributeError, ValueError, RuntimeError, subprocess.SubprocessError):
        ok = False
    sys.exit(0 if ok else 1)
