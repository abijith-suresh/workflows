// Publishes the one tarball in DIRECTORY as PACKAGE@VERSION under TAG.
//
// Fails on a version that does not fit the tag, a tarball that is not exactly that
// package and version, a package that overrides the tag or registry, and a stable
// version older than latest. Does nothing for a dev build when main has moved on or npm
// has a newer one, and for a stable version that main no longer has. It can run again:
// it skips a version npm already has and finishes the rest, whatever main has by then.
//
// npm can take minutes to show a new version or its provenance. Until then a rerun
// fails, because npm never accepts a version twice, and a later one succeeds.

import { execFileSync } from "node:child_process";
import { appendFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const { DIRECTORY, PACKAGE, VERSION, TAG, LOCATION, LATEST_FOLLOWS_DEV } = process.env;
const { GITHUB_OUTPUT, GITHUB_REPOSITORY, GITHUB_RUN_ATTEMPT, GITHUB_SHA, GITHUB_STEP_SUMMARY } = process.env;
const STABLE = /^(?!0\.0\.0$)\d+\.\d+\.\d+$/;
const DEV = /^\d+\.\d+\.\d+-dev\.(\d{8})\.(\d+)$/;
const FITS = { latest: STABLE, dev: DEV };

const npm = (...args) => execFileSync("npm", args, { stdio: "inherit" });
const github = (path, ...args) => execFileSync("gh", ["api", `repos/${GITHUB_REPOSITORY}/${path}`, ...args], { encoding: "utf8" });
const output = (line) => appendFileSync(GITHUB_OUTPUT, `${line}\n`);

async function registry(path) {
  const response = await fetch(`https://registry.npmjs.org/${path}`);
  if (!response.ok) throw new Error(`npm answered ${response.status} for ${path}`);
  return response.json();
}

function readTarball() {
  const tarballs = readdirSync(DIRECTORY).filter((file) => file.endsWith(".tgz"));
  if (tarballs.length !== 1) throw new Error(`expected one tarball, found ${tarballs.length}`);
  const tarball = join(DIRECTORY, tarballs[0]);
  const manifest = JSON.parse(execFileSync("tar", ["-xzOf", tarball, "package/package.json"], { encoding: "utf8" }));
  if (manifest.name !== PACKAGE || manifest.version !== VERSION) {
    throw new Error(`expected ${PACKAGE}@${VERSION}, but the tarball holds ${manifest.name}@${manifest.version}`);
  }
  // npm puts a top-level tag above --tag, and takes any setting from publishConfig.
  // Only the three that the command below sets itself are safe there.
  const settings = Object.keys(manifest.publishConfig ?? {}).filter((key) => !["access", "provenance", "tag"].includes(key));
  if ("tag" in manifest) settings.push("tag");
  if (settings.length > 0) throw new Error(`remove ${settings.join(", ")} from the package.json of ${PACKAGE}`);
  return tarball;
}

/** By date and run: the version in front goes down when a changeset gets a smaller bump. */
function isNewerDev(other) {
  const [, date, run] = DEV.exec(VERSION);
  const [, otherDate, otherRun] = DEV.exec(other) ?? [];
  return (otherDate - date || otherRun - run) > 0;
}

/** Why this run should leave npm alone, if it should. */
function superseded(alreadyThere, tags) {
  if (TAG === "dev" && isNewerDev(tags.dev)) return `npm already has the newer ${tags.dev}`;
  if (TAG === "latest" && alreadyThere) return undefined;
  if (TAG === "dev") {
    const head = github("git/ref/heads/main", "--jq", ".object.sha").trim();
    return head === GITHUB_SHA ? undefined : `main has moved on to ${head}`;
  }

  // Other pull requests may merge while the checks run, so only the package counts.
  const main = JSON.parse(github(`contents/${LOCATION}/package.json?ref=refs/heads/main`, "-H", "Accept: application/vnd.github.raw+json"));
  if (typeof main.version !== "string") throw new Error(`no version in ${LOCATION}/package.json on main`);
  if (main.name === PACKAGE && main.version === VERSION && main.private !== true) return undefined;
  const found = `main has ${main.private === true ? "the private " : ""}${main.name}@${main.version} now`;
  if (GITHUB_RUN_ATTEMPT !== "1") {
    throw new Error(`not published: ${found}. If an earlier attempt did publish ${VERSION}, run this again once npm shows it`);
  }
  return found;
}

/** The release tag has to point at the commit in the provenance, which may be an earlier one. */
async function publishedCommit() {
  const { attestations } = await registry(`-/npm/v1/attestations/${PACKAGE.replace("/", "%2f")}@${VERSION}`).catch(() => ({ attestations: [] }));
  const provenance = attestations.find(({ predicateType }) => predicateType === "https://slsa.dev/provenance/v1");
  if (!provenance) throw new Error(`npm has ${PACKAGE}@${VERSION} but does not show its provenance yet. Run this again in a few minutes`);
  const { predicate } = JSON.parse(Buffer.from(provenance.bundle.dsseEnvelope.payload, "base64"));
  const commit = predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit;
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`no commit in the provenance of ${PACKAGE}@${VERSION}`);
  return commit;
}

async function publish() {
  if (!FITS[TAG]?.test(VERSION)) throw new Error(`refusing to publish version '${VERSION}' under the tag '${TAG}'`);
  const tarball = readTarball();

  // With write=true, as npm itself asks before a change, the answer skips the cache.
  const { versions, "dist-tags": tags } = await registry(`${PACKAGE.replace("/", "%2f")}?write=true`);
  const alreadyThere = Object.hasOwn(versions, VERSION);
  const reason = superseded(alreadyThere, tags);
  if (reason) {
    console.log(`::notice title=npm publish::Nothing done for ${PACKAGE}@${VERSION}: ${reason}.`);
    return;
  }

  if (!alreadyThere) {
    if (TAG === "latest" && STABLE.test(tags.latest) && tags.latest.localeCompare(VERSION, "en", { numeric: true }) > 0) {
      throw new Error(`${VERSION} is older than the current latest, ${tags.latest}`);
    }
    try {
      npm("publish", tarball, "--tag", TAG, "--access", "public", "--provenance", "--ignore-scripts");
    } catch {
      throw new Error(`npm did not accept ${PACKAGE}@${VERSION}, see above. If it already has this version, run this again in a few minutes`);
    }
    output("published=true");
  }
  if (TAG === "dev" && LATEST_FOLLOWS_DEV === "true" && tags.latest !== VERSION && !STABLE.test(tags.latest)) {
    npm("dist-tag", "add", `${PACKAGE}@${VERSION}`, "latest");
  }
  if (TAG === "latest") output(`commit=${alreadyThere ? await publishedCommit() : GITHUB_SHA}`);
  appendFileSync(GITHUB_STEP_SUMMARY, `\`${PACKAGE}@${VERSION}\` is on npm under \`${TAG}\`${alreadyThere ? " (published earlier)" : ""}.\n`);
}

try {
  await publish();
} catch (error) {
  console.log(`::error title=npm publish::${error.message.split("\n")[0]}`);
  process.exitCode = 1;
}
