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
PACK = "Check and upload the package"
PUBLISH = "Publish the tarball"
ACTIONS = {name: yaml.safe_load((ROOT / f".github/actions/{name}/action.yml").read_text()) for name in ["npm-pack", "npm-publish"]}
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
                self.assertEqual(self.outputs(), {"package": "@owner/cli", "version": f"1.2.0-dev.{day}.52", "source-version": "1.1.0"})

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
                self.assertEqual(self.outputs(), {"mode": mode, "package": "@owner/cli", "version": options.get("version", "1.1.0"), "location": "apps/cli"})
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
    jobs = {"npm-pack": ACTIONS["npm-pack"]["runs"]}
    VERSION = "1.2.0-dev.20261223.52"
    SCRIPTS = {"verify": "true", "build": "true", "pack:check": "true"}

    def pack(self, scripts=SCRIPTS, fail=""):
        self.write("package.json", {"private": True, "workspaces": ["apps/*"], "scripts": scripts})
        env = {"PACKAGE": "@owner/cli", "VERSION": self.VERSION, "DIRECTORY": str(self.dir / "packed"), "FAIL": fail}
        return self.step("npm-pack", "Stamp, verify, pack and check the package", GITHUB_ACTION_PATH=str(ROOT / ".github/actions/npm-pack"), **env)

    def test_the_version_comes_first_and_the_packed_file_is_checked(self):
        self.prepare()
        self.check(self.pack(), None)
        self.assertEqual(self.log("npm"), [
            f"pkg set version={self.VERSION} --workspace @owner/cli",
            "run verify",
            "run build",
            f"pack --silent --ignore-scripts --workspace @owner/cli --pack-destination {self.dir}/packed",
            f"run pack:check -- --tarball {self.dir}/packed/cli.tgz",
        ])

    def test_any_failing_command_stops_it(self):
        for number, command in enumerate(["pkg", "run verify", "run build", "pack", "run pack:check"], 1):
            with self.subTest(command):
                self.prepare()
                self.check(self.pack(fail=command), "")
                self.assertEqual(len(self.log("npm")), number)

    def test_every_script_must_do_something(self):
        """npm runs an empty script without an error."""
        for name in self.SCRIPTS:
            for script in ["", " \t\n", None, 1]:
                with self.subTest(name=name, script=script):
                    self.prepare()
                    self.check(self.pack({**self.SCRIPTS, name: script}), "scripts that are not empty")
                    self.assertEqual(self.log("npm"), [])
        self.prepare()
        self.check(self.pack({}), "scripts that are not empty")

    def test_the_real_npm_packs_the_stamped_version(self):
        self.setUp()
        scripts = {"verify": "true", "build": "cp apps/cli/package.json apps/cli/built.json", "pack:check": "node check.mjs"}
        self.write("package.json", {"private": True, "workspaces": ["apps/*"]})
        self.write("apps/cli/package.json", {"name": "@owner/cli", "version": "0.0.0", "scripts": {"prepack": "exit 1"}})
        self.write("check.mjs", 'import { statSync } from "node:fs"; if (process.argv[2] !== "--tarball") process.exit(1); statSync(process.argv[3]);')
        subprocess.run(["npm", "install", "--offline", "--no-audit", "--no-fund"], cwd=self.dir, check=True, capture_output=True)
        self.check(self.pack(scripts), None)
        [tarball] = (self.dir / "packed").iterdir()
        for file in ["package.json", "built.json"]:
            packed = subprocess.run(["tar", "-xzOf", tarball, f"package/{file}"], check=True, capture_output=True).stdout
            self.assertEqual(json.loads(packed)["version"], self.VERSION)


