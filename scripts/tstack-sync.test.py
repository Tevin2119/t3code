"""Run with python3 scripts/tstack-sync.test.py. All writes stay in a temporary tree."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest


class SyncTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name).resolve()
        self.home = base / "fixture home"
        self.home.mkdir()
        repo = Path(__file__).resolve().parents[1]
        self.pack = base / "skills/polymania"
        shutil.copytree(repo / "skills/polymania", self.pack)
        self.script = base / "scripts/tstack-sync.sh"
        self.wrapper = base / "docs/operations/machines/tstack-sync"
        for dest in (self.script, self.script.with_suffix(".py"), self.wrapper):
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(repo / dest.relative_to(base), dest)
        self.root = self.home / ".polymania/codex/skills"
        self.state = self.root.parent / ".tstack-sync/codex"

    def sync(self, *args, ok=True, profile="pm", script=None):
        command = ([sys.executable, "-I", "-B", self.script.with_suffix(".py")]
                   if os.name == "nt" else [script or self.script])
        if profile:
            command.extend(["--profile", profile, "--target", "codex"])
        env = {"HOME": str(self.home), "PATH": os.environ["PATH"],
               "CODEX_HOME": str(self.home / "other")}
        if os.name == "nt":
            env.pop("HOME")
            env.update(USERPROFILE=str(self.home), HOMEDRIVE=self.home.drive,
                       HOMEPATH=str(self.home)[len(self.home.drive):],
                       SYSTEMROOT=os.environ["SYSTEMROOT"], TEMP=str(self.home), TMP=str(self.home))
        run = subprocess.run([*command, *args], cwd=self.home, env=env,
                             text=True, capture_output=True)
        self.assertEqual(run.returncode == 0, ok, run.stdout + run.stderr)
        return run.stdout

    def test_read_only_and_explicit_targets(self):
        self.sync("--dry-run", script=self.wrapper)
        self.sync("--verify", ok=False)
        self.sync("--apply", profile=None, ok=False)
        self.sync("--pull", "--dry-run", ok=False)
        self.sync("--rename", "council=../escape", "--apply", ok=False)
        self.sync("--rename", "council=catch-up", "--apply", ok=False)
        for reserved in ("con", "prn", "aux", "nul", "com1", "lpt9", "synced"):
            self.sync("--rename", "council=" + reserved, "--apply", ok=False)
        self.assertEqual(list(self.home.iterdir()), [])
        self.sync("--apply", profile="env")
        self.assertTrue((self.home / "other/skills/council/LICENSE").is_file())
        self.assertFalse(self.root.exists())

    def test_lock_excludes_second_process_without_files(self):
        module = runpy.run_path(str(self.script.with_suffix(".py")))
        with module["lock"](self.home):
            self.sync("--dry-run", ok=False)
            self.sync("--apply", ok=False)
        self.sync("--dry-run")
        self.assertEqual(list(self.home.iterdir()), [])

    def test_exact_legacy_with_helper(self):
        dest = self.root / "babysit-pr"
        (dest / "scripts").mkdir(parents=True)
        rows = [["scripts", None]]
        for name, mode in [("SKILL.md", 0o644), ("scripts/pr-wait", 0o755)]:
            data = name.encode()
            (dest / name).write_bytes(data)
            (dest / name).chmod(mode)
            rows.append([name, [mode, hashlib.sha256(data).hexdigest()]])
        manifest = self.pack / "legacy.json"
        known = json.loads(manifest.read_text())
        known["fixture"] = {"babysit-pr": hashlib.sha256(json.dumps(sorted(rows)).encode()).hexdigest()}
        manifest.write_text(json.dumps(known))
        self.assertIn("ADOPT", self.sync("--dry-run"))
        helper = dest / "scripts/pr-wait"
        helper.write_bytes(b"scripts/pr-wait\r\n")
        self.sync("--apply", ok=False)
        helper.write_bytes(b"scripts/pr-wait")
        helper.chmod(0o444 if os.name == "nt" else 0o644)
        try:
            self.sync("--apply", ok=False)
        finally:
            helper.chmod(0o755)
        self.sync("--apply")
        self.sync("--verify")
        tx, = self.state.iterdir()
        self.sync("--rollback", tx.name)
        self.assertEqual((dest / "scripts/pr-wait").read_bytes(), b"scripts/pr-wait")

    def test_adoption_and_rollback(self):
        dest = self.root / "council"
        shutil.copytree(self.pack / "skills/council", dest)
        marker = dest / ".tstack"
        marker.write_text("tstack abcdef0\n")
        self.assertIn("ADOPT", self.sync("--dry-run"))
        self.sync("--apply")
        self.sync("--verify")
        self.sync("--apply")
        tx, = self.state.iterdir()
        self.sync("--rollback", tx.name)
        self.assertEqual(marker.read_text(), "tstack abcdef0\n")
        self.assertEqual(list(self.root.iterdir()), [dest])

    def test_unmarked_and_legacy_drift(self):
        dest = self.root / "council"
        shutil.copytree(self.pack / "skills/council", dest)
        self.assertIn("ADOPT", self.sync("--dry-run"))
        (dest / "private").write_text("local")
        self.sync("--apply", ok=False)
        (dest / ".tstack").write_text("tstack abcdef0\n")
        self.sync("--apply", ok=False)
        self.assertFalse(self.state.exists())
        self.sync("--apply", "--rename", "council=local-council")
        self.assertEqual((dest / "private").read_text(), "local")
        self.assertIn("name: local-council\n", (self.root / "local-council/SKILL.md").read_text())

    def test_checkout_line_endings_and_live_drift(self):
        for name in ("LICENSE", "README.md", "skills/council/SKILL.md"):
            source = self.pack / name
            source.write_bytes(source.read_bytes().replace(b"\r\n", b"\n").replace(b"\n", b"\r\n"))
        self.sync("--apply")
        self.sync("--verify")
        live = self.root / "council/SKILL.md"
        self.assertNotIn(b"\r\n", live.read_bytes())
        live.write_bytes(live.read_bytes().replace(b"\n", b"\r\n"))
        self.sync("--verify", ok=False)
        self.sync("--apply", ok=False)
        tx, = self.state.iterdir()
        self.sync("--rollback", tx.name, ok=False)

    @unittest.skipUnless(os.name == "nt", "Windows read-only attribute")
    def test_read_only_source(self):
        source = self.pack / "skills/council/SKILL.md"
        live = self.root / "council/SKILL.md"
        source.chmod(stat.S_IREAD)
        self.addCleanup(source.chmod, stat.S_IWRITE)
        self.sync("--apply")
        tx, = self.state.iterdir()
        self.assertTrue(live.stat().st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)
        self.sync("--verify")

        live.chmod(stat.S_IWRITE)
        self.sync("--verify", ok=False)
        self.sync("--apply", ok=False)
        self.sync("--rollback", tx.name, ok=False)
        live.chmod(stat.S_IREAD)
        self.sync("--rollback", tx.name)
        self.assertFalse(live.parent.exists())
        removed = tx / "removed/council/SKILL.md"
        self.addCleanup(removed.chmod, stat.S_IWRITE)
        self.assertTrue(removed.stat().st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)

    @unittest.skipUnless(os.name == "nt", "Windows junctions")
    def test_nested_junction(self):
        # Matching empty directories make the junction the only change.
        (self.pack / "skills/council/extra").mkdir()
        self.sync("--apply")
        tx, = self.state.iterdir()
        outside = self.home / "outside"
        outside.mkdir()
        link = self.root / "council/extra"
        link.rmdir()
        subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", link.relative_to(self.home),
                        outside.name], cwd=self.home, check=True, capture_output=True)
        try:
            self.sync("--verify", ok=False)
            self.sync("--apply", ok=False)
            self.sync("--rollback", tx.name, ok=False)
            self.assertEqual(list(outside.iterdir()), [])
        finally:
            link.rmdir()

    @unittest.skipUnless(os.name == "nt", "Windows paths")
    def test_junction_and_case_alias(self):
        self.root.mkdir(parents=True)
        alias = self.root / "Council"
        shutil.copytree(self.pack / "skills/council", alias)
        self.sync("--apply", ok=False)
        self.assertFalse(self.state.exists())
        shutil.rmtree(alias)
        outside = self.home / "outside"
        outside.mkdir()
        link = self.root / "council"
        subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", link.relative_to(self.home),
                        outside.name], cwd=self.home, check=True, capture_output=True)
        try:
            self.sync("--apply", ok=False)
            self.assertFalse(self.state.exists())
            self.assertEqual(list(outside.iterdir()), [])
        finally:
            link.rmdir()

    @unittest.skipIf(os.name == "nt", "Windows junctions covered separately")
    def test_links(self):
        self.root.parent.mkdir(parents=True)
        self.root.symlink_to(self.home)
        self.sync("--apply", ok=False)
        self.root.unlink()
        self.sync("--apply")
        (self.root / "full-stop/extra").symlink_to(self.home)
        self.sync("--apply", ok=False)

    def test_drift(self):
        self.sync("--apply")
        tx, = self.state.iterdir()
        extra = self.root / "full-stop/extra"
        extra.write_text("local")
        self.sync("--verify", ok=False)
        self.sync("--apply", ok=False)
        self.sync("--rollback", tx.name, ok=False)
        self.assertEqual(extra.read_text(), "local")

    def test_update_and_interrupted_swap(self):
        self.sync("--apply")
        first, = self.state.iterdir()
        path = self.root / "council/SKILL.md"
        old = path.read_bytes()
        (self.pack / "skills/council/SKILL.md").write_bytes(old + b"change\n")
        self.sync("--verify", ok=False)
        self.sync("--apply")
        tx, = set(self.state.iterdir()) - {first}
        self.assertEqual(list(json.loads((tx / "journal.json").read_text())), ["council"])
        (tx / "complete").unlink()
        path.parent.rename(tx / "stage/council")
        self.sync("--apply", ok=False)
        self.sync("--recover")
        self.assertEqual(path.read_bytes(), old)
        self.sync("--apply")
        latest, = set(self.state.iterdir()) - {first, tx}
        self.sync("--rollback", latest.name)
        self.assertEqual(path.read_bytes(), old)

    def transactions(self):
        return {tx for tx in self.state.iterdir() if tx.name != ".DS_Store"}

    def test_finder_metadata_lifecycle(self):
        self.state.mkdir(parents=True, mode=0o700)
        metadata = self.state / ".DS_Store"
        metadata.write_bytes(b"finder")
        self.sync("--dry-run")
        self.sync("--verify", ok=False)
        self.sync("--apply")
        self.sync("--verify")
        first, = self.transactions()
        path = self.root / "council/SKILL.md"
        old = path.read_bytes()
        (self.pack / "skills/council/SKILL.md").write_bytes(old + b"change\n")
        self.sync("--apply")
        tx, = self.transactions() - {first}
        (tx / "complete").unlink()
        path.parent.rename(tx / "stage/council")
        self.sync("--apply", ok=False)
        self.sync("--recover")
        self.assertEqual(path.read_bytes(), old)
        self.sync("--apply")
        latest, = self.transactions() - {first, tx}
        self.sync("--rollback", latest.name)
        self.assertEqual(path.read_bytes(), old)
        self.assertEqual(metadata.read_bytes(), b"finder")

    def test_unsafe_state_entries(self):
        self.sync("--apply")
        tx, = self.transactions()

        def snapshot():
            rows = {}
            for item in self.home.rglob("*"):
                info = item.lstat()
                data = (item.read_bytes() if stat.S_ISREG(info.st_mode) else
                        os.readlink(item) if stat.S_ISLNK(info.st_mode) else None)
                rows[item] = info.st_mode, data
            return rows

        outside = self.home / "outside"
        outside.write_bytes(b"finder")
        cases = [(".DS_Store", Path.mkdir), (".ds_store", Path.touch), ("._codex", Path.touch)]
        if os.name != "nt":
            cases += [(".DS_Store", lambda item: item.symlink_to(outside)), (".DS_Store", os.mkfifo)]
        for index, (name, create) in enumerate(cases):
            with self.subTest(name=name, index=index):
                self.sync("--verify")
                entry = self.state / name
                create(entry)
                before = snapshot()
                for mode in (["--verify"], ["--apply"], ["--recover"], ["--rollback", tx.name]):
                    self.sync(*mode, ok=False)
                    self.assertEqual(snapshot(), before)
                entry.rmdir() if entry.is_dir() else entry.unlink()


if __name__ == "__main__":
    unittest.main()
