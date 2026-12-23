// Publishes the one tarball in DIRECTORY as PACKAGE@VERSION under TAG.
//
// Refuses a version that does not fit the tag, a tarball that is not exactly that
// package and version, and a stable version older than the current latest. It can
// run again: it skips a version npm already has and finishes what is missing.

import { execFileSync } from "node:child_process";
import { appendFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const { DIRECTORY, PACKAGE, VERSION, TAG, LATEST_FOLLOWS_DEV, GITHUB_OUTPUT, GITHUB_SHA, GITHUB_STEP_SUMMARY } = process.env;
const STABLE = /^(?!0\.0\.0$)\d+\.\d+\.\d+$/;
const FITS = { latest: STABLE, dev: /^\d+\.\d+\.\d+-dev\.\d{8}\.\d+$/ };

async function registry(path) {
  const response = await fetch(`https://registry.npmjs.org/${path}`);
  if (!response.ok) throw new Error(`npm answered ${response.status} for ${path}`);
  return response.json();
}

async function publish() {
  if (!FITS[TAG]?.test(VERSION)) {
    throw new Error(`refusing to publish version '${VERSION}' under the tag '${TAG}'`);
  }

  const tarballs = readdirSync(DIRECTORY).filter((file) => file.endsWith(".tgz"));
  if (tarballs.length !== 1) throw new Error(`expected one tarball, found ${tarballs.length}`);
  const tarball = join(DIRECTORY, tarballs[0]);
  const { name, version } = JSON.parse(execFileSync("tar", ["-xzOf", tarball, "package/package.json"], { encoding: "utf8" }));
  if (name !== PACKAGE || version !== VERSION) {
    throw new Error(`expected ${PACKAGE}@${VERSION}, but the tarball holds ${name}@${version}`);
  }

  // With write=true, as npm itself asks before a change, the answer skips the cache.
  const { versions, "dist-tags": tags } = await registry(`${PACKAGE.replace("/", "%2f")}?write=true`);
  const npm = (...args) => execFileSync("npm", args, { stdio: "inherit" });
  const alreadyThere = Object.hasOwn(versions, VERSION);
  if (!alreadyThere) {
    if (TAG === "latest" && STABLE.test(tags.latest) && tags.latest.localeCompare(VERSION, "en", { numeric: true }) > 0) {
      throw new Error(`${VERSION} is older than the current latest, ${tags.latest}`);
    }
    npm("publish", tarball, "--tag", TAG, "--access", "public", "--provenance", "--ignore-scripts");
  }
  if (TAG === "dev" && LATEST_FOLLOWS_DEV === "true" && tags.latest !== VERSION && !STABLE.test(tags.latest)) {
    npm("dist-tag", "add", `${PACKAGE}@${VERSION}`, "latest");
  }

  if (TAG === "latest") {
    // An earlier run may have published this version from another commit. Its
    // provenance names that commit, and the release tag has to point there.
    const commit = alreadyThere ? await publishedCommit() : GITHUB_SHA;
    appendFileSync(GITHUB_OUTPUT, `commit=${commit}\n`);
  }
  appendFileSync(GITHUB_STEP_SUMMARY, `\`${PACKAGE}@${VERSION}\` is on npm under \`${TAG}\`${alreadyThere ? " (published earlier)" : ""}.\n`);
}

async function publishedCommit() {
  const { attestations } = await registry(`-/npm/v1/attestations/${PACKAGE.replace("/", "%2f")}@${VERSION}`);
  const { bundle } = attestations.find(({ predicateType }) => predicateType === "https://slsa.dev/provenance/v1");
  const { predicate } = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, "base64"));
  const commit = predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit;
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`no commit in the provenance of ${PACKAGE}@${VERSION}`);
  return commit;
}

try {
  await publish();
} catch (error) {
  console.log(`::error title=npm publish::${error.message.split("\n")[0]}`);
  process.exitCode = 1;
}
