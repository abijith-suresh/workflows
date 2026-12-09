// Fails a pull request that changes a versioned package without a changeset.
//
// Every rule comes from the caller's own files: `.changeset/config.json` says
// which packages are versioned (`ignore`, `privatePackages`) and which files
// count as a change (`changedFilePatterns`, relative to each package), and the
// root package.json `workspaces` lists the packages. No dependencies: the
// action runs this file with plain Node.
//
// A change to an unversioned workspace package counts against every versioned
// package that depends on it, directly or through other unversioned packages,
// because it ships inside them. Versioned dependents need nothing extra:
// Changesets bumps them through `updateInternalDependencies`.
//
// Passes without a changeset: events other than pull_request, same-repository
// Dependabot PRs, and the same-repository `changeset-release/<baseBranch>` PR
// when it holds only generated release output. An empty changeset
// (`changeset --empty`) states that the PR releases nothing.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const BUMPS = new Set(["patch", "minor", "major"]);
const LOCKFILES = new Set(["package-lock.json", "bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock"]);
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

/**
 * Translate a micromatch-style glob (`**`, `*`, `?`, `{a,b}`) to a RegExp.
 * Like micromatch, wildcards do not match a path segment that starts with a dot.
 */
export function globToRegExp(glob) {
  const segment = "(?!\\.)[^/]*";
  let source = "";
  let braces = 0;
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    const atSegmentStart = index === 0 || glob[index - 1] === "/";
    if (char === "*" && glob[index + 1] === "*" && atSegmentStart) {
      if (glob[index + 2] === "/") {
        source += `(?:${segment}/)*`;
        index += 2;
      } else {
        source += `(?:${segment}(?:/${segment})*)?`;
        index += 1;
      }
    } else if (char === "*") {
      source += atSegmentStart ? segment : "[^/]*";
    } else if (char === "?") {
      source += atSegmentStart ? "[^/.]" : "[^/]";
    } else if (char === "{") {
      braces += 1;
      source += "(?:";
    } else if (char === "}" && braces > 0) {
      braces -= 1;
      source += ")";
    } else if (char === "," && braces > 0) {
      source += "|";
    } else {
      source += char.replace(/[.+^$()|[\]\\]/g, "\\$&");
    }
  }
  if (braces !== 0) throw new Error(`Unbalanced braces in glob ${JSON.stringify(glob)}`);
  return new RegExp(`^${source}$`);
}

const matchesAny = (path, patterns) => patterns.some((pattern) => pattern.test(path));

/** Compile a micromatch-style pattern list: `!` entries exclude, and only exclusions means all else. */
export function compilePatterns(patterns) {
  const include = patterns.filter((p) => !p.startsWith("!")).map(globToRegExp);
  const exclude = patterns.filter((p) => p.startsWith("!")).map((p) => globToRegExp(p.slice(1)));
  return (path) =>
    (include.length === 0 || matchesAny(path, include)) && !matchesAny(path, exclude);
}

/** Normalize the Changesets config fields this check reads, failing on bad types. */
export function readConfig(raw) {
  const config = raw ?? {};
  const changedFilePatterns = config.changedFilePatterns ?? ["**"];
  if (!Array.isArray(changedFilePatterns) || changedFilePatterns.some((p) => typeof p !== "string")) {
    throw new Error(".changeset/config.json changedFilePatterns must be an array of strings");
  }
  const ignore = config.ignore ?? [];
  if (!Array.isArray(ignore) || ignore.some((p) => typeof p !== "string")) {
    throw new Error(".changeset/config.json ignore must be an array of strings");
  }
  // Changesets defaults privatePackages to { version: true, tag: false }; false turns both off.
  const privatePackages = config.privatePackages ?? {};
  const versionPrivate = privatePackages === false ? false : privatePackages.version ?? true;
  return {
    baseBranch: config.baseBranch ?? "main",
    changedFile: compilePatterns(changedFilePatterns),
    ignore: ignore.map(globToRegExp),
    versionPrivate,
  };
}

/**
 * Parse a changeset's front matter into its releases. Throws on anything the
 * simple `"name": bump` form does not cover, so an odd file fails closed.
 */
export function parseChangeset(content) {
  const lines = content.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0].trim() !== "---") throw new Error("missing front matter");
  const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (close === -1) throw new Error("unterminated front matter");
  const releases = [];
  for (const line of lines.slice(1, close)) {
    const text = line.trim();
    if (text === "" || text.startsWith("#")) continue;
    const match = /^(?:"([^"]+)"|'([^']+)'|([^\s:'"#][^:]*?))\s*:\s*([a-z]+)\s*(?:#.*)?$/.exec(text);
    if (!match) throw new Error(`cannot read front matter line ${JSON.stringify(line)}`);
    const name = match[1] ?? match[2] ?? match[3];
    const type = match[4];
    if (!BUMPS.has(type) && type !== "none") throw new Error(`${name} has unknown bump ${type}`);
    releases.push({ name, type });
  }
  return releases;
}

