// Runs publish.mjs on real tarballs, with a stub npm and a stub registry.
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

function run({ version = DEV, tag = "dev", follow = "false", latest = "1.1.0", published = [], tarballs = [{}], attestations = [{ predicateType: "other" }, slsa(EARLIER)], status = 200, npm = 0 }) {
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
      "https://registry.npmjs.org/@owner%2fcli?write=true": { "dist-tags": { latest }, versions: Object.fromEntries([latest, ...published].map((key) => [key, {}])) },
      [`https://registry.npmjs.org/-/npm/v1/attestations/@owner%2fcli@${version}`]: { attestations },
    };
    writeFileSync(
      join(dir, "registry.mjs"),
      `const answers = ${JSON.stringify(answers)};
       globalThis.fetch = async (url) => new Response(JSON.stringify(answers[url] ?? {}), { status: answers[url] ? ${status} : 404 });`
    );
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin/npm"), `#!/bin/sh\necho "$@" >> "$CALLS"\nexit ${npm}\n`);
    chmodSync(join(dir, "bin/npm"), 0o755);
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

for (const [name, options, calls, output = ""] of [
  ["a dev build is published under dev only", {}, [PUBLISH("cli.tgz", "dev")]],
  ["latest follows a dev build while it is a prerelease", { follow: "true", latest: "1.2.0-dev.20261222.6" }, [PUBLISH("cli.tgz", "dev"), MOVE]],
  ["latest never leaves a stable version for a dev build", { follow: "true" }, [PUBLISH("cli.tgz", "dev")]],
  ["a rerun finishes a missing move of latest", { follow: "true", latest: "1.2.0-dev.20261222.6", published: [DEV] }, [MOVE]],
  ["a rerun with nothing left does nothing", { follow: "true", latest: DEV }, []],
  ["a stable release is published under latest", { version: "1.10.0", tag: "latest", latest: "1.9.0" }, [PUBLISH("cli.tgz", "latest")], `commit=${HERE}\n`],
  ["a first stable release follows dev builds", { version: "1.2.0", tag: "latest", latest: DEV }, [PUBLISH("cli.tgz", "latest")], `commit=${HERE}\n`],
  ["a published release keeps the commit it was built from", { version: "1.2.0", tag: "latest", published: ["1.2.0"] }, [], `commit=${EARLIER}\n`],
  ["an older published release can still be finished", { version: "1.2.0", tag: "latest", latest: "1.3.0", published: ["1.2.0"] }, [], `commit=${EARLIER}\n`],
]) {
  test(name, () => {
    const result = run(options);
    assert.ok(result.ok, result.log);
    assert.deepEqual(result.calls, calls);
    assert.equal(result.output, output);
    assert.match(result.summary, /is on npm under/);
  });
}

const stable = { version: "1.2.0", tag: "latest" };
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
  ["two tarballs", { tarballs: [{}, { file: "other.tgz" }] }, "expected one tarball, found 2"],
  ["no tarball", { tarballs: [] }, "expected one tarball, found 0"],
  ["a stable version older than latest", { version: "1.9.0", tag: "latest", latest: "1.10.0" }, "1.9.0 is older than the current latest, 1.10.0"],
  ["an npm registry that is down", { status: 503 }, "npm answered 503"],
  ["a published release without provenance", { ...stable, published: ["1.2.0"], attestations: [] }, "npm publish"],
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

test("a failed publish stops everything after it", () => {
  for (const options of [{ follow: "true", latest: "1.2.0-dev.20261222.6" }, stable]) {
    const result = run({ ...options, npm: 1 });
    assert.ok(!result.ok);
    assert.equal(result.calls.length, 1);
    assert.equal(result.output + result.summary, "");
  }
});
