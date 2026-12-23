"""Runs shell steps exactly as ci.yml holds them, and checks how its jobs and gates are wired."""

import json
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
JOBS = yaml.safe_load((ROOT / ".github/workflows/ci.yml").read_text())["jobs"]
OFF = {"BROWSER_JOBS": "0", "TEST_WINDOWS": "false", "TEST_MACOS": "false", "NPM_PACKAGE": "false", "CHANGESETS": "false"}
CLI = {"BROWSER_JOBS": "4", "TEST_WINDOWS": "true", "TEST_MACOS": "true", "NPM_PACKAGE": "true", "CHANGESETS": "true"}
BAD_BROWSER_JOBS = ["-1", "5", "1.5", ""]


def step(job, name):
    return next(item for item in JOBS[job]["steps"] if item.get("name") == name)


class Case(unittest.TestCase):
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
        """Run it the way GitHub does when a step sets no shell."""
        script = step(job, name)["run"]
        return subprocess.run(["bash", "-e", "-c", script], cwd=self.dir, env={**os.environ, **env}, text=True, capture_output=True)

    def check(self, result, message):
        """Expect success for None, else a failure that says `message`."""
        output = result.stdout + result.stderr
        if message is None:
            self.assertEqual(result.returncode, 0, output)
        else:
            self.assertNotEqual(result.returncode, 0, output)
            self.assertIn(message, output)


class Settings(Case):
    def test_settings_match_the_repository(self):
        cli = ["test:e2e", "test:platform", "pack:check"]
        cases = [
            # name, settings, scripts besides verify, has a changeset config, error
            ("nothing extra", OFF, [], False, None),
            ("one browser job", {**OFF, "BROWSER_JOBS": "1"}, ["test:e2e"], False, None),
            ("everything", CLI, cli, True, None),
            ("Windows only", {**OFF, "TEST_WINDOWS": "true"}, ["test:platform"], False, None),
            ("macOS only", {**OFF, "TEST_MACOS": "true"}, ["test:platform"], False, None),
            ("test:e2e is gone", CLI, cli[1:], True, "test:e2e script do not agree: setting true, repository false"),
            ("test:e2e is not run", OFF, ["test:e2e"], False, "test:e2e script do not agree: setting false, repository true"),
            ("test:platform is gone", CLI, ["test:e2e", "pack:check"], True, "test:platform script do not agree"),
            ("test:platform is not run", OFF, ["test:platform"], False, "test:platform script do not agree"),
            ("pack:check is gone", CLI, cli[:2], True, "pack:check script do not agree"),
            ("pack:check is not run", OFF, ["pack:check"], False, "pack:check script do not agree"),
            ("the changeset config is gone", CLI, cli, False, "config.json do not agree: setting true, repository false"),
            ("changesets are not checked", OFF, [], True, "config.json do not agree: setting false, repository true"),
            *((f"browser-jobs {value!r}", {**CLI, "BROWSER_JOBS": value}, cli, True, "whole number from 0 to 4") for value in BAD_BROWSER_JOBS),
        ]
        for name, settings, scripts, changesets, error in cases:
            with self.subTest(name):
                self.setUp()
                self.write("package.json", {"scripts": dict.fromkeys(["verify", *scripts], "true")})
                if changesets:
                    self.write(".changeset/config.json", "{}")
                self.check(self.run_step("verify", "Check settings against the repository", settings), error)

    def test_package_json_must_be_readable_and_have_verify(self):
        for content in ["", "not JSON", "{}", '{"scripts":{"build":"true"}}']:
            with self.subTest(content):
                self.write("package.json", content)
                self.check(self.run_step("verify", "Check settings against the repository", OFF), "needs a verify script")


class Result(Case):
    ALL = dict.fromkeys(["verify", "browser", "windows", "macos", "minimum-node", "dependency-review", "changeset"], "success")
    NONE = {**dict.fromkeys(ALL, "skipped"), "verify": "success", "dependency-review": "success"}

    def result(self, settings, results):
        needs = {job: {"result": result} for job, result in results.items()}
        return self.run_step("result", "Require the expected result from every job", {**settings, "NEEDS_JSON": json.dumps(needs)})

    def test_expected_results(self):
        self.check(self.result(CLI, self.ALL), None)
        self.check(self.result(OFF, self.NONE), None)
        for value in "123":
            self.check(self.result({**OFF, "BROWSER_JOBS": value}, {**self.NONE, "browser": "success"}), None)

    def test_an_enabled_job_must_succeed(self):
        for job in self.ALL:
            for result in ["skipped", "cancelled", "failure", None]:
                with self.subTest(job=job, result=result):
                    self.check(self.result(CLI, {**self.ALL, job: result}), f"{job}: expected success")

    def test_a_disabled_job_must_be_skipped(self):
        for job in [job for job, result in self.NONE.items() if result == "skipped"]:
            for result in ["success", "cancelled", "failure", None]:
                with self.subTest(job=job, result=result):
                    self.check(self.result(OFF, {**self.NONE, job: result}), f"{job}: expected skipped")

    def test_each_setting_controls_its_own_job(self):
        jobs = {"BROWSER_JOBS": "browser", "TEST_WINDOWS": "windows", "TEST_MACOS": "macos", "NPM_PACKAGE": "minimum-node", "CHANGESETS": "changeset"}
        for setting, job in jobs.items():
            with self.subTest(setting):
                self.check(self.result({**OFF, setting: CLI[setting]}, {**self.NONE, job: "success"}), None)

    def test_a_bad_setting_fails_whatever_the_job_did(self):
        for value in BAD_BROWSER_JOBS:
            for result in ["success", "skipped", "failure", "cancelled"]:
                with self.subTest(value=value, result=result):
                    self.check(self.result({**CLI, "BROWSER_JOBS": value}, {**self.ALL, "browser": result}), "a valid setting")

    def test_unreadable_needs_fail(self):
        for needs in ["", "not JSON", "[]", "{}"]:
            with self.subTest(needs):
                self.assertNotEqual(self.run_step("result", "Require the expected result from every job", {**OFF, "NEEDS_JSON": needs}).returncode, 0)