class Head(PublishCase):
    jobs = RELEASE["jobs"]

    def head(self, answer):
        self.prepare()
        self.write("bin/gh", f"#!/bin/sh\n[ \"$2\" = repos/owner/repo/git/ref/heads/main ] || exit 1\n{answer}\n", 0o755)
        return self.step("version-pr", "Check that this commit is still the head of main", GITHUB_REPOSITORY="owner/repo", GITHUB_SHA="abc")

    def test_only_the_head_of_main_updates_the_version_pull_request(self):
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
  *commits/refs/tags/*) echo "$TAGGED" ;;
esac
"""
    TAG = "@owner/cli@1.2.0"
    VIEW = f"release view {TAG}"
    LOOKUP = f"api repos/owner/repo/git/matching-refs/tags/{TAG} --jq .[].ref"
    RESOLVE = f"api repos/owner/repo/commits/refs/tags/{TAG} --jq .sha"
    CREATE_TAG = f"api repos/owner/repo/git/refs -f ref=refs/tags/{TAG} -f sha=abc"
    CREATE = f"release create {TAG} --verify-tag --title {TAG} --notes-file notes.md"

    def release(self, released="", refs="", fail="", tagged="abc"):
        self.prepare()
        self.write("bin/gh", self.GH, 0o755)
        return self.step("github-release", "Create the tag and the GitHub release", GH_REPO="owner/repo", TAG=self.TAG, COMMIT="abc", RELEASED=released, REFS=refs, FAIL=fail, TAGGED=tagged)

    def test_creates_what_is_missing(self):
        for name, options, calls in [
            ("everything", {}, [self.LOOKUP, self.CREATE_TAG, self.VIEW, self.CREATE]),
            ("a longer tag is another tag", {"refs": f"refs/tags/{self.TAG}0\n"}, [self.LOOKUP, self.CREATE_TAG, self.VIEW, self.CREATE]),
            ("only the release", {"refs": f"refs/tags/{self.TAG}\nrefs/tags/{self.TAG}0\n"}, [self.LOOKUP, self.RESOLVE, self.VIEW, self.CREATE]),
            ("nothing", {"refs": f"refs/tags/{self.TAG}\n", "released": self.TAG}, [self.LOOKUP, self.RESOLVE, self.VIEW]),
        ]:
            with self.subTest(name):
                self.check(self.release(**options), None)
                self.assertEqual(self.log("gh"), calls)

    def test_a_tag_on_another_commit_fails(self):
        for released in ["", self.TAG]:
            with self.subTest(released):
                self.check(self.release(released, f"refs/tags/{self.TAG}", tagged="def"), "is on def, but npm has the package from abc")
                self.assertEqual(self.log("gh"), [self.LOOKUP, self.RESOLVE])

    def test_a_failing_command_fails_the_job(self):
        self.check(self.release(refs=f"refs/tags/{self.TAG}", fail=" ".join(self.RESOLVE.split()[:2])), "")
        for fail in [self.LOOKUP, self.CREATE_TAG, self.CREATE]:
            with self.subTest(fail):
                self.check(self.release(fail=" ".join(fail.split()[:2])), "")
                self.assertEqual(self.log("gh")[-1], fail)


class Wiring(unittest.TestCase):
    def test_permissions(self):
        self.assertEqual({job: item["permissions"] for job, item in DEV["jobs"].items()}, {
            "build": {"contents": "read"},
            "npm": {"contents": "read", "id-token": "write"},
            "failure-issue": {"actions": "read", "issues": "write"},
        })
        self.assertEqual({job: item["permissions"] for job, item in RELEASE["jobs"].items()}, {
            "check": {"contents": "read"},
            "version-pr": {"contents": "write", "pull-requests": "write"},
            "npm": {"contents": "read", "id-token": "write"},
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
        self.assertEqual(RELEASE["jobs"]["github-release"]["if"], "needs.npm.outputs.commit != ''")
        self.assertEqual(RELEASE["jobs"]["github-release"]["needs"], ["check", "npm"])
        text = "".join((ROOT / ".github/workflows" / name).read_text() for name in WORKFLOWS)
        self.assertNotIn("continue-on-error", text)
        self.assertEqual(re.findall(r"\b(?:always|failure|cancelled|success)\(\)", text), ["cancelled()"])

    def test_the_published_tarball_is_the_one_that_was_checked(self):
        """Follows artifact, package and version from the plan to npm."""
        for workflow, source, condition, artifact, tag, extra in [
            (DEV, "build", "steps.plan.outputs.version != ''", "dev-package", "dev", {"latest-follows-dev": "${{ inputs.latest-follows-dev && needs.build.outputs.source-version == '0.0.0' }}"}),
            (RELEASE, "check", "steps.plan.outputs.mode != 'none'", "release-package", "latest", {"location": "${{ needs.check.outputs.location }}"}),
        ]:
            with self.subTest(tag):
                planned = {name: "${{ steps.plan.outputs.%s }}" % name for name in ["package", "version"]}
                job = workflow["jobs"][source]
                self.assertEqual(job["steps"][-1], {"name": PACK, "id": "pack", "if": condition, "uses": "$/.github/actions/npm-pack", "with": {**planned, "artifact": artifact}})
                self.assertEqual(job["steps"][-2]["id"], "plan")
                outputs = {key: value for key, value in job["outputs"].items() if key not in ["mode", "location", "source-version"]}
                self.assertEqual(outputs, {**planned, "artifact-id": "${{ steps.pack.outputs.artifact-id }}"})
                received = {name: "${{ needs.%s.outputs.%s }}" % (source, name) for name in outputs}
                self.assertEqual(workflow["jobs"]["npm"]["needs"], [source])
                self.assertEqual(workflow["jobs"]["npm"]["steps"], [{"name": PUBLISH, "id": "publish", "uses": "$/.github/actions/npm-publish", "with": {**received, "tag": tag, **extra}}])
        for name in ["mode", "location"]:
            self.assertEqual(RELEASE["jobs"]["check"]["outputs"][name], "${{ steps.plan.outputs.%s }}" % name)
        self.assertEqual(DEV["jobs"]["build"]["outputs"]["source-version"], "${{ steps.plan.outputs.source-version }}")

        check, upload = ACTIONS["npm-pack"]["runs"]["steps"]
        self.assertEqual((set(check), set(upload)), ({"name", "shell", "env", "run"}, {"name", "id", "uses", "with"}))
        self.assertEqual(upload["id"], "upload")
        self.assertEqual(check["env"]["DIRECTORY"], upload["with"]["path"])
        self.assertEqual((upload["with"]["name"], upload["with"]["retention-days"]), ("${{ inputs.artifact }}", 7))
        self.assertEqual(ACTIONS["npm-pack"]["outputs"]["artifact-id"]["value"], "${{ steps.upload.outputs.artifact-id }}")
        download, setup, publish = ACTIONS["npm-publish"]["runs"]["steps"]
        self.assertEqual((set(download), set(setup), set(publish)), ({"name", "uses", "with"}, {"name", "uses", "with"}, {"name", "id", "shell", "env", "run"}))
        self.assertEqual(publish["id"], "publish")
        self.assertEqual(download["with"], {"artifact-ids": "${{ inputs.artifact-id }}", "path": publish["env"]["DIRECTORY"]})
        for step, names in [(check, ["PACKAGE", "VERSION"]), (publish, ["PACKAGE", "VERSION", "TAG", "LOCATION", "LATEST_FOLLOWS_DEV"])]:
            for name in names:
                self.assertEqual(step["env"][name], "${{ inputs.%s }}" % name.lower().replace("_", "-"))

    def test_only_a_real_publish_counts(self):
        """The failure issue closes unless built is exactly false, so an empty output will not do."""
        self.assertEqual(DEV["jobs"]["npm"]["outputs"], {"built": "${{ steps.publish.outputs.published == 'true' }}"})
        self.assertEqual(RELEASE["jobs"]["npm"]["outputs"], {"commit": "${{ steps.publish.outputs.commit }}"})
        for name in ["published", "commit"]:
            self.assertEqual(ACTIONS["npm-publish"]["outputs"][name]["value"], "${{ steps.publish.outputs.%s }}" % name)

    def test_the_release_gets_the_published_commit_and_the_checked_notes(self):
        notes, release = RELEASE["jobs"]["github-release"]["steps"]
        self.assertEqual((set(notes), set(release)), ({"name", "uses", "with"}, {"name", "shell", "env", "run"}))
        self.assertEqual(notes["with"], {"artifact-ids": "${{ needs.check.outputs.artifact-id }}"})
        self.assertEqual(release["env"], {
            "GH_TOKEN": "${{ github.token }}",
            "GH_REPO": "${{ github.repository }}",
            "TAG": "${{ needs.check.outputs.package }}@${{ needs.check.outputs.version }}",
            "COMMIT": "${{ needs.npm.outputs.commit }}",
        })

    def test_the_version_pull_request_only_follows_main(self):
        head, update = RELEASE["jobs"]["version-pr"]["steps"][-2:]
        self.assertEqual((head["id"], update["if"]), ("head", "steps.head.outputs.current == 'true'"))

    def test_only_main_publishes(self):
        main = "github.ref == 'refs/heads/main' && !github.event.repository.fork"
        self.assertEqual(DEV["jobs"]["build"]["if"], main)
        self.assertEqual(RELEASE["jobs"]["check"]["if"], f"github.event_name == 'push' && {main}")

    def test_the_npm_jobs_run_nothing_from_the_project(self):
        steps = [step for workflow in WORKFLOWS.values() for step in workflow["jobs"]["npm"]["steps"]] + ACTIONS["npm-publish"]["runs"]["steps"]
        self.assertEqual({re.sub("@.*", "", step["uses"]) for step in steps if "uses" in step}, {"$/.github/actions/npm-publish", "actions/download-artifact", "actions/setup-node"})
        self.assertEqual([step["run"] for step in steps if "run" in step], ['node "$GITHUB_ACTION_PATH/publish.mjs"'])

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
