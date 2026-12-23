"""Runs shell steps exactly as ci.yml holds them, and checks how its jobs and gates are wired."""

import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
JOBS = yaml.safe_load((ROOT / ".github/workflows/ci.yml").read_text())["jobs"]
OFF = {"BROWSER_JOBS": "0", "TEST_WINDOWS": "false", "TEST_MACOS": "false", "NPM_PACKAGE": "false", "CHANGESETS": "false"}
CLI = {"BROWSER_JOBS": "4", "TEST_WINDOWS": "true", "TEST_MACOS": "true", "NPM_PACKAGE": "true", "CHANGESETS": "true"}
BAD_BROWSER_JOBS = ["-1", "5", "1.5", ""]
TEMPLATE = (ROOT / "templates/.github/workflows/ci.yml").read_text()
SHELLS = {None: ["bash", "-e"], "bash": ["bash", "--noprofile", "--norc", "-eo", "pipefail"], "python": [sys.executable]}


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
        """Run it the way GitHub does. Files in bin/ stand in for real commands."""
        item = step(job, name)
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


class Settings(Case):
    def settings(self, settings, scripts, changesets=False, caller=TEMPLATE, ref="o/r/.github/workflows/ci.yml@refs/pull/12/merge"):
        self.setUp()
        self.write("package.json", {"scripts": scripts})
        self.write(".github/workflows/ci.yml", caller)
        if changesets:
            self.write(".changeset/config.json", "{}")
        return self.run_step("verify", "Check settings against the repository", {**settings, "WORKFLOW_REF": ref})

    def test_settings_match_the_repository(self):
        everything = dict.fromkeys(["verify", "build", "test:e2e", "test:platform", "pack:check"], "true")
        only = lambda *names: dict.fromkeys(["verify", *names], "true")
        cases = [
            # name, settings, scripts, has a changeset config, error
            ("nothing extra", OFF, only(), False, None),
            ("a build script is always fine", OFF, only("build"), False, None),
            ("one browser job", {**OFF, "BROWSER_JOBS": "1"}, only("build", "test:e2e"), False, None),
            ("everything", CLI, everything, True, None),
            ("Windows only", {**OFF, "TEST_WINDOWS": "true"}, only("test:platform"), False, None),
            ("macOS only", {**OFF, "TEST_MACOS": "true"}, only("test:platform"), False, None),
            ("browser tests need build", {**OFF, "BROWSER_JOBS": "1"}, only("test:e2e"), False, "needs a build script"),
            ("a package needs build", {**OFF, "NPM_PACKAGE": "true"}, only("pack:check"), False, "needs a build script"),
            *((f"{name} never runs", OFF, only(name), False, f"has a {name} script that never runs") for name in list(everything)[2:]),
            *((f"{name} is {script!r}", CLI, {**everything, name: script}, True, f"needs a {name} script that is not empty") for name in everything for script in ["", " \t\n", None, 1]),
            *((f"{name} is gone", CLI, {key: "true" for key in everything if key != name}, True, f"needs a {name} script") for name in everything),
            ("the changeset config is gone", CLI, everything, False, "changesets must be true exactly when"),
            ("changesets are not checked", OFF, only(), True, "changesets must be true exactly when"),
            *((f"browser-jobs {value!r}", {**CLI, "BROWSER_JOBS": value}, everything, True, "whole number from 0 to 4") for value in BAD_BROWSER_JOBS),
        ]
        for name, settings, scripts, changesets, error in cases:
            with self.subTest(name):
                self.check(self.settings(settings, scripts, changesets), error)

    def test_an_unreadable_file_fails(self):
        for path in ["package.json", ".github/workflows/ci.yml"]:
            for content in ["", "{", "[]"]:
                with self.subTest(path=path, content=content):
                    self.settings(OFF, {"verify": "true"})
                    self.write(path, content)
                    env = {**OFF, "WORKFLOW_REF": "o/r/.github/workflows/ci.yml@refs/heads/x"}
                    self.assertNotEqual(self.run_step("verify", "Check settings against the repository", env).returncode, 0)

    def test_the_gate_of_the_caller(self):
        qpdf = "  qpdf:\n    uses: ./.github/workflows/qpdf-wasm.yml\n\n"
        extra = TEMPLATE.replace("  gate:\n", qpdf + "  gate:\n")
        listed = extra.replace("needs: [ci]", "needs: [ci, qpdf]")
        skippable = "gate needs if: always()"
        only_action = "gate runs only the gate action"
        cases = [
            ("the template", TEMPLATE, None),
            ("a listed local job", listed, None),
            ("needs as a string", TEMPLATE.replace("needs: [ci]", "needs: ci"), None),
            ("needs as a block list", extra.replace("needs: [ci]", "needs:\n      - ci\n      - qpdf"), None),
            ("always() in an expression", TEMPLATE.replace("if: always()", "if: ${{ always() }}"), None),
            ("a forgotten local job", extra, "add qpdf to the needs of gate"),
            ("a forgotten job, needs as a string", extra.replace("needs: [ci]", "needs: ci"), "add qpdf to the needs of gate"),
            ("a job after the gate", TEMPLATE + "\n" + qpdf, "add qpdf to the needs of gate"),
            ("no needs", TEMPLATE.replace("    needs: [ci]\n", ""), "add ci to the needs of gate"),
            ("no gate", TEMPLATE.replace("  gate:\n", "  check:\n"), "needs a job named gate"),
            ("no if", TEMPLATE.replace("    if: always()\n", ""), skippable),
            ("not on cancel", TEMPLATE.replace("if: always()", "if: ${{ !cancelled() }}"), skippable),
            ("always() with spaces", TEMPLATE.replace("if: always()", "if: always( )"), None),
            ("a job YAML reads as true", extra.replace("qpdf", "on").replace("needs: [ci]", "needs: [ci, yes]"), "add on to the needs of gate"),
            ("a hardcoded result", TEMPLATE.replace("${{ toJSON(needs) }}", '{"ci":{"result":"success"}}'), only_action),
            ("a gate step that can be skipped", TEMPLATE.replace("        uses: abijith", "        if: false\n        uses: abijith"), only_action),
            ("a gate step that may fail", TEMPLATE.replace("        uses: abijith", "        continue-on-error: true\n        uses: abijith"), only_action),
            ("a gate job that may fail", TEMPLATE.replace("    needs: [ci]\n", "    needs: [ci]\n    continue-on-error: true\n"), only_action),
            ("a gate without the action", TEMPLATE[: TEMPLATE.index("    steps:")] + "    steps:\n      - run: 'true'\n", only_action),
            ("another action in the gate", TEMPLATE.replace("actions/gate@", "actions/other@"), only_action),
            ("a second gate step", TEMPLATE + "      - run: 'true'\n", only_action),
            ("a gate without steps", TEMPLATE[: TEMPLATE.index("    steps:")], only_action),
            ("always() and more", TEMPLATE.replace("if: always()", "if: always() && github.actor != 'x'"), skippable),
        ]
        for name, caller, error in cases:
            with self.subTest(name):
                self.check(self.settings(OFF, {"verify": "true"}, caller=caller), error)

    def test_finds_the_file_of_the_caller(self):
        for ref in ["refs/heads/feat/a@b/c.yml@d", "refs/tags/v1", "refs/pull/12/merge"]:
            with self.subTest(ref):
                self.check(self.settings(OFF, {"verify": "true"}, ref=f"o/r/.github/workflows/ci.yml@{ref}"), None)
        for file in ["other.yml", "ci.yml@nightly.yml"]:
            with self.subTest(file):
                self.check(self.settings(OFF, {"verify": "true"}, ref=f"o/r/.github/workflows/{file}@refs/heads/x"), f"No such file or directory: '.github/workflows/{file}'")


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
            settings = {name: value for name, value in item["env"].items() if name in OFF}
            self.assertEqual(settings, {name: "${{ inputs.%s }}" % name.lower().replace("_", "-") for name in OFF})

    def test_no_check_is_missing_or_optional(self):
        for job, name, command in [
            ("verify", "Verify project", '"$PACKAGE_MANAGER" run verify'),
            ("verify", "Check the installed package", "npm run pack:check"),
            ("browser", "Build", '"$PACKAGE_MANAGER" run build'),
            ("windows", "Check the project on this platform", '"$PACKAGE_MANAGER" run test:platform'),
            ("macos", "Check the project on this platform", '"$PACKAGE_MANAGER" run test:platform'),
            ("minimum-node", "Install and check the package", 'npm run pack:check -- --tarball "$TARBALL"'),
        ]:
            with self.subTest(job=job, name=name):
                self.assertEqual(step(job, name)["run"].splitlines()[-1], command)
                self.assertEqual(step(job, name).get("if"), "inputs.npm-package" if command == "npm run pack:check" else None)
        self.assertNotIn("continue-on-error:", (ROOT / ".github/workflows/ci.yml").read_text())

    def test_every_gate_always_runs_and_needs_every_job(self):
        gates = [("ci.yml", JOBS, "result")]
        for path in ["templates/.github/workflows/ci.yml", ".github/workflows/policy.yml"]:
            gates.append((path, yaml.safe_load((ROOT / path).read_text())["jobs"], "gate"))
        for path, jobs, gate in gates:
            with self.subTest(path):
                self.assertEqual(jobs[gate]["if"], "always()")
                self.assertEqual(set(jobs[gate]["needs"]), set(jobs) - {gate})
                last = jobs[gate]["steps"][-1]
                self.assertEqual({**last.get("with", {}), **last.get("env", {})}.get("needs" if gate == "gate" else "NEEDS_JSON"), "${{ toJSON(needs) }}")
                if gate == "gate":
                    self.assertRegex(last["uses"], r"/\.github/actions/gate(@|$)")


