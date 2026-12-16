#!/usr/bin/env python3
"""Install a previously reviewed Antigravity bundle on Linux x64.

A Mac needs no install: AI Manager runs the newest approved bundle in
~/.local/share/aimgr/runtime-bundles under a Seatbelt policy it generates.

The bundle must contain its existing normal-use approval and all approved
files. Stage by default. --activate selects the bundle for future launches.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import platform
import pwd

REPO = Path(__file__).resolve().parent.parent
RUNTIME = Path('/opt/aimgr-agy-runtime')
spec = importlib.util.spec_from_file_location('aimgr_runtime_installer', REPO / 'scripts/install-claude-runtime.py')
common = importlib.util.module_from_spec(spec)
spec.loader.exec_module(common)


def activate_agy(_user, target, runtime, published):
    # Each launch applies its own native policy. Publishing the selector leaves
    # other launches and their immutable artifact sets in place.
    selector = {'schema': 1, 'artifactSet': target.name}
    common.write_atomic(runtime / 'active.json', (json.dumps(selector) + '\n').encode(), published)


def install(bundle, node, user, activate=False, runtime=RUNTIME):
    common.require((platform.system(), platform.machine()) == ('Linux', 'x86_64'),
                   'Antigravity runtime installation is for Linux x64; a Mac runs the bundle where it is')
    return common.install(bundle, node, user, activate, runtime, provider='agy', activate_bundle=activate_agy)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('bundle', type=Path)
    parser.add_argument('--node', required=True)
    parser.add_argument('--user', default=os.environ.get('SUDO_USER'))
    parser.add_argument('--activate', action='store_true', help='select the verified bundle for future launches')
    args = parser.parse_args()
    try:
        common.require(args.user is not None and Path(args.node).is_absolute(),
                       'an ordinary runtime user and absolute Node executable are required')
        print(json.dumps(install(args.bundle, args.node, pwd.getpwnam(args.user), args.activate)))
    except Exception as error:
        detail = str(error) if isinstance(error, RuntimeError) else 'bundle installation could not complete safely'
        prefix = ('Antigravity runtime activation needs inspection: ' if isinstance(error, common.SelectorPublishedError)
                  else 'Antigravity runtime was not activated: ')
        parser.exit(1, prefix + detail + '.\n')