class Wiring(Case):
    def test_result_covers_every_job(self):
        others = set(JOBS) - {"result"}
        self.assertEqual(set(JOBS["result"]["needs"]), others)
        self.assertEqual(set(Result.ALL), others)

    def test_steps_read_the_settings_they_name(self):
        for item in [step("verify", "Check settings against the repository"), step("result", "Require the expected result from every job")]:
            settings = {name: value for name, value in item["env"].items() if name != "NEEDS_JSON"}
            self.assertEqual(settings, {name: "${{ inputs.%s }}" % name.lower().replace("_", "-") for name in OFF})

    def test_every_gate_always_runs_and_needs_every_job(self):
        gates = [("ci.yml", JOBS, "result")]
        for path in ["templates/.github/workflows/ci.yml", ".github/workflows/policy.yml"]:
            gates.append((path, yaml.safe_load((ROOT / path).read_text())["jobs"], "gate"))
        for path, jobs, gate in gates:
            with self.subTest(path):
                self.assertEqual(jobs[gate]["if"], "always()")
                self.assertEqual(set(jobs[gate]["needs"]), set(jobs) - {gate})


class Browser(Case):
    def test_the_matrix_has_every_shard(self):
        lists = json.loads(re.search(r"fromJSON\('(.*)'\)", JOBS["browser"]["strategy"]["matrix"]["job"])[1])
        self.assertEqual(lists[1:], [list(range(1, jobs + 1)) for jobs in range(1, 5)])

    def test_shard_arguments(self):
        for manager in ["npm", "bun"]:
            self.write(f"bin/{manager}", '#!/bin/sh\necho "$@"\n', 0o755)
        for manager, jobs, args in [
            ("npm", "1", "run test:e2e"),
            ("npm", "4", "run test:e2e -- --shard=2/4"),
            ("bun", "1", "run test:e2e"),
            ("bun", "4", "run test:e2e --shard=2/4"),
        ]:
            with self.subTest(manager=manager, jobs=jobs):
                env = {"PATH": f"{self.dir}/bin:{os.environ['PATH']}", "PACKAGE_MANAGER": manager, "JOB": "2", "JOBS": jobs}
                result = self.run_step("browser", "Run browser tests", env)
                self.assertEqual((result.returncode, result.stdout.strip()), (0, args))


class MinimumNode(Case):
    def pack(self, *packages):
        self.write("package.json", {"private": True, "workspaces": ["apps/*"], "scripts": {"build": "true"}})
        for package in packages:
            self.write(f"apps/{package['name']}/package.json", {"version": "1.2.3", **package})
        self.write("output", "")
        subprocess.run(["npm", "install", "--offline", "--no-audit", "--no-fund"], cwd=self.dir, check=True, capture_output=True)
        env = {"GITHUB_OUTPUT": str(self.dir / "output"), "RUNNER_TEMP": str(self.dir)}
        return self.run_step("minimum-node", "Build and pack with the development tools", env)

    def test_packs_the_public_package(self):
        self.check(self.pack({"name": "cli", "engines": {"node": ">=24.19.0 <27"}}, {"name": "site", "private": True}), None)
        self.assertEqual((self.dir / "output").read_text(), f"node=24.19.0\ntarball={self.dir}/cli-1.2.3.tgz\n")
        self.assertTrue((self.dir / "cli-1.2.3.tgz").exists())

    def test_needs_an_exact_minimum(self):
        for engines in [{"node": ">=24"}, {}]:
            with self.subTest(engines):
                self.setUp()
                self.check(self.pack({"name": "cli", "engines": engines}), "needs engines.node as >=X.Y.Z")

    def test_needs_exactly_one_public_package(self):
        engines = {"node": ">=24.19.0"}
        self.check(self.pack({"name": "a", "engines": engines}, {"name": "b", "engines": engines}), "expected one public workspace")


if __name__ == "__main__":
    unittest.main()