/** True for a file Changesets reads as a changeset: `.changeset/<name>.md`, not README. */
export function isChangesetFile(path) {
  return /^\.changeset\/[^/.][^/]*\.md$/.test(path) && !/^\.changeset\/readme\.md$/i.test(path);
}

/**
 * Decide the result from already-gathered inputs. No I/O.
 *
 * packages: [{ name, dir, private, dependencies: string[] }] with dir "." for a single-package repo.
 * changes: [{ status, path }] from `git diff --name-status --no-renames base...head`.
 * changesets: [{ path, releases } | { path, error }] for each changeset the PR added or modified.
 * pr: { author, headRef, headRepo, baseRepo }.
 */
export function evaluate({ config, packages, changes, changesets, pr }) {
  const sameRepo = Boolean(pr.headRepo) && pr.headRepo === pr.baseRepo;

  if (sameRepo && pr.author === "dependabot[bot]") {
    return { ok: true, message: "Dependabot pull request: no changeset required." };
  }

  const byDir = [...packages].sort((a, b) => b.dir.length - a.dir.length);
  const owner = (path) =>
    byDir.find((pkg) => pkg.dir === "." || path.startsWith(`${pkg.dir}/`));
  const relative = (pkg, path) => (pkg.dir === "." ? path : path.slice(pkg.dir.length + 1));

  if (sameRepo && pr.headRef === `changeset-release/${config.baseBranch}`) {
    const generated = changes.every(({ status, path }) => {
      if (status === "D") return isChangesetFile(path);
      if (status !== "A" && status !== "M") return false;
      if (LOCKFILES.has(path) || path === ".changeset/pre.json") return true;
      const pkg = owner(path);
      return Boolean(pkg) && ["package.json", "CHANGELOG.md"].includes(relative(pkg, path));
    });
    if (generated && changes.length > 0) {
      return { ok: true, message: "Changesets version pull request: no changeset required." };
    }
  }

  const versioned = (pkg) =>
    (config.versionPrivate || !pkg.private) && !matchesAny(pkg.name, config.ignore);

  const changed = new Map();
  for (const { path } of changes) {
    if (isChangesetFile(path)) continue;
    const pkg = owner(path);
    if (!pkg || !config.changedFile(relative(pkg, path))) continue;
    if (!changed.has(pkg.name)) changed.set(pkg.name, []);
    changed.get(pkg.name).push(path);
  }

  // Walk from each changed unversioned package up to the versioned packages that ship it.
  const dependents = new Map(packages.map((pkg) => [pkg.name, []]));
  for (const pkg of packages) {
    for (const dep of pkg.dependencies) dependents.get(dep)?.push(pkg);
  }
  const required = new Map();
  const add = (pkg, paths) => {
    if (!required.has(pkg.name)) required.set(pkg.name, new Set());
    for (const path of paths) required.get(pkg.name).add(path);
  };
  for (const [name, paths] of changed) {
    const start = packages.find((pkg) => pkg.name === name);
    if (versioned(start)) {
      add(start, paths);
      continue;
    }
    const seen = new Set([name]);
    const queue = [...dependents.get(name)];
    while (queue.length > 0) {
      const pkg = queue.shift();
      if (seen.has(pkg.name)) continue;
      seen.add(pkg.name);
      if (versioned(pkg)) add(pkg, paths);
      else queue.push(...dependents.get(pkg.name));
    }
  }

  const errors = [];
  const named = new Map();
  let empty = false;
  for (const changeset of changesets) {
    if (changeset.error) {
      errors.push(`${changeset.path}: ${changeset.error}`);
      continue;
    }
    if (changeset.releases.length === 0) empty = true;
    for (const { name, type } of changeset.releases) {
      const pkg = packages.find((candidate) => candidate.name === name);
      if (!pkg) errors.push(`${changeset.path}: ${name} is not a package in this repository`);
      else if (!versioned(pkg)) errors.push(`${changeset.path}: ${name} is not versioned by Changesets`);
      else if (BUMPS.has(type)) named.set(name, type);
    }
  }
  if (errors.length > 0) {
    return { ok: false, message: ["Invalid changeset:", ...errors.map((e) => `  ${e}`)].join("\n") };
  }

  if (required.size === 0) {
    return { ok: true, message: "No versioned package changed." };
  }
  if (empty) {
    return { ok: true, message: "Empty changeset: this pull request releases nothing." };
  }
  const missing = [...required].filter(([name]) => !named.has(name));
  if (missing.length === 0) {
    return { ok: true, message: `Changeset covers ${[...required.keys()].join(", ")}.` };
  }
  const lines = ["These versioned packages changed without a changeset:"];
  for (const [name, paths] of missing) {
    lines.push("", `${name}:`, ...[...paths].sort().map((path) => `  ${path}`));
  }
  lines.push(
    "",
    "Run `npx changeset`, select each package above with a patch, minor, or major bump, and commit the file.",
    "If this change ships nothing to users, run `npx changeset --empty` instead."
  );
  return { ok: false, message: lines.join("\n") };
}

