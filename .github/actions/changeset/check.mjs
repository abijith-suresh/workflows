// Fails a pull request that changes a versioned package without a changeset.
//
// Run from a checkout of the pull request head. Packages and changesets are read
// from there. What needs a changeset follows .changeset/config.json on the base, if
// it has one, so a pull request cannot loosen its own check: `ignore` and `privatePackages` say
// which packages are versioned, and `changedFilePatterns` (relative to each
// package, matched in order) says which files count as a change.
//
// A change to an unversioned package counts against every versioned package that
// depends on it, directly or through other unversioned packages, because it
// ships inside them. `changeset status` misses that case.
//
// Passes without a changeset: Dependabot's pull requests, and the version pull
// request while it holds only release output. An empty changeset
// (`changeset --empty`) states that the pull request releases nothing.

import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { basename, dirname, matchesGlob, normalize } from "node:path";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function fail(message, details = []) {
  console.log(`::error title=Changeset::${message}`);
  if (details.length > 0) console.log(details.join("\n"));
  process.exit(1);
}

function pass(message) {
  console.log(message);
  process.exit(0);
}

/** Like Changesets: patterns apply in order, and a later one can undo an earlier one. */
function matches(patterns, path) {
  let matched = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    if (matchesGlob(path, normalize(negated ? pattern.slice(1) : pattern))) matched = !negated;
  }
  return matched;
}

function parseConfig(text) {
  const config = JSON.parse(text);
  const { changedFilePatterns = ["**"], ignore = [], baseBranch = "main", privatePackages } = config;
  if (!Array.isArray(changedFilePatterns) || !Array.isArray(ignore)) {
    throw new Error("changedFilePatterns and ignore must be arrays in .changeset/config.json");
  }
  return { changedFilePatterns, ignore, baseBranch, versionPrivate: privatePackages?.version === true };
}

function readPackages(config) {
  const { workspaces } = readJson("package.json");
  const manifests = workspaces ? globSync(workspaces.map((dir) => `${dir}/package.json`)) : ["package.json"];
  return manifests.map((path) => {
    const { name, version, private: isPrivate, ...manifest } = readJson(path);
    return {
      name,
      dir: dirname(path),
      versioned: Boolean(version) && (config.versionPrivate || !isPrivate) && !matches(config.ignore, name),
      dependencies: ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap((field) =>
        Object.keys(manifest[field] ?? {})
      ),
    };
  });
}

/** Read the `"name": bump` lines of a changeset. Any other line is an error. */
function readChangeset(path, packages) {
  const front = /^---\r?\n([^]*?)^---\s*$/m.exec(readFileSync(path, "utf8").trimStart());
  if (front?.index !== 0) fail(`${path} has no front matter.`);
  const releases = new Map();
  for (const line of front[1].split(/\r?\n/).filter((text) => text.trim() !== "")) {
    const [, , name, , bump] =
      /^(?!@)(["']?)([\w@][\w@./-]*)\1: +(["']?)(major|minor|patch|none)\3\s*$/.exec(line) ?? [];
    if (!name) fail(`${path}: cannot read ${JSON.stringify(line)}.`);
    if (releases.has(name)) fail(`${path}: ${name} is listed twice.`);
    if (!packages.some((pkg) => pkg.name === name && pkg.versioned)) {
      fail(`${path}: ${name} is not a package that Changesets versions here.`);
    }
    releases.set(name, bump);
  }
  return { path, releases, empty: releases.size === 0 };
}

function check({ BASE_SHA, HEAD_REF, HEAD_REPO, BASE_REPO, PR_AUTHOR }) {
  if (!BASE_SHA) throw new Error("run this action on pull_request");
  const sameRepo = HEAD_REPO === BASE_REPO;
  if (sameRepo && PR_AUTHOR === "dependabot[bot]") pass("Dependabot pull request: no changeset required.");

  const start = git("merge-base", BASE_SHA, "HEAD").trim();
  const path = ".changeset/config.json";
  // The pull request that introduces Changesets has only its own config to follow.
  const onBase = git("ls-tree", "--name-only", start, path) !== "";
  const config = parseConfig(onBase ? git("show", `${start}:${path}`) : readFileSync(path, "utf8"));
  const packages = readPackages(config);
  // `changeset version` will run with the pull request's own config, so changesets
  // must fit that one. A layout that versions nothing would pass every later check.
  const merged = readPackages(parseConfig(readFileSync(".changeset/config.json", "utf8")));
  if (!merged.some(({ versioned }) => versioned)) throw new Error("no package here is versioned by Changesets");

  const changes = git("diff", "--name-only", "--no-renames", "-z", `${BASE_SHA}...HEAD`).split("\0").filter(Boolean);
  const isChangeset = (path) =>
    matchesGlob(path, ".changeset/*.md") && !/^(readme|agents|claude|gemini)\.md$/i.test(basename(path));

  const isReleaseOutput = (path) =>
    path.startsWith(".changeset/") ||
    ["package.json", "CHANGELOG.md", "package-lock.json", "bun.lock"].includes(basename(path));
  if (sameRepo && HEAD_REF === `changeset-release/${config.baseBranch}` && changes.every(isReleaseOutput)) {
    pass("Changesets version pull request: no changeset required.");
  }

  const changesets = globSync(".changeset/*.md")
    .filter(isChangeset)
    .map((path) => readChangeset(path, merged));
  const added = changesets.filter(({ path }) => changes.includes(path));

  // The versioned packages that ship `pkg`: itself, or whatever depends on it.
  const shippedBy = (pkg, seen = new Set()) => {
    if (seen.has(pkg)) return [];
    seen.add(pkg);
    if (pkg.versioned) return [pkg.name];
    return packages.filter((other) => other.dependencies.includes(pkg.name)).flatMap((other) => shippedBy(other, seen));
  };
  const missing = new Map();
  for (const path of changes.filter((change) => !isChangeset(change))) {
    const pkg = packages
      .filter(({ dir }) => dir === "." || path.startsWith(`${dir}/`))
      .sort((a, b) => b.dir.length - a.dir.length)[0];
    if (!pkg || !matches(config.changedFilePatterns, pkg.dir === "." ? path : path.slice(pkg.dir.length + 1))) continue;
    for (const name of shippedBy(pkg)) {
      if (!added.some(({ releases }) => (releases.get(name) ?? "none") !== "none")) missing.set(name, [...(missing.get(name) ?? []), path]);
    }
  }

  if (missing.size === 0) pass("Every changed versioned package has a changeset.");
  if (added.some(({ empty }) => empty)) pass("Empty changeset: this pull request releases nothing.");
  fail("These versioned packages changed without a changeset.", [
    ...[...missing].flatMap(([name, paths]) => ["", `${name}:`, ...paths.map((path) => `  ${path}`)]),
    "",
    "Run `npx changeset`, select each package above with a patch, minor or major bump, and commit the file.",
    "If this change ships nothing to users, run `npx changeset --empty` instead.",
  ]);
}

try {
  check(process.env);
} catch (error) {
  fail(`Changeset check could not run: ${error.message.split("\n")[0]}`);
}