class Browser(Case):
    def test_the_matrix_has_every_shard(self):
        matrix = JOBS["browser"]["strategy"]["matrix"]["job"]
        lists = re.fullmatch(r"\$\{\{ fromJSON\('(.*)'\)\[inputs\.browser-jobs\] \}\}", matrix)
        self.assertEqual(json.loads(lists[1])[1:], [list(range(1, jobs + 1)) for jobs in range(1, 5)])
        self.assertEqual(step("browser", "Run browser tests")["env"], {"JOB": "${{ matrix.job }}", "JOBS": "${{ inputs.browser-jobs }}"})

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
                env = {"PACKAGE_MANAGER": manager, "JOB": "2", "JOBS": jobs}
                result = self.run_step("browser", "Run browser tests", env)
                self.assertEqual((result.returncode, result.stdout.strip()), (0, args))


class Server(Case):
    # Pulls fail PULL_FAILURES times. The log names the address the server was
    # really told to use, from the poll READY_AFTER on.
    DOCKER = """#!/bin/bash
echo "$*" >> docker.log
case "$1" in
  pull) (( $(grep -c ^pull docker.log) > PULL_FAILURES )) ;;
  run) [[ "$*" =~ --host\\ ([^ ]+)\\ --port\\ ([0-9]+)$ ]] && echo "Listening on ws://${BASH_REMATCH[1]}:${BASH_REMATCH[2]}/" > server.log ;;
  logs) (( $(grep -c ^logs docker.log) < READY_AFTER )) || cat server.log ;;
esac
"""

    def start(self, playwright="echo Version 1.66.0", pull_failures=0, ready_after=1):
        self.setUp()
        self.write("bin/docker", self.DOCKER, 0o755)
        self.write("bin/sleep", "#!/bin/sh\n", 0o755)
        self.write("node_modules/.bin/playwright", f"#!/bin/sh\n{playwright}\n", 0o755)
        for file in ["docker.log", "github-env"]:
            self.write(file, "")
        env = {"GITHUB_ENV": str(self.dir / "github-env"), "PULL_FAILURES": str(pull_failures), "READY_AFTER": str(ready_after)}
        result = self.run_step("browser", "Start Playwright browsers", env)
        self.calls = (self.dir / "docker.log").read_text().splitlines()
        self.exported = (self.dir / "github-env").read_text()
        return result

    def test_starts_on_loopback_and_exports_that_address(self):
        for options in [{}, {"pull_failures": 2}, {"ready_after": 30}]:
            with self.subTest(options):
                self.check(self.start(**options), None)
                self.assertEqual(self.exported, "PW_TEST_CONNECT_WS_ENDPOINT=ws://127.0.0.1:17321/\n")
                pulls = [call for call in self.calls if call.startswith("pull")]
                self.assertEqual(pulls, ["pull mcr.microsoft.com/playwright:v1.66.0-noble"] * (1 + options.get("pull_failures", 0)))
                self.assertIn(" --name playwright ", next(call for call in self.calls if call.startswith("run")))
        self.assertEqual(step("browser", "Show Playwright server log")["run"], "docker logs playwright")

    def test_a_server_that_does_not_start_fails(self):
        for options, error in [({"pull_failures": 3}, "Could not pull"), ({"ready_after": 99}, "did not start")]:
            with self.subTest(options):
                self.check(self.start(**options), error)
                self.assertEqual(self.exported, "")

    def test_an_unknown_version_never_reaches_docker(self):
        for playwright in ["echo Version 1.66.0; exit 7", "echo Version 1.66.0-beta", "exit 0", "exit 1"]:
            with self.subTest(playwright):
                self.check(self.start(playwright), "need a released Playwright version")
                self.assertEqual(self.calls, [])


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

    def test_a_failing_command_stops_it(self):
        workspace = '[{"name":"cli","engines":{"node":">=24.19.0"}}]'
        for failing in ["query", "run", "pack"]:
            with self.subTest(failing):
                self.setUp()
                self.write("bin/npm", f"#!/bin/sh\n[ $1 = query ] && echo '{workspace}'\n[ $1 = pack ] && echo cli.tgz\n[ $1 != {failing} ]\n", 0o755)
                env = {"GITHUB_OUTPUT": str(self.dir / "output"), "RUNNER_TEMP": str(self.dir)}
                self.assertNotEqual(self.run_step("minimum-node", "Build and pack with the development tools", env).returncode, 0)
                self.assertFalse((self.dir / "output").exists())


if __name__ == "__main__":
    unittest.main()
