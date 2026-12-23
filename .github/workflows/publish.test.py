"""Runs the shell steps of dev-build.yml and changesets-release.yml, and checks how their jobs are wired."""

import json
import os
import re
import subprocess
import unittest

import yaml

from steps import ROOT, StepCase, find, load

DEV = load("dev-build.yml")
RELEASE = load("changesets-release.yml")
WORKFLOWS = {"dev-build.yml": DEV, "changesets-release.yml": RELEASE}
PACK = "Stamp, verify, pack and check the package"
# Answers `npm query` and `changeset status` from files, and logs the rest.
NPM = """#!/bin/bash
echo "$*" >> npm.log
[[ "$*" != "${FAIL:-}"* || -z "${FAIL:-}" ]] || exit 1
case "$1 $2" in
  'query .workspace') cat workspaces.json ;;
  'exec --') cat status.json > "${@: -1}" ;;
  pack*) echo cli.tgz ;;
esac
"""
CLI = {"name": "@owner/cli", "version": "1.1.0", "location": "apps/cli"}
SITE = {"name": "site", "version": "0.0.1", "location": "apps/site", "private": True}
CHANGELOG = "# @owner/cli\n\n## 1.10.0\n\n### Minor Changes\n\n- Ten\n\n## 1.1.0\n\n### Patch Changes\n\n- Eleven\n\n## 1.0.0\n\n- One\n"


def status(*releases, kind="minor", version="1.2.0"):
    """One changeset per item; None is an empty changeset."""
    names = [name for name in releases if name]
    return {
        "changesets": [{"releases": [{"name": name, "type": kind}] if name else []} for name in releases],
        "releases": [{"name": name, "type": kind, "newVersion": version} for name in names],
    }


class PublishCase(StepCase):
    def prepare(self, workspaces=(CLI, SITE), status=status()):
        self.setUp()
        self.write("bin/npm", NPM, 0o755)
        self.write("workspaces.json", list(workspaces))
        self.write("status.json", status)
        self.write("output", "")
        self.write("temp/keep", "")

    def step(self, job, name, **env):
        paths = {"GITHUB_OUTPUT": "output", "GITHUB_STEP_SUMMARY": "summary", "RUNNER_TEMP": "temp"}
        return self.run_step(job, name, {**{key: str(self.dir / path) for key, path in paths.items()}, **env})

    def outputs(self):
        return dict(line.split("=", 1) for line in (self.dir / "output").read_text().splitlines())

    def log(self, name):
        path = self.dir / f"{name}.log"
        return path.read_text().splitlines() if path.exists() else []


