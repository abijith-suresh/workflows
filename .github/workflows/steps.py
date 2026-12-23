"""Lets the tests here run a shell step exactly as its workflow holds it."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
SHELLS = {None: ["bash", "-e"], "bash": ["bash", "--noprofile", "--norc", "-eo", "pipefail"], "python": [sys.executable]}


def load(path):
    return yaml.safe_load((ROOT / ".github/workflows" / path).read_text())


def find(jobs, job, name):
    return next(item for item in jobs[job]["steps"] if item.get("name") == name)


class StepCase(unittest.TestCase):
    jobs = {}

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)

    def write(self, path, content, mode=0o644):
        file = self.dir / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content if isinstance(content, str) else json.dumps(content))
        file.chmod(mode)

    def run_step(self, job, name, env):
        """Run it the way GitHub does. Files in bin/ stand in for real commands."""
        item = find(self.jobs, job, name)
        self.write("temp/step", item["run"])
        env = {**os.environ, "PATH": f"{self.dir}/bin:{os.environ['PATH']}", **env}
        return subprocess.run([*SHELLS[item.get("shell")], self.dir / "temp/step"], cwd=self.dir, env=env, text=True, capture_output=True)

    def check(self, result, message):
        """Expect success for None, else a failure that says `message`."""
        output = result.stdout + result.stderr
        if message is None:
            self.assertEqual(result.returncode, 0, output)
        else:
            self.assertNotEqual(result.returncode, 0, output)
            self.assertIn(message, output)