const readJson = (root, path) => JSON.parse(readFileSync(join(root, path), "utf8"));

/** Find the workspace packages from the root package.json `workspaces` field. */
export function readPackages(root) {
  const rootManifest = readJson(root, "package.json");
  const workspaces = Array.isArray(rootManifest.workspaces)
    ? rootManifest.workspaces
    : rootManifest.workspaces?.packages;
  const dirs = [];
  if (!workspaces || workspaces.length === 0) {
    dirs.push(".");
  } else {
    for (const pattern of workspaces) {
      const clean = pattern.replace(/^\.\//, "").replace(/\/$/, "");
      if (/^[^*?{}!]+$/.test(clean)) {
        dirs.push(clean);
      } else if (/^[^*?{}!]+\/\*$/.test(clean)) {
        const parent = clean.slice(0, -2);
        if (!existsSync(join(root, parent))) continue;
        for (const entry of readdirSync(join(root, parent), { withFileTypes: true })) {
          if (entry.isDirectory()) dirs.push(posix.join(parent, entry.name));
        }
      } else {
        throw new Error(`Unsupported workspaces pattern ${JSON.stringify(pattern)}: use dir or dir/*`);
      }
    }
  }
  const manifests = dirs
    .filter((dir) => existsSync(join(root, dir, "package.json")))
    .map((dir) => ({ dir, manifest: readJson(root, posix.join(dir, "package.json")) }));
  const names = new Set(manifests.map(({ manifest }) => manifest.name));
  return manifests.map(({ dir, manifest }) => {
    if (typeof manifest.name !== "string") throw new Error(`${dir}/package.json has no name`);
    const deps = new Set(DEPENDENCY_FIELDS.flatMap((field) => Object.keys(manifest[field] ?? {})));
    return {
      name: manifest.name,
      dir,
      private: manifest.private === true,
      dependencies: [...deps].filter((dep) => names.has(dep) && dep !== manifest.name),
    };
  });
}

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

export function run(env = process.env, root = process.cwd()) {
  if (env.EVENT_NAME !== "pull_request" && env.EVENT_NAME !== "pull_request_target") {
    return { ok: true, message: `Not a pull request (${env.EVENT_NAME || "no event"}): nothing to check.` };
  }
  for (const key of ["BASE_SHA", "HEAD_SHA"]) {
    if (!env[key]) throw new Error(`${key} is not set`);
  }
  if (!existsSync(join(root, ".changeset/config.json"))) {
    throw new Error("Missing .changeset/config.json");
  }
  const config = readConfig(readJson(root, ".changeset/config.json"));
  const packages = readPackages(root);
  const fields = git(root, ["diff", "--name-status", "--no-renames", "-z", `${env.BASE_SHA}...${env.HEAD_SHA}`, "--"])
    .split("\0")
    .slice(0, -1);
  const changes = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    changes.push({ status: fields[index], path: fields[index + 1] });
  }
  const changesets = changes
    .filter(({ status, path }) => (status === "A" || status === "M") && isChangesetFile(path))
    .map(({ path }) => {
      try {
        return { path, releases: parseChangeset(git(root, ["show", `${env.HEAD_SHA}:${path}`])) };
      } catch (error) {
        return { path, error: error.message };
      }
    });
  return evaluate({
    config,
    packages,
    changes,
    changesets,
    pr: {
      author: env.PR_AUTHOR,
      headRef: env.HEAD_REF,
      headRepo: env.HEAD_REPO,
      baseRepo: env.BASE_REPO,
    },
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = run();
    if (result.ok) {
      process.stdout.write(`${result.message}\n`);
    } else {
      process.stdout.write(`::error title=Changeset::${result.message.split("\n")[0]}\n`);
      process.stderr.write(`${result.message}\n`);
      process.exitCode = 1;
    }
  } catch (error) {
    process.stdout.write(`::error title=Changeset::Changeset check could not run: ${error.message}\n`);
    process.exitCode = 1;
  }
}