class DevPlan(PublishCase):
    jobs = DEV["jobs"]

    def plan(self, date="2026-12-23T12:00:00+0000", fail="", **options):
        self.prepare(**options)
        env = {**os.environ, "GIT_AUTHOR_DATE": date, "GIT_COMMITTER_DATE": date}
        for args in [["init", "-q"], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x"]]:
            subprocess.run(["git", *args], cwd=self.dir, env=env, check=True)
        return self.step("build", "Choose the dev version", GITHUB_RUN_NUMBER="52", FAIL=fail)

    def test_the_version_comes_from_the_changeset_the_commit_and_the_run(self):
        for date, day in [("2026-12-23T12:00:00+0000", "20261223"), ("2026-12-23T22:30:00-0500", "20261224")]:
            with self.subTest(date):
                self.check(self.plan(date, status=status("site", "@owner/cli")), None)
                self.assertEqual(self.outputs(), {"package": "@owner/cli", "version": f"1.2.0-dev.{day}.52"})

    def test_no_release_of_the_package_means_no_version(self):
        for pending in [status(), status(None), status("site"), status("@owner/cli", kind="none")]:
            with self.subTest(pending):
                self.check(self.plan(status=pending), None)
                self.assertEqual(self.outputs(), {})

    def test_a_problem_gives_no_version(self):
        for error, options in [
            ("expected one public workspace", {"workspaces": [CLI, {**SITE, "private": False}]}),
            ("expected one public workspace", {"workspaces": [SITE]}),
            ("", {"fail": "query"}),
            ("", {"fail": "exec"}),
            ("", {"status": {}}),
            ("", {"status": ""}),
        ]:
            with self.subTest(options):
                self.check(self.plan(**{"status": status("@owner/cli"), **options}), error)
                self.assertEqual(self.outputs(), {})


class ReleasePlan(PublishCase):
    jobs = RELEASE["jobs"]

    def plan(self, version="1.1.0", released="", fail="", changelog=CHANGELOG, **options):
        self.prepare(**{"workspaces": [{**CLI, "version": version}, SITE], **options})
        self.write("bin/gh", '#!/bin/sh\n[ "$*" = "release view $RELEASED --repo owner/repo" ]\n', 0o755)
        self.write("apps/cli/CHANGELOG.md", changelog)
        return self.step("check", "Choose between version pull request, release and nothing", GITHUB_REPOSITORY="owner/repo", RELEASED=released, FAIL=fail)

    def test_modes(self):
        for name, mode, options in [
            ("a pending changeset", "version", {"status": status("@owner/cli")}),
            ("a pending changeset of a private package", "version", {"status": status("site", None)}),
            ("a pending changeset before the first version", "version", {"status": status("@owner/cli"), "version": "0.0.0"}),
            ("only empty changesets", "none", {"status": status(None)}),
            ("never versioned", "none", {"version": "0.0.0"}),
            ("already released", "none", {"released": "@owner/cli@1.1.0"}),
            ("not released", "publish", {}),
            ("only another version is released", "publish", {"released": "@owner/cli@1.10.0"}),
        ]:
            with self.subTest(name):
                self.check(self.plan(**options), None)
                self.assertEqual(self.outputs(), {"mode": mode, "package": "@owner/cli", "version": options.get("version", "1.1.0")})
                self.assertEqual((self.dir / "temp/npm-package/notes.md").exists(), mode == "publish")

    def test_notes_are_the_entry_of_this_version(self):
        for version, notes in [("1.10.0", "### Minor Changes\n\n- Ten"), ("1.1.0", "### Patch Changes\n\n- Eleven"), ("1.0.0", "- One")]:
            with self.subTest(version):
                self.check(self.plan(version), None)
                self.assertEqual((self.dir / "temp/npm-package/notes.md").read_text().strip(), notes)

    def test_a_problem_gives_no_mode(self):
        for error, options in [
            ("no entry for 1.1.1", {"version": "1.1.1"}),
            ("expected one public workspace", {"workspaces": [CLI, {**SITE, "private": False}]}),
            ("expected one public workspace", {"workspaces": [SITE]}),
            ("", {"fail": "query"}),
            ("", {"fail": "exec"}),
            ("", {"status": {"releases": []}}),
            ("", {"status": ""}),
        ]:
            with self.subTest(options):
                result = self.plan(**options)
                self.check(result, error)
                self.assertEqual(self.outputs(), {})


class Pack(PublishCase):
    jobs = DEV["jobs"]
    ENV = {"PACKAGE": "@owner/cli", "VERSION": "1.2.0-dev.20261223.52"}

    def test_both_workflows_pack_the_same_way(self):
        ours, theirs = (find(workflow["jobs"], job, PACK) for workflow, job in [(DEV, "build"), (RELEASE, "check")])
        self.assertEqual({**ours, "if": None}, {**theirs, "if": None})

    def test_the_version_comes_first_and_the_packed_file_is_checked(self):
        self.prepare()
        self.check(self.step("build", PACK, **self.ENV), None)
        temp = self.dir / "temp/npm-package"
        self.assertEqual(self.log("npm"), [
            "pkg set version=1.2.0-dev.20261223.52 --workspace @owner/cli",
            "run verify",
            "run build",
            f"pack --silent --ignore-scripts --workspace @owner/cli --pack-destination {temp}",
            f"run pack:check -- --tarball {temp}/cli.tgz",
        ])

    def test_any_failing_command_stops_it(self):
        for number, command in enumerate(["pkg", "run verify", "run build", "pack", "run pack:check"], 1):
            with self.subTest(command):
                self.prepare()
                self.check(self.step("build", PACK, **self.ENV, FAIL=command), "")
                self.assertEqual(len(self.log("npm")), number)

    def test_the_real_npm_packs_the_stamped_version(self):
        self.setUp()
        scripts = {"verify": "true", "build": "cp apps/cli/package.json apps/cli/built.json", "pack:check": "node check.mjs"}
        self.write("package.json", {"private": True, "workspaces": ["apps/*"], "scripts": scripts})
        self.write("apps/cli/package.json", {"name": "@owner/cli", "version": "0.0.0", "scripts": {"prepack": "exit 1"}})
        self.write("check.mjs", 'import { statSync } from "node:fs"; if (process.argv[2] !== "--tarball") process.exit(1); statSync(process.argv[3]);')
        subprocess.run(["npm", "install", "--offline", "--no-audit", "--no-fund"], cwd=self.dir, check=True, capture_output=True)
        self.check(self.step("build", PACK, **self.ENV), None)
        [tarball] = (self.dir / "temp/npm-package").iterdir()
        for file in ["package.json", "built.json"]:
            packed = subprocess.run(["tar", "-xzOf", tarball, f"package/{file}"], check=True, capture_output=True).stdout
            self.assertEqual(json.loads(packed)["version"], self.ENV["VERSION"])


class Head(PublishCase):
    jobs = DEV["jobs"]

    def head(self, answer):
        self.prepare()
        self.write("bin/gh", f"#!/bin/sh\n[ \"$2\" = repos/owner/repo/git/ref/heads/main ] || exit 1\n{answer}\n", 0o755)
        return self.step("npm", "Check that this commit is still the head of main", GITHUB_REPOSITORY="owner/repo", GITHUB_SHA="abc")

    def test_only_the_head_of_main_is_published(self):
        for answer, error, outputs in [("echo abc", None, {"current": "true"}), ("echo def", None, {}), ("echo", None, {}), ("exit 1", "", {})]:
            with self.subTest(answer):
                self.check(self.head(answer), error)
                self.assertEqual(self.outputs(), outputs)


class GitHubRelease(PublishCase):
    jobs = RELEASE["jobs"]
    GH = """#!/bin/bash
echo "$*" >> gh.log
[[ "$1 $2" != "$FAIL" ]] || exit 1
case "$1 $2" in
  'release view') [[ "$3" == "$RELEASED" ]] ;;
  *matching-refs*) printf '%s' "$REFS" ;;
esac
"""
    TAG = "@owner/cli@1.2.0"
    VIEW = f"release view {TAG}"
    LOOKUP = f"api repos/owner/repo/git/matching-refs/tags/{TAG} --jq .[].ref"
    CREATE_TAG = f"api repos/owner/repo/git/refs -f ref=refs/tags/{TAG} -f sha=abc"
    CREATE = f"release create {TAG} --verify-tag --title {TAG} --notes-file notes.md"

    def release(self, released="", refs="", fail=""):
        self.prepare()
        self.write("bin/gh", self.GH, 0o755)
        return self.step("github-release", "Create the tag and the GitHub release", GH_REPO="owner/repo", TAG=self.TAG, COMMIT="abc", RELEASED=released, REFS=refs, FAIL=fail)

    def test_creates_what_is_missing(self):
        for name, options, calls in [
            ("everything", {}, [self.VIEW, self.LOOKUP, self.CREATE_TAG, self.CREATE]),
            ("a longer tag is another tag", {"refs": f"refs/tags/{self.TAG}0\n"}, [self.VIEW, self.LOOKUP, self.CREATE_TAG, self.CREATE]),
            ("only the release", {"refs": f"refs/tags/{self.TAG}\nrefs/tags/{self.TAG}0\n"}, [self.VIEW, self.LOOKUP, self.CREATE]),
            ("nothing", {"released": self.TAG}, [self.VIEW]),
        ]:
            with self.subTest(name):
                self.check(self.release(**options), None)
                self.assertEqual(self.log("gh"), calls)

    def test_a_failing_command_fails_the_job(self):
        for fail in [self.LOOKUP, self.CREATE_TAG, self.CREATE]:
            with self.subTest(fail):
                self.check(self.release(fail=" ".join(fail.split()[:2])), "")
                self.assertEqual(self.log("gh")[-1], fail)


class Wiring(unittest.TestCase):
    PUBLISHERS = [(DEV, "build", "dev", "Upload the checked tarball"), (RELEASE, "check", "latest", "Upload the checked tarball and the release notes")]

    def test_permissions(self):
        self.assertEqual({job: item["permissions"] for job, item in DEV["jobs"].items()}, {
            "build": {"contents": "read"},
            "npm": {"contents": "read", "id-token": "write"},
            "failure-issue": {"actions": "read", "issues": "write"},
        })
        self.assertEqual({job: item["permissions"] for job, item in RELEASE["jobs"].items()}, {
            "check": {"contents": "read"},
            "version-pr": {"contents": "write", "pull-requests": "write"},
            "npm": {"id-token": "write"},
            "github-release": {"contents": "write"},
        })

    def test_the_template_grants_exactly_what_the_jobs_ask_for(self):
        for job in yaml.safe_load((ROOT / "templates/.github/workflows/publish.yml").read_text())["jobs"].values():
            called = WORKFLOWS[re.search(r"/([\w-]+\.yml)@", job["uses"])[1]]
            asked = {}
            for permissions in (item["permissions"] for item in called["jobs"].values()):
                asked.update({key: value for key, value in permissions.items() if asked.get(key) != "write"})
            self.assertEqual(job["permissions"], asked)

    def test_a_publish_needs_a_checked_tarball(self):
        """GitHub skips a job whose needs failed or were skipped, unless its if calls a status function."""
        self.assertEqual(DEV["jobs"]["npm"]["if"], "needs.build.outputs.version != '' && vars.NPM_PUBLISH_DEV == 'true'")
        self.assertEqual(RELEASE["jobs"]["npm"]["if"], "needs.check.outputs.mode == 'publish'")
        self.assertEqual(RELEASE["jobs"]["version-pr"]["if"], "needs.check.outputs.mode == 'version'")
        self.assertEqual((RELEASE["jobs"]["github-release"]["needs"], RELEASE["jobs"]["github-release"].get("if")), (["check", "npm"], None))
        for workflow, source, tag, upload in self.PUBLISHERS:
            with self.subTest(tag):
                self.assertEqual(workflow["jobs"]["npm"]["needs"], [source])
                steps = workflow["jobs"][source]["steps"]
                self.assertEqual([step.get("name") for step in steps[-2:]], [PACK, upload])
                self.assertEqual(steps[-1]["with"]["path"], "${{ runner.temp }}/npm-package")
                self.assertEqual(steps[-1]["with"]["retention-days"], 7)
                step = find(workflow["jobs"], "npm", "Publish the tarball")
                self.assertEqual(step["uses"], "$/.github/actions/npm-publish")
                expected = {name: "${{ needs.%s.outputs.%s }}" % (source, name) for name in ["artifact-id", "package", "version"]}
                self.assertEqual({**step["with"], **expected, "tag": tag}, step["with"])
        for workflow, job in [(DEV, "npm"), (RELEASE, "version-pr")]:
            head, last = workflow["jobs"][job]["steps"][-2:]
            self.assertEqual(head, DEV["jobs"]["npm"]["steps"][0])
            self.assertEqual(last["if"], "steps.head.outputs.current == 'true'")
        self.assertEqual(DEV["jobs"]["npm"]["outputs"], {"built": "${{ steps.publish.outcome == 'success' }}"})
        text = "".join((ROOT / ".github/workflows" / name).read_text() for name in WORKFLOWS)
        self.assertNotIn("continue-on-error", text)
        self.assertEqual(re.findall(r"\b(?:always|failure|cancelled|success)\(\)", text), ["cancelled()"])

    def test_only_main_publishes(self):
        main = "github.ref == 'refs/heads/main' && !github.event.repository.fork"
        self.assertEqual(DEV["jobs"]["build"]["if"], main)
        self.assertEqual(RELEASE["jobs"]["check"]["if"], f"github.event_name == 'push' && {main}")

    def test_the_npm_jobs_run_nothing_from_the_project(self):
        action = yaml.safe_load((ROOT / ".github/actions/npm-publish/action.yml").read_text())
        steps = [step for workflow in WORKFLOWS.values() for step in workflow["jobs"]["npm"]["steps"]] + action["runs"]["steps"]
        self.assertEqual({re.sub("@.*", "", step["uses"]) for step in steps if "uses" in step}, {"$/.github/actions/npm-publish", "actions/download-artifact", "actions/setup-node"})
        self.assertEqual([step["name"] for step in steps if "run" in step], ["Check that this commit is still the head of main", "Publish to npm"])

    def test_publishes_wait_for_each_other(self):
        queue = {"queue": "max", "cancel-in-progress": False}
        for workflow in WORKFLOWS.values():
            self.assertEqual(workflow["jobs"]["npm"]["concurrency"], {"group": "npm-publish", **queue})
        self.assertEqual(RELEASE["concurrency"], {"group": "changesets-release", **queue})

    def test_no_install_script_cache_token_or_expression_reaches_a_build(self):
        for name, workflow in WORKFLOWS.items():
            for job, item in workflow["jobs"].items():
                for step in item["steps"]:
                    with self.subTest(workflow=name, job=job, step=step["name"]):
                        self.assertNotIn("${{", step.get("run", ""))
                        if "npm ci" in step.get("run", ""):
                            self.assertEqual(step["run"], "npm ci --ignore-scripts")
                        if step.get("uses", "").startswith("actions/checkout@"):
                            self.assertIs(step["with"]["persist-credentials"], False)
                        if step.get("uses", "").startswith("jdx/mise-action@"):
                            self.assertIs(step["with"]["cache"], False)
                        self.assertEqual("secrets." in json.dumps(step), job == "version-pr" and step["name"].startswith("Create or update"))

    def test_the_failure_issue_sees_both_jobs(self):
        job = DEV["jobs"]["failure-issue"]
        self.assertEqual((job["if"], job["needs"]), ("${{ !cancelled() }}", ["build", "npm"]))
        self.assertEqual(job["steps"][0]["with"], {"needs": "${{ toJSON(needs) }}", "built": "${{ needs.npm.outputs.built }}"})


if __name__ == "__main__":
    unittest.main()
