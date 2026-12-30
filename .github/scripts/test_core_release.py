import hashlib
import importlib.util
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('core_release', ROOT / 'scripts/core_release.py')
core = importlib.util.module_from_spec(spec)
spec.loader.exec_module(core)


class CoreReleaseTests(unittest.TestCase):
    def test_release_requires_one_version_and_no_private_source(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            files = {'Cargo.toml': '[workspace.package]\nversion="0.37.0"',
                     'sidecar/src/version.ts': 'export const SIDECAR_VERSION = "0.37.0";',
                     'app/src/state/app.ts': 'clientName: "chauffeur-app 0.37.0"'}
            for name in ('app/package.json', 'sidecar/package.json', 'app/src-tauri/tauri.conf.json'):
                files[name] = '{"version":"0.37.0"}'
            for name, content in files.items():
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content)
            self.assertEqual(core.validate(root, '0.37.0'), '0.37.0')
            with self.assertRaisesRegex(ValueError, 'not requested'):
                core.validate(root, '0.36.0')
            (root / 'distribution').mkdir()
            with self.assertRaisesRegex(ValueError, 'public source'):
                core.validate(root)
            (root / 'distribution').rmdir()
            (root / 'app/package.json').write_text('{"version":"0.30.0"}')
            with self.assertRaisesRegex(ValueError, 'Synchronize'):
                core.validate(root)

    def test_core_can_release_the_version_this_checkout_declares(self):
        # A version pull request fails here, before it merges, rather than once the packages build.
        self.assertTrue(core.assets(core.version(ROOT)))

    def test_only_three_plain_numbers_name_a_release_and_1_0_0_is_one(self):
        self.assertIn(Path('target/release/Chauffeur-Core-1.0.0.dmg'), core.assets('1.0.0'))
        for value in ('1.0', 'v1.0.0', '1.0.0-beta.1', '01.0.0'):
            with self.subTest(value), self.assertRaisesRegex(ValueError, 'Invalid Core version'):
                core.assets(value)

    def github(self, *, draft=None):
        """A fake `gh`: the releases of the repository, answering 404 to a draft looked up by tag."""
        releases = [draft] if draft else []
        calls = []

        def run(*args):
            calls.append(args)
            if args[1:3] == ('api', '--paginate'):
                return json.dumps([releases])
            if args[1:3] == ('api', '--method'):
                return '{}'
            if args[1] == 'api' and '/matching-refs/' in args[2]:
                return '[]'
            if args[1] == 'api' and '/contents/' in args[2]:
                return '[workspace.package]\nversion="0.37.0"'
            if args[1] == 'api' and '/commits/' in args[2]:
                return json.dumps({'sha': 'a' * 40})
            if args[1] == 'api' and '/releases/tags/' in args[2]:
                # GitHub does not return a draft by its tag.
                found = [r for r in releases if not r['draft'] and args[2].endswith('/' + r['tag_name'])]
                if not found:
                    raise subprocess.CalledProcessError(1, args)
                return json.dumps(found[0])
            if args[1:3] == ('release', 'create'):
                releases.append(self.release(draft=True))
            if args[1:3] == ('release', 'edit'):
                releases[0]['draft'] = False
            return ''
        return run, calls, releases

    def release(self, *, draft):
        return {'tag_name': 'core-v0.37.0', 'draft': draft, 'assets': [
            {'name': p.name, 'size': p.stat().st_size,
             'digest': 'sha256:' + hashlib.sha256(p.read_bytes()).hexdigest()} for p in core.assets('0.37.0')]}

    def packages(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        before = Path.cwd()
        os.chdir(folder.name)
        self.addCleanup(os.chdir, before)
        paths = core.assets('0.37.0')
        for archive, checksum in zip(paths[::2], paths[1::2]):
            archive.parent.mkdir(parents=True, exist_ok=True)
            archive.write_bytes(b'package')
            checksum.write_text(f'{hashlib.sha256(b"package").hexdigest()}  {archive.name}\n')
        return paths

    def test_core_publishes_its_own_tag_without_replacing_the_legacy_latest(self):
        paths = self.packages()
        run, calls, releases = self.github()
        with patch.object(core, 'run', side_effect=run):
            core.publish('0.37.0', 'a' * 40, Path('notes.md'))
        mutations = [c for c in calls if c[1] == 'release']
        self.assertEqual(len(mutations), 2)
        for call in mutations:
            self.assertIn('core-v0.37.0', call)
            self.assertIn('--latest=false', call)
        self.assertFalse(releases[0]['draft'])
        paths[0].write_bytes(b'tampered')
        with self.assertRaisesRegex(ValueError, 'Invalid Core checksum'):
            core.verify_assets('0.37.0')

    def test_a_draft_left_by_an_earlier_run_is_published_without_creating_another(self):
        self.packages()
        run, calls, releases = self.github(draft=self.release(draft=True))
        with patch.object(core, 'run', side_effect=run):
            core.publish('0.37.0', 'a' * 40, Path('notes.md'))
        self.assertEqual([c[2] for c in calls if c[1] == 'release'], ['edit'])
        self.assertEqual(len(releases), 1)
        self.assertFalse(releases[0]['draft'])

    def test_a_published_core_release_is_left_as_it_is(self):
        self.packages()
        run, calls, releases = self.github(draft=self.release(draft=False))
        with patch.object(core, 'run', side_effect=run):
            core.publish('0.37.0', 'a' * 40, Path('notes.md'))
        self.assertEqual([c for c in calls if c[1] == 'release'], [])

    def test_a_core_draft_with_other_files_is_not_published(self):
        self.packages()
        draft = self.release(draft=True)
        draft['assets'].pop()
        run, calls, _ = self.github(draft=draft)
        with patch.object(core, 'run', side_effect=run), self.assertRaisesRegex(ValueError, 'missing or unexpected'):
            core.publish('0.37.0', 'a' * 40, Path('notes.md'))
        self.assertEqual([c for c in calls if c[1] == 'release'], [])

    def test_core_can_never_publish_a_different_source_version(self):
        with patch.object(core, 'verify_assets', return_value=[]), patch.object(core, 'run', return_value='[workspace.package]\nversion="0.30.0"'):
            with self.assertRaisesRegex(ValueError, 'source'):
                core.publish('0.37.0', 'a' * 40, Path('notes.md'))

    @unittest.skipUnless((ROOT / '.github/workflows/build-core.yml').is_file(),
                         'an edition built from Core packages itself with its own workflow')
    def test_only_desktop_builds_outside_pull_requests_receive_defaults(self):
        workflow = (ROOT / '.github/workflows/build-core.yml').read_text()
        self.assertIn('CORE_DEFAULTS:\n        required: false', workflow)
        guarded = "github.event_name != 'pull_request' && secrets.CORE_DEFAULTS || ''"
        self.assertEqual(workflow.count(guarded), 2)
        for name in ('package.sh', 'package-linux-desktop.sh'):
            script = (ROOT / 'scripts' / name).read_text()
            self.assertLess(script.index('source scripts/package-defaults.sh'), script.index('cargo build'))
        self.assertNotIn('package-defaults', (ROOT / 'scripts/package-linux.sh').read_text())

    def test_invalid_desktop_defaults_stop_packaging_without_printing_credentials(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'settings.toml'
            def load(text):
                path.write_text(text)
                return subprocess.run(['bash', '-ec', 'source scripts/package-defaults.sh; printf %s "$CHAUFFEUR_DEFAULTS"'],
                                      cwd=ROOT, env={**os.environ, 'CHAUFFEUR_DEFAULTS_FILE': str(path)},
                                      capture_output=True, text=True)
            valid = ('[mobile]\nrelay = "wss://relay.example"\ngoogle_access = true\n'
                     '[office]\ngoogle_client_id = "test"\ngoogle_client_secret = "test"')
            self.assertEqual(load(valid).stdout, valid)
            for value in ('[office\ngoogle_client_secret = "private"', '[mobile]\ngoogle_access = "private"',
                          '[mobile]\nrelay = "https://private.example"'):
                result = load(value)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('private', result.stdout + result.stderr)
