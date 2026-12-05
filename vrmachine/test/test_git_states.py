"""Tests for scripts/git-states.py against real git and a local bare repository.

Run on Linux or in WSL:  python3 test/test_git_states.py
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts", "git-states.py")


class GitStatesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.remote = os.path.join(self.tmp.name, "remote.git")
        subprocess.run(["git", "init", "-q", "--bare", self.remote], check=True)
        self.lab_a = self.make_lab("a", {"top.sls": "base:\n  '*':\n    - labtest\n", "labtest/init.sls": "x:\n  test.nop: []\n"})
        self.lab_b = self.make_lab("b", {"local-only.sls": "y:\n  test.nop: []\n"})

    def tearDown(self):
        self.tmp.cleanup()

    def make_lab(self, name, files):
        root = os.path.join(self.tmp.name, name, "srv-salt")
        for rel, text in files.items():
            path = os.path.join(root, rel)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w") as handle:
                handle.write(text)
        return root

    def call(self, lab, *args):
        env = dict(os.environ, VRM_STATE_DIR=lab, VRM_GIT_KEY=os.path.join(os.path.dirname(lab), "key"), VRM_GIT_ALLOW_LOCAL="1")
        with open(SCRIPT, "rb") as handle:
            proc = subprocess.run([sys.executable, "-"] + list(args), stdin=handle, capture_output=True, env=env)
        self.assertEqual(proc.stderr.decode(), "")
        return json.loads(proc.stdout.decode())

    def test_full_round_trip(self):
        out = self.call(self.lab_a, "status")
        self.assertTrue(out["ok"])
        self.assertFalse(out["status"]["connected"])

        # Lab A connects to the empty repository: its states become the first commit.
        out = self.call(self.lab_a, "connect", self.remote, "main", "Rav", "rav@example.invalid")
        self.assertTrue(out["ok"], out)
        self.assertIn("first commit", out["message"])
        self.assertEqual([out["status"]["connected"], out["status"]["branch"], out["status"]["changes"]], [True, "main", []])
        self.assertTrue(out["status"]["publicKey"].startswith("ssh-ed25519 "))
        self.assertEqual(out["status"]["commits"][0]["author"], "Rav")

        # Lab B connects to the now non-empty repository: it receives the files, keeps its own.
        out = self.call(self.lab_b, "connect", self.remote, "main")
        self.assertTrue(out["ok"], out)
        self.assertIn("before-git-", out["message"])
        self.assertTrue(os.path.exists(os.path.join(self.lab_b, "labtest", "init.sls")))
        self.assertEqual(out["status"]["changes"], [{"code": "??", "path": "local-only.sls"}])
        self.assertTrue(os.stat(os.path.join(self.lab_b, "labtest", "init.sls")).st_mode & 0o004)

        # Lab A adds a state and pushes it; lab B pulls it.
        with open(os.path.join(self.lab_a, "web.sls"), "w") as handle:
            handle.write("z:\n  test.nop: []\n")
        out = self.call(self.lab_a, "commit", "Add web state")
        self.assertEqual([out["ok"], out["message"]], [True, "Committed and pushed."])
        self.assertEqual(self.call(self.lab_a, "commit", "again")["message"][:11], "Nothing new")
        out = self.call(self.lab_b, "pull")
        self.assertIn("Pulled 1 new commit.", out["message"])
        self.assertTrue(os.path.exists(os.path.join(self.lab_b, "web.sls")))
        self.assertEqual(self.call(self.lab_b, "pull")["message"], "Already up to date.")

        # Lab B pushes; lab A, now behind, commits something else and is told to pull first.
        self.assertTrue(self.call(self.lab_b, "commit", "Add local-only state")["ok"])
        with open(os.path.join(self.lab_a, "other.sls"), "w") as handle:
            handle.write("q:\n  test.nop: []\n")
        out = self.call(self.lab_a, "commit", "Add other state")
        self.assertFalse(out["ok"])
        self.assertIn("Pull first", out["error"])

        out = self.call(self.lab_a, "disconnect")
        self.assertFalse(out["status"]["connected"])
        self.assertIn("Connect a repository first", self.call(self.lab_a, "pull")["error"])

    def test_rejects_unsafe_input(self):
        for url in ["ext::sh -c id", "--upload-pack=id", "file:///etc", "http://plain.example/repo.git"]:
            out = self.call(self.lab_a, "connect", url, "main")
            self.assertFalse(out["ok"], url)
        self.assertFalse(self.call(self.lab_a, "connect", self.remote, "-bad")["ok"])
        self.assertFalse(self.call(self.lab_a, "connect", self.remote, "a..b")["ok"])
        self.assertFalse(self.call(self.lab_a, "commit", "  ")["ok"])
        self.assertFalse(os.path.isdir(os.path.join(self.lab_a, ".git")))

    def test_unreachable_repository_is_explained(self):
        out = self.call(self.lab_a, "connect", os.path.join(self.tmp.name, "missing.git"), "main")
        self.assertFalse(out["ok"])
        self.assertIn("Could not reach the repository", out["error"])
        self.assertFalse(out["status"]["connected"])


if __name__ == "__main__":
    unittest.main()
