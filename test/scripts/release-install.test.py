#!/usr/bin/env python3
"""Release orchestration in temporary homes; sudo, runtimes and services are fakes.

Environment tests exercise the real provisioning code with filesystem ownership
reported as root. No system runtime, provider credential or service is touched.
"""
import importlib.util
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]
CHOOSER = REPO / 'scripts/choose-runtime.py'
spec = importlib.util.spec_from_file_location('installer', REPO / 'scripts/install-claude-runtime.py')
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)
codex_path_spec = importlib.util.spec_from_file_location('codex_path', REPO / 'scripts/install-codex-path.py')
codex_path = importlib.util.module_from_spec(codex_path_spec)
codex_path_spec.loader.exec_module(codex_path)
SYSTEM = {'Darwin': 'darwin', 'Linux': 'linux'}[platform.system()]
ARCH = {'arm64': 'arm64', 'aarch64': 'arm64', 'x86_64': 'x64'}[platform.machine()]


def manifest(provider, date='2026-11-09T00:00:00Z', kind='normal-use'):
    return dict(entrypoint=provider, platform=SYSTEM, arch=ARCH,
                approval=dict(kind=kind, approvedAt=date))


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value))


def executable(path, text):
    path.write_text(text)
    path.chmod(0o755)


class EnvironmentTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'runtime'
        lstat, fstat = Path.lstat, os.fstat
        def root_stat(value):
            fields = list(value)
            fields[4] = 0
            return os.stat_result(fields)
        self.patches = [patch.object(Path, 'lstat', lambda p: root_stat(lstat(p))),
                        patch.object(os, 'fstat', lambda fd: root_stat(fstat(fd))),
                        patch.object(os, 'geteuid', lambda: 0)]
        for item in self.patches:
            item.start()
            self.addCleanup(item.stop)

    def test_missing_anchor_is_created_and_repeat_preserves_bytes_and_inode(self):
        installer.ensure_claude_environment(self.root)
        anchor = self.root / 'environment.json'
        before, inode = anchor.read_bytes(), anchor.stat().st_ino
        self.assertEqual(json.loads(before)['schema'], 1)
        self.assertEqual(stat.S_IMODE(anchor.stat().st_mode), 0o644)
        installer.ensure_claude_environment(self.root)
        self.assertEqual(anchor.read_bytes(), before)
        self.assertEqual(anchor.stat().st_ino, inode)
        self.assertFalse((self.root / 'active.json').exists())

    def test_existing_invalid_anchor_is_refused_and_preserved(self):
        installer.ensure_claude_environment(self.root)
        anchor = self.root / 'environment.json'
        anchor.write_text('{"schema":1,"id":"broken"}')
        before = anchor.read_bytes()
        with self.assertRaisesRegex(RuntimeError, 'invalid machine-local'):
            installer.ensure_claude_environment(self.root)
        self.assertEqual(anchor.read_bytes(), before)

    def test_symlink_anchor_is_refused_without_touching_target(self):
        installer.ensure_claude_environment(self.root)
        anchor = self.root / 'environment.json'
        target = self.root / 'saved.json'
        anchor.rename(target)
        before = target.read_bytes()
        anchor.symlink_to(target)
        with self.assertRaisesRegex(RuntimeError, 'unsafe machine-local'):
            installer.ensure_claude_environment(self.root)
        self.assertEqual(target.read_bytes(), before)

    def test_provisioning_respects_install_lock(self):
        installer.ensure_claude_environment(self.root)
        with (self.root / 'install.lock').open() as lock:
            installer.fcntl.flock(lock, installer.fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                installer.ensure_claude_environment(self.root)

    def test_linux_staging_stays_unprivileged_until_admission_for_each_provider(self):
        for provider in ('claude', 'codex', 'agy'):
            with self.subTest(provider=provider):
                bundle = self.root.parent / provider
                bundle.mkdir()
                policy = dict(schema=1, version='1.0.0', platform='linux', arch='x64',
                              vendorCommit='a' * 12, sourceCommit='a' * 40, settingsManifest=1)
                files = {}
                for name, role, body in ((provider, 'vendor', b'inert vendor'),
                                         ('launcher', 'launcher', b'inert launcher'),
                                         ('policy.json', 'policy', json.dumps(policy).encode())):
                    (bundle / name).write_bytes(body)
                    files[name] = dict(role=role, executable=role != 'policy', size=len(body),
                                       sha256=hashlib.sha256(body).hexdigest())
                write_json(bundle / 'approval.json', dict(manifest(provider), platform='linux', arch='x64',
                           version='1.0.0', launcher='launcher', policy='policy.json', files=files))
                runtime = self.root.parent / ('runtime-' + provider)
                user = SimpleNamespace(pw_name='test-user', pw_uid=1234)
                observations = []

                def inspect_stage(traverse_mode):
                    stage, = runtime.glob('.install-*')
                    launcher, = stage.glob('artifacts/*/launcher')
                    self.assertEqual(stat.S_IMODE(stage.stat().st_mode), traverse_mode)
                    self.assertEqual(stat.S_IMODE(launcher.stat().st_mode), 0o755)
                    self.assertEqual(list((runtime / 'artifacts').iterdir()), [])

                def inspect(*args, **kwargs):
                    command = args[0]
                    if 'installStaging:true' in command[7]:
                        inspect_stage(0o755)
                        observations.append('eligible before publication')
                        return SimpleNamespace(returncode=1 if reject else 0)
                    launcher, = (runtime / 'artifacts').glob('*/launcher')
                    self.assertEqual(stat.S_IMODE(launcher.stat().st_mode), 0o4755)
                    observations.append('published with privilege')
                    return SimpleNamespace(returncode=0)

                with patch.object(installer.platform, 'system', return_value='Linux'), \
                     patch.object(installer, 'linux_prerequisites', side_effect=lambda: inspect_stage(0o700)), \
                     patch.object(installer, 'linux_immutable'), patch.object(installer.subprocess, 'run', side_effect=inspect):
                    reject = True
                    with self.assertRaisesRegex(RuntimeError, 'failed production artifact admission'):
                        installer.install(bundle, '/bin/node', user, runtime=runtime, provider=provider)
                    self.assertEqual(list((runtime / 'artifacts').iterdir()), [])
                    self.assertEqual(list(runtime.glob('.install-*')), [])
                    reject = False
                    installer.install(bundle, '/bin/node', user, runtime=runtime, provider=provider)
                self.assertEqual(stat.S_IMODE((runtime / 'policy.lock').stat().st_mode), 0o600)
                self.assertEqual(observations, ['eligible before publication', 'eligible before publication',
                                                'published with privilege'])


class ChooserTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store, self.runtime = self.root / 'bundles', self.root / 'runtime'
        for provider in ['claude', 'codex', 'agy']:
            write_json(self.store / provider / 'approval.json', manifest(provider))

    def choose(self, provider, status):
        return subprocess.run([sys.executable, '-I', str(CHOOSER), provider,
                               str(self.store), str(self.runtime)], input=json.dumps(status),
                              capture_output=True, text=True)

    def test_mixed_bundle_directory_selects_only_requested_provider(self):
        for provider in ['claude', 'codex']:
            result = self.choose(provider, {})
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), str(self.store / provider))

    def test_usable_active_bundles_are_not_reactivated(self):
        for provider in ['claude', 'codex']:
            write_json(self.runtime / 'artifacts' / 'active' / 'approval.json', manifest(provider))
            status = dict(selected=dict(available=True), activeArtifactSet='active') if provider == 'claude' else dict(
                runtime=dict(artifactSet='active'), environmentProvisioned=True, policyReady=True)
            result = self.choose(provider, status)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, '')

    def test_missing_codex_policy_requires_installing_approved_bundle(self):
        result = self.choose('codex', dict(runtime=dict(artifactSet='active'),
                                         environmentProvisioned=True, policyReady=False))
        self.assertEqual(result.stdout.strip(), str(self.store / 'codex'))

    def test_test_only_approval_and_other_provider_cannot_supply_codex(self):
        write_json(self.store / 'codex' / 'approval.json', manifest('codex', kind='offsite-test'))
        result = self.choose('codex', {})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('no approved codex', result.stderr)

    def test_agy_runtime_is_optional_without_a_normal_use_bundle_on_this_platform(self):
        bundle = self.store / 'agy' / 'approval.json'
        for approval in (manifest('agy', kind='offsite-test'), dict(manifest('agy'), arch='other')):
            write_json(bundle, approval)
            result = self.choose('agy', dict(supported=True, runtime=None))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, '')
        write_json(bundle, manifest('agy'))
        result = self.choose('agy', dict(supported=False, runtime=None))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, '')

    def test_agy_picks_only_a_bundle_for_this_release_privacy_version(self):
        write_json(self.store / 'agy' / 'approval.json', dict(manifest('agy'), privacyAbi='agy-privacy-v6'))
        staged_early = self.choose('agy', dict(supported=True, privacyAbi='agy-privacy-v5', runtime=None))
        self.assertEqual(staged_early.returncode, 0, staged_early.stderr)
        self.assertEqual(staged_early.stdout, '')
        matching = self.choose('agy', dict(supported=True, privacyAbi='agy-privacy-v6', runtime=None))
        self.assertEqual(matching.stdout.strip(), str(self.store / 'agy'))

    def test_agy_on_a_mac_runs_from_the_bundle_folder_with_nothing_to_activate(self):
        write_json(self.store / 'agy' / 'approval.json', manifest('agy'))
        result = self.choose('agy', dict(supported=True, runsFromBundleStore=True, runtime=None))
        self.assertEqual((result.returncode, result.stdout), (0, ''), result.stderr)

    def test_agy_rejects_a_missing_runtime_report(self):
        result = self.choose('agy', {})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('gave no runtime report', result.stderr)



class CloneTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.old = root / ('a' * 40)
        self.build = root / '.building-new'
        self.wrapper = root / 'aim'
        self.wrapper.write_text(f'exec "/bin/node" "{self.old}/bin/aimgr.js" "$@"\n')
        for folder in [self.old, self.build]:
            folder.mkdir()
            for name in ('package.json', 'package-lock.json'):
                (folder / name).write_text('{}')
        (self.old / '.aimgr-release').write_text(self.old.name + '\n')
        self.src = self.old / 'node_modules'
        self.src.mkdir()
        (self.src / '.package-lock.json').write_text('{}')
        (self.src / 'package').write_text('original')
        (self.src / 'alias').symlink_to('package')

    def run_clone(self, node='/bin/node'):
        return subprocess.run([sys.executable, '-I', str(REPO / 'scripts/clone-dependencies.py'),
                               self.build, self.wrapper, node], capture_output=True).returncode

    @unittest.skipUnless(sys.platform == 'darwin', 'APFS directory clone')
    def test_independent_release(self):
        self.assertEqual(self.run_clone(), 0)
        dest = self.build / 'node_modules'
        self.assertFalse((dest / 'package').samefile(self.src / 'package'))
        (dest / 'alias').write_text('new')
        self.assertEqual((dest / 'package').read_text(), 'new')
        self.assertEqual((self.src / 'package').read_text(), 'original')

    @unittest.skipUnless(sys.platform == 'linux', 'Linux read-only dependency links')
    def test_sealed_linux_release(self):
        node = str(self.tmp.name) + '/node'
        executable(Path(node), '#!/bin/sh\necho v22\n')
        self.wrapper.write_text(self.wrapper.read_text().replace('/bin/node', node))
        self.assertNotEqual(self.run_clone(node), 0)
        package = self.src / 'package'
        self.assertTrue(package.stat().st_mode & 0o200)
        # The installer only seals fresh npm output before publication.
        marker = self.old / '.aimgr-release'
        marker.unlink()
        subprocess.run([sys.executable, '-I', str(REPO / 'scripts/clone-dependencies.py'),
                        '--seal', self.old, node], check=True)
        marker.write_text(self.old.name)
        dest = self.build / 'node_modules'

        def rejected():
            self.assertNotEqual(self.run_clone(node), 0)
            self.assertFalse(dest.exists())

        executable(Path(node), '#!/bin/sh\necho v23\n')
        rejected()
        executable(Path(node), '#!/bin/sh\necho v22\n')
        original_mode = stat.S_IMODE(package.stat().st_mode)
        package.chmod(0o644)
        rejected()
        package.write_text('tampered')
        package.chmod(original_mode)
        rejected()
        package.chmod(0o644)
        package.write_text('original')
        package.chmod(original_mode)
        alias = self.src / 'alias'
        alias.unlink()
        alias.symlink_to('../package.json')
        rejected()
        alias.unlink()
        alias.symlink_to('package')
        self.src.chmod(0o555)
        try:
            rejected()
        finally:
            self.src.chmod(0o755)
        dest.mkdir()
        (dest / 'existing').touch()
        self.assertNotEqual(self.run_clone(node), 0)
        self.assertFalse((self.build / '.aimgr-deps-seal').exists())
        shutil.rmtree(dest)
        link = self.build.parent / 'alias-parent'
        link.symlink_to(self.build.parent)
        self.build = link / self.build.name
        self.assertEqual(self.run_clone(node), 0)
        self.assertFalse(dest.is_symlink())
        self.assertTrue((dest / 'package').samefile(package))
        self.assertFalse(package.stat().st_mode & 0o222)
        if os.getuid():
            with self.assertRaises(PermissionError):
                (dest / 'alias').write_text('overwrite')
        shutil.rmtree(self.old)
        self.assertEqual((dest / 'alias').read_text(), 'original')

    def test_changed_or_incomplete_donor_uses_npm(self):
        self.assertNotEqual(self.run_clone('/other/node'), 0)
        for file in ['package-lock.json', 'package.json', '.npmrc']:
            path = self.build / file
            path.write_text('different')
            self.assertNotEqual(self.run_clone(), 0)
            if file == '.npmrc':
                path.unlink()
            else:
                path.write_text('{}')
        (self.old / '.aimgr-release').unlink()
        self.assertNotEqual(self.run_clone(), 0)
        self.assertFalse((self.build / 'node_modules').exists())


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.checkout = self.home / 'checkout'
        (self.checkout / 'scripts').mkdir(parents=True)
        for script in ['install-release.sh', 'check-install.sh']:
            shutil.copy(REPO / 'scripts' / script, self.checkout / 'scripts' / script)
        self.bin = self.home / 'bin'
        self.bin.mkdir()
        self.data = self.home / 'data'
        self.release = self.data / 'releases' / ('a' * 40)
        scripts = self.release / 'scripts'
        scripts.mkdir(parents=True)
        (self.release / '.aimgr-release').touch()
        for name in ('aimgr', 'agent-upgrade-test', 'another-package'):
            skill = self.release / 'skills' / name
            skill.mkdir(parents=True)
            (skill / 'SKILL.md').write_text(f'{name} fixture skill')
        self.env = dict(os.environ, HOME=str(self.home), AIMGR_DATA_HOME=str(self.data),
                        XDG_BIN_HOME=str(self.home / 'wrappers'), AIMGR_NODE_BIN=str(self.bin / 'node'),
                        PATH=str(self.bin) + os.pathsep + os.environ['PATH'])
        executable(self.bin / 'git', '#!/bin/sh\nprintf "%s\\n" ' + 'a' * 40 + '\n')
        executable(self.bin / 'sudo', '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n')
        executable(self.bin / 'node', '#!' + sys.executable + '''
import json, os, pathlib, sys
home = pathlib.Path(os.environ['HOME'])
if sys.argv[1].endswith('ensure-default-settings.mjs'):
    marker = home / 'default-settings-ok'
    expected_bin = os.environ.get('XDG_BIN_HOME') or str(home / '.local' / 'bin')
    args = sys.argv[2:]
    if '--bin-dir' not in args or args[args.index('--bin-dir') + 1] != expected_bin:
        sys.stderr.write('missing expected --bin-dir argument\\n')
        sys.exit(2)
    if '--apply' in args:
        with (home / 'events').open('a') as f:
            f.write('settings\\n')
        marker.write_text('ok')
        sys.exit(0)
    if '--check' in args:
        sys.exit(0 if marker.exists() else 1)
status = home / ('status-' + sys.argv[2] + '.json')
print(status.read_text() if status.exists() else '{}')
''')
        # Map only the fixed system paths into this fixture. Selection is the real code.
        shutil.copy(CHOOSER, scripts / 'choose-runtime-implementation.py')
        (scripts / 'choose-runtime.py').write_text('''import os, pathlib, runpy, sys
sys.argv[3] = str(pathlib.Path(os.environ['HOME']) / 'runtime' / sys.argv[1])
runpy.run_path(str(pathlib.Path(__file__).with_name('choose-runtime-implementation.py')), run_name='__main__')
''')
        stub = '''import json, os, pathlib, shutil, sys
home = pathlib.Path(os.environ['HOME'])
provider = pathlib.Path(__file__).stem.split('-')[1]
with (home / 'events').open('a') as log:
    log.write(provider + (' ensure' if '--ensure-environment' in sys.argv else ' activate') + '\\n')
if os.environ.get('FAIL_PROVIDER') == provider:
    sys.exit(1)
if '--ensure-environment' in sys.argv:
    anchor = home / 'environment.json'
    if not anchor.exists(): anchor.write_text('stable-local-identity')
else:
    bundle = pathlib.Path(sys.argv[1])
    root = home / 'runtime' / provider / 'artifacts' / provider
    root.mkdir(parents=True, exist_ok=True)
    shutil.copy(bundle / 'approval.json', root / 'approval.json')
    if provider == 'claude':
        status = dict(selected=dict(available=True), activeArtifactSet=provider)
    elif provider == 'codex':
        status = dict(runtime=dict(artifactSet=provider), environmentProvisioned=True, policyReady=True)
    else:
        status = dict(supported=True, runtime=dict(artifactSet=provider))
    (home / ('status-' + provider + '.json')).write_text(json.dumps(status))
'''
        for provider in ['claude', 'codex', 'agy']:
            (scripts / ('install-' + provider + '-runtime.py')).write_text(stub)
            write_json(self.data / 'runtime-bundles' / provider / 'approval.json', manifest(provider))
        write_json(self.home / 'status-agy.json', dict(supported=True, runtime=None))
        (scripts / 'install-local-bin.sh').write_text('''
printf "wrappers\\n" >> "$HOME/events"
mkdir -p "$XDG_BIN_HOME"
release="$(cd -- "$(dirname -- "$0")/.." && pwd)"
for name in aim aimgr; do
  printf '#!/bin/sh\\nexec "%s" "%s/bin/aimgr.js" "$@"\\n' "$AIMGR_NODE_BIN" "$release" > "$XDG_BIN_HOME/$name"
  chmod +x "$XDG_BIN_HOME/$name"
done
''')
        (scripts / 'follow-release.py').write_text("import os, pathlib\nwith (pathlib.Path(os.environ['HOME'])/'events').open('a') as f: f.write('services\\n')\n")
        (scripts / 'install-codex-path.py').write_text('''import os, pathlib, sys
home = pathlib.Path(os.environ['HOME'])
marker = home / 'codex-path-ok'
expected_bin = os.environ.get('XDG_BIN_HOME') or str(home / '.local' / 'bin')
args = sys.argv[1:]
if '--bin-dir' not in args or args[args.index('--bin-dir') + 1] != expected_bin:
    sys.stderr.write('missing expected --bin-dir argument\\n')
    sys.exit(2)
if '--apply' in args:
    with (home / 'events').open('a') as f:
        f.write('codex-path\\n')
    marker.write_text('ok')
    sys.exit(0)
if '--check' in args:
    sys.exit(0 if marker.exists() else 1)
sys.exit(2)
''')

    def run_install(self):
        return subprocess.run(['bash', str(self.checkout / 'scripts/install-release.sh')],
                              env=self.env, capture_output=True, text=True)

    def run_check(self):
        return subprocess.run(['bash', str(self.checkout / 'scripts/check-install.sh')],
                              env=self.env, capture_output=True, text=True)

    def test_install_and_check_only_use_aimgr_on_repeat(self):
        global_skills = self.home / '.agents/skills'
        claude_skills = self.home / '.claude/skills'
        for _ in range(2):
            result = self.run_install()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(sorted(path.name for path in global_skills.iterdir()), ['aimgr'])
            self.assertEqual(sorted(path.name for path in claude_skills.iterdir()), ['aimgr'])
            self.assertEqual((claude_skills / 'aimgr').resolve(), global_skills / 'aimgr')
            result = self.run_check()
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_install_repairs_aimgr_and_leaves_other_skills_alone(self):
        previous = self.home / '.agents/skills/agent-upgrade-test/SKILL.md'
        previous.parent.mkdir(parents=True)
        previous.write_text('previous installation')
        claude_skills = self.home / '.claude/skills'
        claude_skills.mkdir(parents=True)
        (claude_skills / 'agent-upgrade-test').symlink_to('../../.agents/skills/agent-upgrade-test')
        old_link = claude_skills / 'another-package'
        old_link.symlink_to('missing-package')
        (claude_skills / 'aimgr').symlink_to('missing-aimgr')

        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(previous.read_text(), 'previous installation')
        self.assertEqual((claude_skills / 'agent-upgrade-test' / 'SKILL.md').resolve(), previous)
        self.assertEqual(old_link.readlink(), Path('missing-package'))
        installed = claude_skills / 'aimgr' / 'SKILL.md'
        self.assertEqual(installed.read_bytes(), (self.release / 'skills/aimgr/SKILL.md').read_bytes())
        result = self.run_check()
        self.assertEqual(result.returncode, 0, result.stderr)

        installed.write_text('outdated aimgr')
        result = self.run_check()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('.agents/skills/aimgr differs from the release', result.stderr)

    def test_fresh_install_activates_runtimes_before_wrappers_and_repeat_keeps_identity(self):
        first = self.run_install()
        self.assertEqual(first.returncode, 0, first.stderr)
        events = (self.home / 'events').read_text().splitlines()
        expected_first = ['claude activate', 'codex activate', 'agy activate', 'claude ensure', 'wrappers', 'services', 'settings']
        if sys.platform == 'darwin':
            expected_first.append('codex-path')
        self.assertEqual(events, expected_first)
        anchor = self.home / 'environment.json'
        before = anchor.read_bytes()
        # A second release uses the same runtime and must retain existing grants.
        shutil.copytree(self.release, self.data / 'releases' / ('b' * 40))
        executable(self.bin / 'git', '#!/bin/sh\nprintf "%s\\n" ' + 'b' * 40 + '\n')
        (self.home / 'events').write_text('')
        again = self.run_install()
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual((self.home / 'events').read_text().splitlines(), ['claude ensure', 'wrappers', 'services', 'settings'])
        self.assertEqual(anchor.read_bytes(), before)
        # Older active Claude bundles may have no anchor; no runtime needs reactivation.
        anchor.unlink()
        (self.home / 'events').write_text('')
        repaired = self.run_install()
        self.assertEqual(repaired.returncode, 0, repaired.stderr)
        self.assertEqual(anchor.read_bytes(), before)
        self.assertEqual((self.home / 'events').read_text().splitlines(), ['claude ensure', 'wrappers', 'services', 'settings'])

    def test_new_commit_uses_clean_install_after_lock_change(self):
        # Start the prior release, then archive a new commit in this fake home.
        self.assertEqual(self.run_install().returncode, 0)
        (self.release / '.aimgr-release').write_text(self.release.name)
        modules = self.release / 'node_modules'
        modules.mkdir()
        (modules / '.package-lock.json').write_text('{}')
        (modules / 'sample').write_text('prior')
        for name in ('package.json', 'package-lock.json'):
            (self.release / name).write_text('{}')
        source = self.home / 'source'
        shutil.copytree(self.release, source, ignore=shutil.ignore_patterns('node_modules', '.aimgr-release'))
        shutil.copy(REPO / 'scripts/clone-dependencies.py', source / 'scripts')
        executable(self.bin / 'git', '''#!/bin/sh
case "$3" in
  rev-parse) cat "$HOME/commit";;
  archive) tar -cf "${5#--output=}" -C "$HOME/source" .;;
esac
''')
        executable(self.bin / 'npm', '''#!/bin/sh
test "$1" = ci || exit 1
mkdir -p node_modules
echo '{}' > node_modules/.package-lock.json
printf fresh > node_modules/sample
''')
        for commit, lock in [('b'*40, '{}'), ('c'*40, '{"changed":true}')]:
            (self.home / 'commit').write_text(commit)
            (source / 'package-lock.json').write_text(lock)
            result = self.run_install()
            self.assertEqual(result.returncode, 0, result.stderr)
            installed = self.data / 'releases' / commit / 'node_modules' / 'sample'
            cloned = sys.platform == 'darwin' and lock == '{}'
            self.assertEqual(installed.read_text(), 'prior' if cloned else 'fresh')
            self.assertEqual((modules / 'sample').read_text(), 'prior')

    def test_codex_install_failure_never_replaces_wrappers(self):
        self.env['FAIL_PROVIDER'] = 'codex'
        result = self.run_install()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((self.home / 'events').read_text().splitlines(), ['claude activate', 'codex activate'])

    def test_agy_install_failure_never_replaces_wrappers(self):
        self.env['FAIL_PROVIDER'] = 'agy'
        result = self.run_install()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((self.home / 'events').read_text().splitlines(), ['claude activate', 'codex activate', 'agy activate'])

    def test_check_requires_agy_only_if_an_approved_bundle_is_staged(self):
        bundle = self.data / 'runtime-bundles' / 'agy' / 'approval.json'
        bundle.unlink()
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        result = self.run_check()
        self.assertEqual(result.returncode, 0, result.stderr)
        write_json(bundle, manifest('agy'))
        result = self.run_check()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('is not active', result.stderr)
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        result = self.run_check()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_check_fails_when_native_default_settings_are_missing(self):
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        (self.home / 'default-settings-ok').unlink()
        result = self.run_check()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('native default permission settings are not configured', result.stderr)

    @unittest.skipUnless(sys.platform == 'darwin', 'macOS login-shell Codex path shim')
    def test_check_fails_when_codex_login_path_shim_is_missing(self):
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        (self.home / 'codex-path-ok').unlink()
        result = self.run_check()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('managed Codex login-shell path shim is not configured', result.stderr)


class CodexPathTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.opt = self.root / 'opt'
        self.opt.mkdir(mode=0o755)
        self.shim_dir = self.opt / 'aimgr-codex-bin'
        self.paths_d = self.root / 'etc' / 'paths.d'
        self.paths_d.mkdir(parents=True, mode=0o755)
        self.user_home = self.root / 'home'
        self.user_bin = self.user_home / '.local' / 'bin'
        self.user_bin.mkdir(parents=True, mode=0o755)
        self.real_uid = os.getuid()
        self.user = SimpleNamespace(pw_name='tester', pw_uid=self.real_uid, pw_gid=os.getgid(), pw_dir=str(self.user_home))
        self.wrapper = self.user_bin / 'codex'
        executable(self.wrapper, f'#!/bin/sh\n{codex_path.WRAPPER_MARKER}\nexec /opt/homebrew/bin/codex "$@"\n')

        orig_lstat = Path.lstat
        admin_roots = (self.opt, self.paths_d)

        def fake_lstat(path_obj):
            st = orig_lstat(path_obj)
            fields = list(st)
            resolved = path_obj.resolve() if path_obj.is_dir() else path_obj.parent.resolve()
            if any(resolved == ar or resolved.is_relative_to(ar) for ar in admin_roots):
                fields[4] = 0
                if stat.S_ISDIR(fields[0]):
                    fields[0] = (fields[0] & ~0o777) | 0o755
            return os.stat_result(fields)

        self.patches = [
            patch.object(Path, 'lstat', fake_lstat),
            patch.object(os, 'geteuid', lambda: 0),
            patch.object(os, 'chown', lambda *a, **kw: None),
            patch.object(os, 'fchown', lambda *a, **kw: None),
        ]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)

    def _helper_ok(self):
        return ['/usr/local/bin', '/usr/bin', str(self.shim_dir), '/opt/homebrew/bin']

    def test_apply_check_idempotent_and_path_helper_order(self):
        before = codex_path.ensure_codex_login_path(
            user=self.user, bin_dir=str(self.user_bin), apply=False,
            shim_dir=self.shim_dir, paths_d_dir=self.paths_d, system_name='Darwin',
            path_helper_entries_fn=self._helper_ok,
        )
        self.assertFalse(before['ok'])

        applied = codex_path.ensure_codex_login_path(
            user=self.user, bin_dir=str(self.user_bin), apply=True,
            shim_dir=self.shim_dir, paths_d_dir=self.paths_d, system_name='Darwin',
            path_helper_entries_fn=self._helper_ok,
        )
        self.assertTrue(applied['ok'])
        self.assertTrue(applied['changed'])
        shim_file = self.shim_dir / 'codex'
        paths_file = self.paths_d / codex_path.PATHS_D_ENTRY_NAME
        self.assertEqual(stat.S_IMODE(shim_file.stat().st_mode), 0o755)
        self.assertEqual(stat.S_IMODE(paths_file.stat().st_mode), 0o644)
        self.assertEqual(paths_file.read_text(), f'{self.shim_dir}\n')
        shim_ino, paths_ino = shim_file.stat().st_ino, paths_file.stat().st_ino

        again = codex_path.ensure_codex_login_path(
            user=self.user, bin_dir=str(self.user_bin), apply=True,
            shim_dir=self.shim_dir, paths_d_dir=self.paths_d, system_name='Darwin',
            path_helper_entries_fn=self._helper_ok,
        )
        self.assertTrue(again['ok'])
        self.assertFalse(again['changed'])
        self.assertEqual(shim_file.stat().st_ino, shim_ino)
        self.assertEqual(paths_file.stat().st_ino, paths_ino)

        checked = codex_path.ensure_codex_login_path(
            user=self.user, bin_dir=str(self.user_bin), apply=False,
            shim_dir=self.shim_dir, paths_d_dir=self.paths_d, system_name='Darwin',
            path_helper_entries_fn=self._helper_ok,
        )
        self.assertTrue(checked['ok'])

        bad_order = codex_path.ensure_codex_login_path(
            user=self.user, bin_dir=str(self.user_bin), apply=False,
            shim_dir=self.shim_dir, paths_d_dir=self.paths_d, system_name='Darwin',
            path_helper_entries_fn=lambda: ['/opt/homebrew/bin', str(self.shim_dir)],
        )
        self.assertFalse(bad_order['ok'])
        self.assertIn('ahead of', bad_order['reason'])

    def test_wrapper_absent_removes_stale_aimgr_shim_and_passes_check(self):
        codex_path.ensure_codex_login_path(
            user=self.user, bin_dir=str(self.user_bin), apply=True,
            shim_dir=self.shim_dir, paths_d_dir=self.paths_d, system_name='Darwin',
            path_helper_entries_fn=self._helper_ok,
        )
        # Simulate managed policy restoring/removing ~/.local/bin/codex.
        self.wrapper.unlink()
        stale_check = codex_path.ensure_codex_login_path(
            user=self.user, bin_dir=str(self.user_bin), apply=False,
            shim_dir=self.shim_dir, paths_d_dir=self.paths_d, system_name='Darwin',
            path_helper_entries_fn=self._helper_ok,
        )
        self.assertFalse(stale_check['ok'])
        cleaned = codex_path.ensure_codex_login_path(
            user=self.user, bin_dir=str(self.user_bin), apply=True,
            shim_dir=self.shim_dir, paths_d_dir=self.paths_d, system_name='Darwin',
            path_helper_entries_fn=self._helper_ok,
        )
        self.assertTrue(cleaned['ok'])
        self.assertTrue(cleaned['changed'])
        self.assertFalse((self.paths_d / codex_path.PATHS_D_ENTRY_NAME).exists())
        self.assertFalse((self.shim_dir / 'codex').exists())
        after_check = codex_path.ensure_codex_login_path(
            user=self.user, bin_dir=str(self.user_bin), apply=False,
            shim_dir=self.shim_dir, paths_d_dir=self.paths_d, system_name='Darwin',
            path_helper_entries_fn=self._helper_ok,
        )
        self.assertTrue(after_check['ok'])

    def test_rejects_unsafe_paths_and_non_darwin_skips(self):
        linux = codex_path.ensure_codex_login_path(
            user=self.user, bin_dir=str(self.user_bin), apply=True,
            shim_dir=self.shim_dir, paths_d_dir=self.paths_d, system_name='Linux',
        )
        self.assertTrue(linux['ok'])
        self.assertEqual(linux['skipped'], 'non_darwin')

        with self.assertRaisesRegex(RuntimeError, 'must stay inside'):
            codex_path.ensure_codex_login_path(
                user=self.user, bin_dir=str(self.root / 'outside'), apply=False,
                shim_dir=self.shim_dir, paths_d_dir=self.paths_d, system_name='Darwin',
            )
        root_user = SimpleNamespace(pw_name='root', pw_uid=0, pw_gid=0, pw_dir='/var/root')
        with self.assertRaisesRegex(RuntimeError, 'non-root'):
            codex_path.ensure_codex_login_path(
                user=root_user, apply=False,
                shim_dir=self.shim_dir, paths_d_dir=self.paths_d, system_name='Darwin',
            )

        self.shim_dir.mkdir(mode=0o755)
        (self.shim_dir / 'codex').symlink_to(self.wrapper)
        with self.assertRaisesRegex(RuntimeError, 'non-regular'):
            codex_path.ensure_codex_login_path(
                user=self.user, bin_dir=str(self.user_bin), apply=True,
                shim_dir=self.shim_dir, paths_d_dir=self.paths_d, system_name='Darwin',
                path_helper_entries_fn=self._helper_ok,
            )

    def test_rendered_shim_execution_paths(self):
        self.shim_dir.mkdir(mode=0o755)
        shim_file = self.shim_dir / 'codex'
        vendor_dir = self.root / 'homebrew' / 'bin'
        vendor_dir.mkdir(parents=True)
        xdg_dir = self.user_home / 'custom-xdg'
        xdg_dir.mkdir(parents=True)

        executable(self.user_bin / 'codex', '#!/bin/sh\nprintf "USER_WRAPPER:%s:%s:%s\\n" "$HOME" "${CODEX_HOME:-}" "$*"\n')
        executable(xdg_dir / 'codex', '#!/bin/sh\nprintf "XDG_WRAPPER:%s\\n" "$*"\n')
        executable(vendor_dir / 'codex', '#!/bin/sh\nprintf "VENDOR_FALLBACK:%s\\n" "$*"\n')

        text = codex_path.render_system_codex_shim(
            shim_dir=self.shim_dir,
            installed_uid=self.real_uid,
            installed_bin_dir=self.user_bin,
        )
        executable(shim_file, text)
        syntax = subprocess.run(['/bin/sh', '-n', str(shim_file)], capture_output=True, text=True)
        self.assertEqual(syntax.returncode, 0, syntax.stderr)

        base_path = f'{self.shim_dir}:{vendor_dir}:/usr/bin:/bin'
        # 1. Normal user $HOME/.local/bin/codex delegation
        r1 = subprocess.run([str(shim_file), 'exec', 'resume', 'tid 1'], env={'HOME': str(self.user_home), 'CODEX_HOME': '/tmp/ch1', 'PATH': base_path}, capture_output=True, text=True)
        self.assertEqual(r1.returncode, 0, r1.stderr)
        self.assertEqual(r1.stdout.strip(), f'USER_WRAPPER:{self.user_home}:/tmp/ch1:exec resume tid 1')

        # 2. Explicit XDG_BIN_HOME precedence
        r2 = subprocess.run([str(shim_file), 'resume'], env={'HOME': str(self.user_home), 'XDG_BIN_HOME': str(xdg_dir), 'PATH': base_path}, capture_output=True, text=True)
        self.assertEqual(r2.returncode, 0, r2.stderr)
        self.assertEqual(r2.stdout.strip(), 'XDG_WRAPPER:resume')

        # 3. Isolated HOME without .local/bin/codex as installed UID delegates to installed_bin_dir while keeping caller HOME/CODEX_HOME
        iso_home = self.root / 'isolated-home'
        iso_home.mkdir()
        r3 = subprocess.run([str(shim_file), 'resume', 'tid-2'], env={'HOME': str(iso_home), 'CODEX_HOME': str(iso_home / '.codex'), 'PATH': base_path}, capture_output=True, text=True)
        self.assertEqual(r3.returncode, 0, r3.stderr)
        self.assertEqual(r3.stdout.strip(), f'USER_WRAPPER:{iso_home}:{iso_home / ".codex"}:resume tid-2')

        # 4. Different UID without ~/.local/bin/codex falls through to vendor on PATH
        other_shim = self.shim_dir / 'codex'
        executable(other_shim, codex_path.render_system_codex_shim(
            shim_dir=self.shim_dir,
            installed_uid=self.real_uid + 99999,
            installed_bin_dir=self.user_bin,
        ))
        r4 = subprocess.run([str(other_shim), '--version'], env={'HOME': str(iso_home), 'PATH': base_path}, capture_output=True, text=True)
        self.assertEqual(r4.returncode, 0, r4.stderr)
        self.assertEqual(r4.stdout.strip(), 'VENDOR_FALLBACK:--version')

        # 5. Root UID (e.g. sudo keeping HOME) never runs user-owned wrapper; falls through to PATH
        fake_root_id = self.root / 'fake-id-root'
        executable(fake_root_id, '#!/bin/sh\necho 0\n')
        executable(shim_file, codex_path.render_system_codex_shim(
            shim_dir=self.shim_dir,
            installed_uid=self.real_uid,
            installed_bin_dir=self.user_bin,
            id_bin=str(fake_root_id),
        ))
        r5 = subprocess.run([str(shim_file), '--version'], env={'HOME': str(self.user_home), 'XDG_BIN_HOME': str(xdg_dir), 'PATH': base_path}, capture_output=True, text=True)
        self.assertEqual(r5.returncode, 0, r5.stderr)
        self.assertEqual(r5.stdout.strip(), 'VENDOR_FALLBACK:--version')

        # 6. No fallback codex on PATH exits 127 without recursion even with repeated/empty PATH segments
        r6 = subprocess.run([str(shim_file), '--version'], env={'HOME': str(iso_home), 'PATH': f'{self.shim_dir}::{self.shim_dir}:/usr/bin:/bin'}, capture_output=True, text=True)
        self.assertEqual(r6.returncode, 127)
        self.assertIn('codex: command not found', r6.stderr)


if __name__ == '__main__':
    unittest.main()
