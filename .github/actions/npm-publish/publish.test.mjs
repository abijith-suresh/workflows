// Runs publish.mjs on real tarballs, with stubs for npm, gh and the registry.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const NAME = "@owner/cli";
const DEV = "1.2.0-dev.20261223.7";
const HERE = "a".repeat(40);
const EARLIER = "b".repeat(40);
const LATER = "c".repeat(40);
const PUBLISH = (file, tag) => `publish ${file} --tag ${tag} --access public --provenance --ignore-scripts`;
const MOVE = `dist-tag add ${NAME}@${DEV} latest`;

const slsa = (commit) => ({
  predicateType: "https://slsa.dev/provenance/v1",
  bundle: {
    dsseEnvelope: {
      payload: btoa(JSON.stringify({ predicate: { buildDefinition: { resolvedDependencies: [{ digest: { gitCommit: commit } }] } } })),
    },
  },
});

function run({ version = DEV, tag = "dev", follow = "false", latest = "1.1.0", dev = "1.2.0-dev.20261222.6", head = HERE, onMain = {}, attempt = "1", published = [], tarballs = [{}], attestations = [{ predicateType: "other" }, slsa(EARLIER)], status = 200, npm = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), "npm-publish-"));
  try {
    const packed = join(dir, "packed");
    mkdirSync(packed);
    writeFileSync(join(packed, "notes.md"), "notes");
    for (const { file = "cli.tgz", ...manifest } of tarballs) {
      mkdirSync(join(dir, "package"), { recursive: true });
      writeFileSync(join(dir, "package/package.json"), JSON.stringify({ name: NAME, version, ...manifest }));
      execFileSync("tar", ["-czf", join(packed, file), "-C", dir, "package"]);
    }
    const answers = {
      "https://registry.npmjs.org/@owner%2fcli?write=true": { "dist-tags": { latest, dev }, versions: Object.fromEntries([latest, ...published].map((key) => [key, {}])) },
      [`https://registry.npmjs.org/-/npm/v1/attestations/@owner%2fcli@${version}`]: attestations && { attestations },
    };
    writeFileSync(
      join(dir, "registry.mjs"),
      `const answers = ${JSON.stringify(answers)};
       globalThis.fetch = async (url) => new Response(JSON.stringify(answers[url] ?? {}), { status: answers[url] ? ${status} : 404 });`
    );
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin/npm"), `#!/bin/sh\necho "$@" >> "$CALLS"\nexit ${npm}\n`);
    // Only these two questions have an answer, and an empty one fails.
    writeFileSync(join(dir, "main.json"), JSON.stringify({ name: NAME, version, ...onMain }));
    writeFileSync(
      join(dir, "bin/gh"),
      `#!/bin/sh
       case "$*" in
         "api repos/owner/cli/git/ref/heads/main --jq .object.sha") [ -n "${head}" ] && echo "${head}" ;;
         "api repos/owner/cli/contents/apps/cli/package.json?ref=refs/heads/main -H Accept: application/vnd.github.raw+json") ${onMain ? `cat "${dir}/main.json"` : "exit 1"} ;;
         *) exit 1 ;;
       esac`
    );
    for (const command of ["npm", "gh"]) chmodSync(join(dir, "bin", command), 0o755);
    const path = (name) => join(dir, name);
    const result = spawnSync(process.execPath, ["--import", path("registry.mjs"), join(import.meta.dirname, "publish.mjs")], {
      encoding: "utf8",
      env: {
        PATH: `${path("bin")}:${process.env.PATH}`,
        CALLS: path("calls"),
        DIRECTORY: packed,
        PACKAGE: NAME,
        VERSION: version,
        TAG: tag,
        LATEST_FOLLOWS_DEV: follow,
        GITHUB_OUTPUT: path("output"),
        GITHUB_STEP_SUMMARY: path("summary"),
        GITHUB_SHA: HERE,
        GITHUB_REPOSITORY: "owner/cli",
        GITHUB_RUN_ATTEMPT: attempt,
        LOCATION: "apps/cli",
      },
    });
    const read = (name) => (existsSync(path(name)) ? readFileSync(path(name), "utf8") : "");
    return {
      ok: result.status === 0,
      log: result.stdout + result.stderr,
      calls: read("calls").replaceAll(`${packed}/`, "").split("\n").filter(Boolean),
      output: read("output"),
      summary: read("summary"),
    };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

const PUBLISHED = "published=true\n";
const FOLLOW = { follow: "true", latest: "1.2.0-dev.20261222.6" };
const stable = { version: "1.2.0", tag: "latest" };
for (const [name, options, calls, output = ""] of [
  ["a dev build is published under dev only", {}, [PUBLISH("cli.tgz", "dev")], PUBLISHED],
  ["latest follows a dev build while it is a prerelease", FOLLOW, [PUBLISH("cli.tgz", "dev"), MOVE], PUBLISHED],
  ["latest never leaves a stable version for a dev build", { follow: "true" }, [PUBLISH("cli.tgz", "dev")], PUBLISHED],
  ["a dev build after a larger bump was taken back", { dev: "2.0.0-dev.20261223.6" }, [PUBLISH("cli.tgz", "dev")], PUBLISHED],
  ["a dev build on a later day with a lower run number", { dev: "1.2.0-dev.20261222.90" }, [PUBLISH("cli.tgz", "dev")], PUBLISHED],
  ["a dev build after one with another kind of version", { dev: "0.0.0-dev.20261130192814" }, [PUBLISH("cli.tgz", "dev")], PUBLISHED],
  ["a first dev build", { dev: null }, [PUBLISH("cli.tgz", "dev")], PUBLISHED],
  ["a rerun finishes a missing move of latest", { ...FOLLOW, dev: DEV, published: [DEV] }, [MOVE]],
  ["a rerun with nothing left publishes nothing", { follow: "true", latest: DEV, dev: DEV }, []],
  ["a stable release is published under latest", { version: "1.10.0", tag: "latest", latest: "1.9.0" }, [PUBLISH("cli.tgz", "latest")], `${PUBLISHED}commit=${HERE}\n`],
  ["a first stable release follows dev builds", { ...stable, latest: DEV, dev: DEV }, [PUBLISH("cli.tgz", "latest")], `${PUBLISHED}commit=${HERE}\n`],
  ["a stable release of a package that says it is not private", { ...stable, onMain: { private: false } }, [PUBLISH("cli.tgz", "latest")], `${PUBLISHED}commit=${HERE}\n`],
  ["a stable release after an unrelated merge", { ...stable, head: LATER }, [PUBLISH("cli.tgz", "latest")], `${PUBLISHED}commit=${HERE}\n`],
  ["a rerun of a stable release after an unrelated merge", { ...stable, head: LATER, attempt: "2" }, [PUBLISH("cli.tgz", "latest")], `${PUBLISHED}commit=${HERE}\n`],
  ["a published release keeps the commit it was built from", { ...stable, published: ["1.2.0"] }, [], `commit=${EARLIER}\n`],
  ["a published release can be finished whatever main has", { ...stable, latest: "1.3.0", published: ["1.2.0"], head: LATER, onMain: null, attempt: "2" }, [], `commit=${EARLIER}\n`],
  ["settings that the command line overrides", { tarballs: [{ publishConfig: { access: "restricted", provenance: false, tag: "latest" } }] }, [PUBLISH("cli.tgz", "dev")], PUBLISHED],
]) {
  test(name, () => {
    const result = run(options);
    assert.ok(result.ok, result.log);
    assert.deepEqual(result.calls, calls);
    assert.equal(result.output, output);
    assert.match(result.summary, /is on npm under/);
  });
}

for (const [name, options, reason] of [
  ["a dev build when main has moved on", { head: LATER }, `main has moved on to ${LATER}`],
  ["a published dev build when main has moved on", { ...FOLLOW, dev: DEV, published: [DEV], head: LATER }, `main has moved on to ${LATER}`],
  ["a stable release that was reverted", { ...stable, head: LATER, onMain: { version: "1.1.0" } }, `main has ${NAME}@1.1.0 now`],
  ["a stable release when main has a newer one", { ...stable, head: LATER, onMain: { version: "1.3.0" } }, `main has ${NAME}@1.3.0 now`],
  ["a stable release when main has another package there", { ...stable, onMain: { name: "@owner/other" } }, "main has @owner/other@1.2.0 now"],
  ["a stable release when the package is private on main", { ...stable, onMain: { private: true } }, `main has the private ${NAME}@1.2.0 now`],
  ["a stable release when the package is private on main, as npm pkg set writes it", { ...stable, onMain: { private: "true" } }, `main has the private ${NAME}@1.2.0 now`],
  ["run 7 after run 8", { ...FOLLOW, dev: "1.2.0-dev.20261223.8" }, "npm already has the newer 1.2.0-dev.20261223.8"],
  ["run 7 after run 10", { ...FOLLOW, dev: "1.2.0-dev.20261223.10" }, "npm already has the newer 1.2.0-dev.20261223.10"],
  ["a rerun of run 7 after run 8", { ...FOLLOW, dev: "1.2.0-dev.20261223.8", published: [DEV] }, "npm already has the newer"],
  ["run 7 after run 8 with a smaller bump", { ...FOLLOW, dev: "1.1.1-dev.20261223.8" }, "npm already has the newer"],
  ["a dev build from an earlier day", { ...FOLLOW, dev: "1.2.0-dev.20261224.1" }, "npm already has the newer"],
]) {
  test(`does nothing for ${name}`, () => {
    const result = run(options);
    assert.ok(result.ok, result.log);
    assert.ok(result.log.includes(reason), result.log);
    assert.deepEqual(result.calls, []);
    assert.equal(result.output + result.summary, "");
  });
}

for (const [name, options, message] of [
  ["version 0.0.0", { version: "0.0.0", tag: "latest" }, "refusing to publish version '0.0.0'"],
  ["a dev version under latest", { tag: "latest" }, "under the tag 'latest'"],
  ["another prerelease under latest", { version: "1.2.0-next.0", tag: "latest" }, "under the tag 'latest'"],
  ["a stable version under dev", { version: "1.2.0" }, "under the tag 'dev'"],
  ["an unknown tag", { tag: "next" }, "under the tag 'next'"],
  ["no tag", { tag: "" }, "under the tag ''"],
  ["no version", { version: "" }, "refusing to publish version ''"],
  ["another package", { tarballs: [{ name: "@owner/other" }] }, "the tarball holds @owner/other@"],
  ["an old tarball with a new name", { tarballs: [{ version: "1.1.0", file: `owner-cli-${DEV}.tgz` }] }, "the tarball holds @owner/cli@1.1.0"],
  ["the source version in a stable release", { ...stable, tarballs: [{ version: "0.0.0" }] }, "the tarball holds @owner/cli@0.0.0"],
  ["a tag in package.json", { tarballs: [{ tag: "latest" }] }, "remove tag from the package.json of @owner/cli"],
  ["an empty tag in package.json", { tarballs: [{ tag: "" }] }, "remove tag from"],
  ["a registry in publishConfig", { tarballs: [{ publishConfig: { registry: "https://example.invalid" } }] }, "remove registry from"],
  ["a scoped registry in publishConfig", { tarballs: [{ publishConfig: { access: "public", "@owner:registry": "https://example.invalid" } }] }, "remove @owner:registry from"],
  ["two tarballs", { tarballs: [{}, { file: "other.tgz" }] }, "expected one tarball, found 2"],
  ["no tarball", { tarballs: [] }, "expected one tarball, found 0"],
  ["a stable version older than latest", { version: "1.9.0", tag: "latest", latest: "1.10.0" }, "1.9.0 is older than the current latest, 1.10.0"],
  ["an npm registry that is down", { status: 503 }, "npm answered 503"],
  ["an unknown head of main", { head: "" }, "Command failed: gh api"],
  ["an unknown version on main", { ...stable, head: LATER, onMain: null }, "Command failed: gh api"],
  ["a package.json on main without a version", { ...stable, onMain: { version: undefined } }, "no version in apps/cli/package.json on main"],
  ["a rerun that cannot tell whether an earlier attempt published", { ...stable, head: LATER, onMain: { version: "1.3.0" }, attempt: "2" }, "run this again once npm shows it"],
  ["a published release while npm does not show its provenance", { ...stable, published: ["1.2.0"], attestations: null }, "does not show its provenance yet"],
  ["a published release while npm shows only half of it", { ...stable, published: ["1.2.0"], attestations: [{ predicateType: "other" }] }, "does not show its provenance yet"],
  ["a published release with an odd commit", { ...stable, published: ["1.2.0"], attestations: [slsa("main")] }, "no commit in the provenance"],
]) {
  test(`refuses ${name}`, () => {
    const result = run({ follow: "true", ...options });
    assert.ok(!result.ok);
    assert.ok(result.log.includes(`::error title=npm publish::`) && result.log.includes(message), result.log);
    assert.deepEqual(result.calls, []);
    assert.equal(result.output + result.summary, "");
  });
}

// The second stable one is a version that npm has but does not list yet: npm refuses it.
test("a failed publish stops everything after it", () => {
  for (const options of [FOLLOW, stable, { ...stable, head: LATER, attempt: "2" }]) {
    const result = run({ ...options, npm: 1 });
    assert.ok(!result.ok);
    assert.equal(result.calls.length, 1);
    assert.match(result.log, /::error title=npm publish::npm did not accept .* run this again in a few minutes/);
    assert.equal(result.output + result.summary, "");
  }
});
