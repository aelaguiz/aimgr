"""Clone an installed release's dependencies into a private build on APFS."""
import ctypes
import os
from pathlib import Path
import re
import sys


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
    # One directory clone keeps distinct inodes, including for future writes.
    clonefile = ctypes.CDLL(None).clonefile
    clonefile.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint)
    dest = build / 'node_modules'
    nofollow = 1  # CLONE_NOFOLLOW
    return clonefile(os.fsencode(src), os.fsencode(dest), nofollow) == 0 and not dest.is_symlink()


if __name__ == '__main__':
    try:
        ok = sys.platform == 'darwin' and clone(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3])
    except (OSError, AttributeError, UnicodeError):
        ok = False
    sys.exit(0 if ok else 1)
