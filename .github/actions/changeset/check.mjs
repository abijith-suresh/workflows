// Fails a pull request that changes a versioned package without a changeset.
//
// Every rule comes from the caller's files on the pull request's base commit,
// read the way Changesets 4 reads them: `.changeset/config.json` says which
// packages are versioned (`ignore`, `privatePackages`; packages without a
// version are skipped) and which files count as a change (`changedFilePatterns`,
// relative to each package, matched in order), and the root package.json
// `workspaces` lists the packages. No dependencies: the action runs this file
// with plain Node.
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
//
// On the head layout it also checks what most often breaks `changeset version`
// after merge: every pending changeset and fixed/linked entry must name a
// versioned package, and no versioned package may depend at runtime on an
// unversioned one. It does not validate the rest of the Changesets config. It
// sees the PR head, not the merge with current main, so two PRs that each pass
// can still conflict once both merge.

import { execFileSync } from "node:child_process";
import { posix } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const BUMPS = new Set(["patch", "minor", "major"]);
const LOCKFILES = new Set(["package-lock.json", "bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock"]);
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const RUNTIME_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];

/**
 * Translate a micromatch-style glob (`**`, `*`, `?`, `{a,b}`) to a RegExp.
 * Like micromatch, wildcards do not match a path segment that starts with a dot.
 */
export function globToRegExp(pattern) {
  const glob = pattern.replace(/^\.\//, "");
  if (/[[\]()\\!]/.test(glob) || /\{[^}]*\.\.[^}]*\}/.test(glob)) {
    throw new Error(`Unsupported glob ${JSON.stringify(pattern)}: use **, *, ?, {a,b} and a leading !`);
  }
  const segment = "(?!\\.)[^/]*";
  let source = "";
  let braces = 0;
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    const atSegmentStart = index === 0 || glob[index - 1] === "/";
    const lastSegment = glob.slice(glob.lastIndexOf("/", index - 1) + 1, index);
    if (char === "/" && glob.slice(index + 1) === "**" && !/[*?{]/.test(lastSegment)) {
      // `dir/**` also matches `dir` itself, as picomatch does for a literal dir.
      source += `(?:/${segment}(?:/${segment})*)?`;
      index += 2;
    } else if (
      char === "*" &&
      glob[index + 1] === "*" &&
      atSegmentStart &&
      (glob[index + 2] === "/" || index + 2 === glob.length)
    ) {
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

/**
 * Compile a pattern list the way Changesets 4 matches it: in order, a positive
 * pattern marks a path as matched and a later `!` pattern can unmark it.
 */
export function compilePatterns(patterns) {
  const compiled = patterns.map((p) =>
    p.startsWith("!") ? { negated: true, re: globToRegExp(p.slice(1)) } : { negated: false, re: globToRegExp(p) }
  );
  return (path) => {
    let passed = false;
    for (const { negated, re } of compiled) {
      if (!passed && !negated && re.test(path)) passed = true;
      else if (passed && negated && re.test(path)) passed = false;
    }
    return passed;
  };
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
  // Changesets 4 versions private packages only when privatePackages.version is true.
  const versionPrivate = config.privatePackages?.version === true;
  const groups = [...(config.fixed ?? []), ...(config.linked ?? [])];
  if (!groups.every((group) => Array.isArray(group) && group.every((entry) => typeof entry === "string"))) {
    throw new Error(".changeset/config.json fixed and linked must be arrays of string arrays");
  }
  return {
    baseBranch: config.baseBranch ?? "main",
    groupPatterns: groups.flat(),
    hasIgnore: ignore.length > 0,
    changedFile: compilePatterns(changedFilePatterns),
    ignored: compilePatterns(ignore),
    versionPrivate,
  };
}

/**
 * Parse a changeset's front matter into its releases. Throws on anything the
 * simple `"name": bump` form does not cover, so an odd file fails closed.
 */
export function parseChangeset(content) {
  const lines = content.replace(/^\uFEFF/, "").trimStart().split(/\r?\n/);
  if (lines[0].trim() !== "---") throw new Error("missing front matter");
  const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (close === -1) throw new Error("unterminated front matter");
  const releases = [];
  for (const line of lines.slice(1, close)) {
    const text = line.trimEnd();
    if (text.trim() === "" || text.trim().startsWith("#")) continue;
    if (/^\s/.test(text)) throw new Error(`indented front matter line ${JSON.stringify(line)}`);
    const match =
      /^(?:"([^"\\]+)"|'([^']+)'|([^\s:'"#@`!&*|>%{}[\],?-][^:#]*?))\s*:\s+(?:"([a-z]+)"|'([a-z]+)'|([a-z]+))(?:\s+#.*)?$/.exec(
        text
      );
    if (!match) throw new Error(`cannot read front matter line ${JSON.stringify(line)}`);
    const name = match[1] ?? match[2] ?? match[3];
    if (match[3] !== undefined && /^(?:~|null|Null|NULL|_)$/.test(name)) {
      throw new Error(`${name} is not a package name`);
    }
    const type = match[4] ?? match[5] ?? match[6];
    if (releases.some((release) => release.name === name)) throw new Error(`${name} is listed twice`);
    if (!BUMPS.has(type) && type !== "none") throw new Error(`${name} has unknown bump ${type}`);
    releases.push({ name, type });
  }
  return releases;
}

/** Mirrors Changesets' shouldSkipPackage, inverted. */
const isVersioned = (config, pkg) =>
  pkg.hasVersion && (config.versionPrivate || !pkg.private) && !config.ignored(pkg.name);

/** True for a file Changesets reads as a changeset: `.changeset/` or `.changeset/pre/`, `<name>.md`. */
export function isChangesetFile(path) {
  return (
    /^\.changeset\/(?:pre\/)?[^/.][^/]*\.md$/.test(path) &&
    !/^\.changeset\/(?:pre\/)?(?:readme|agents|claude|gemini)\.md$/i.test(path)
  );
}

/**
 * Decide the result from already-gathered inputs. No I/O.
 *
 * packages: [{ name, dir, private, dependencies: string[] }] with dir "." for a single-package repo.
 * changes: [{ status, path }] from `git diff --name-status --no-renames base...head`.
 * changesets: [{ path, releases } | { path, error }] for each changeset the PR added or modified.
 * pending: the same for every changeset in the head tree, which `changeset version` will read.
 * pr: { author, headRef, headRepo, baseRepo }.
 * head: { config, packages } read from the head commit. Changeset names must
 * resolve there, where `changeset version` will run; what needs a changeset
 * still comes from the base.
 */
export function evaluate({ config, packages, changes, changesets, pr, head, pending = changesets }) {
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

  const versioned = (pkg) => isVersioned(config, pkg);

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

  // `changeset version` runs on the head layout over every pending changeset, so
  // each name in each of them, and each fixed or linked entry, must resolve there.
  const layout = head ?? { config, packages };
  const errors = [];
  for (const changeset of pending) {
    if (changeset.error) {
      errors.push(`${changeset.path}: ${changeset.error}`);
      continue;
    }
    for (const { name } of changeset.releases) {
      const candidates = layout.packages
        .filter((pkg) => pkg.name === name)
        .map((pkg) => isVersioned(layout.config, pkg));
      if (candidates.length === 0) errors.push(`${changeset.path}: ${name} is not a package in this repository`);
      else if (!candidates.includes(true)) errors.push(`${changeset.path}: ${name} is not versioned by Changesets`);
    }
  }
  // Changesets refuses a versioned package with a runtime dependency on a skipped
  // one (alsoSkipDependentsOfSkipped); bundle unversioned packages as devDependencies.
  if (layout.config.hasIgnore || !layout.config.versionPrivate) {
    for (const pkg of layout.packages.filter((candidate) => isVersioned(layout.config, candidate))) {
      for (const dep of pkg.runtimeDependencies ?? []) {
        const target = layout.packages.find((candidate) => candidate.name === dep);
        if (target && !isVersioned(layout.config, target)) {
          errors.push(`${pkg.dir}/package.json: ${pkg.name} depends on unversioned ${dep}; make it a devDependency`);
        }
      }
    }
  }
  for (const entry of layout.config.groupPatterns ?? []) {
    let pattern;
    try {
      pattern = globToRegExp(entry);
    } catch (error) {
      errors.push(`.changeset/config.json: ${error.message}`);
      continue;
    }
    if (!layout.packages.some((pkg) => pattern.test(pkg.name))) {
      errors.push(`.changeset/config.json: fixed or linked entry ${entry} does not match any package`);
    }
  }
  const named = new Map();
  let empty = false;
  for (const changeset of changesets) {
    if (changeset.error) continue;
    if (changeset.releases.length === 0) empty = true;
    for (const { name, type } of changeset.releases) {
      if (BUMPS.has(type)) named.set(name, type);
    }
  }
  if (errors.length > 0) {
    return { ok: false, message: ["Changesets cannot version this layout:", ...errors.map((e) => `  ${e}`)].join("\n") };
  }

  if (required.size === 0) {
    return { ok: true, message: "No versioned package changed." };
  }
  if (empty) {
    return { ok: true, message: "Empty changeset: this pull request releases nothing." };
  }
  // A renamed package keeps its directory, so its new name covers it.
  const headName = new Map((head?.packages ?? []).map((pkg) => [pkg.dir, pkg.name]));
  const dirOf = new Map(packages.map((pkg) => [pkg.name, pkg.dir]));
  const missing = [...required].filter(
    ([name]) => !named.has(name) && !named.has(headName.get(dirOf.get(name)))
  );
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

/**
 * Find the workspace packages from the root package.json `workspaces` field.
 * `tree` reads one commit: readFile(path) returns text or undefined, and
 * listDirs(dir) returns the names of its subdirectories.
 */
export function readPackages(tree) {
  const readJson = (path) => {
    const text = tree.readFile(path);
    return text === undefined ? undefined : JSON.parse(text);
  };
  const rootManifest = readJson("package.json");
  if (!rootManifest) throw new Error("Missing root package.json");
  if (tree.readFile("pnpm-workspace.yaml") !== undefined) {
    throw new Error("pnpm-workspace.yaml is not supported: list workspaces in package.json");
  }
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
        for (const name of tree.listDirs(parent)) dirs.push(posix.join(parent, name));
      } else {
        throw new Error(`Unsupported workspaces pattern ${JSON.stringify(pattern)}: use dir or dir/*`);
      }
    }
  }
  const manifests = dirs
    .map((dir) => ({ dir, manifest: readJson(dir === "." ? "package.json" : `${dir}/package.json`) }))
    .filter(({ manifest }) => manifest !== undefined);
  const names = new Set(manifests.map(({ manifest }) => manifest.name));
  return manifests.map(({ dir, manifest }) => {
    if (typeof manifest.name !== "string") throw new Error(`${dir}/package.json has no name`);
    const deps = new Set(DEPENDENCY_FIELDS.flatMap((field) => Object.keys(manifest[field] ?? {})));
    return {
      name: manifest.name,
      dir,
      private: manifest.private === true,
      hasVersion: typeof manifest.version === "string",
      dependencies: [...deps].filter((dep) => names.has(dep) && dep !== manifest.name),
      runtimeDependencies: RUNTIME_FIELDS.flatMap((field) => Object.keys(manifest[field] ?? {})).filter(
        (dep) => names.has(dep) && dep !== manifest.name
      ),
    };
  });
}

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function objectType(root, object) {
  try {
    return execFileSync("git", ["cat-file", "-t", object], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

/** Read files from one commit without checking it out. */
function commitTree(root, sha) {
  return {
    readFile: (path) =>
      objectType(root, `${sha}:${path}`) === "blob" ? git(root, ["show", `${sha}:${path}`]) : undefined,
    listDirs: (dir) => {
      if (objectType(root, `${sha}:${dir}`) !== "tree") return [];
      return git(root, ["ls-tree", "-z", "-d", "--name-only", `${sha}:${dir}`])
        .split("\0")
        .filter(Boolean);
    },
  };
}

export function run(env = process.env, root = process.cwd()) {
  if (env.EVENT_NAME !== "pull_request" && env.EVENT_NAME !== "pull_request_target") {
    return { ok: true, message: `Not a pull request (${env.EVENT_NAME || "no event"}): nothing to check.` };
  }
  for (const key of ["BASE_SHA", "HEAD_SHA"]) {
    if (!env[key]) throw new Error(`${key} is not set`);
  }
  // Rules come from the base commit, so a pull request cannot loosen its own check.
  const base = git(root, ["merge-base", env.BASE_SHA, env.HEAD_SHA]).trim();
  const tree = commitTree(root, base);
  const configText = tree.readFile(".changeset/config.json");
  if (configText === undefined) throw new Error("Missing .changeset/config.json on the base branch");
  const config = readConfig(JSON.parse(configText));
  const packages = readPackages(tree);
  const fields = git(root, ["diff", "--name-status", "--no-renames", "-z", `${env.BASE_SHA}...${env.HEAD_SHA}`, "--"])
    .split("\0")
    .slice(0, -1);
  const changes = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    changes.push({ status: fields[index], path: fields[index + 1] });
  }
  const readChangeset = (path) => {
    try {
      return { path, releases: parseChangeset(git(root, ["show", `${env.HEAD_SHA}:${path}`])) };
    } catch (error) {
      return { path, error: error.message };
    }
  };
  const pending = git(root, ["ls-tree", "-z", "--name-only", env.HEAD_SHA, "--", ".changeset/", ".changeset/pre/"])
    .split("\0")
    .filter(isChangesetFile)
    .map(readChangeset);
  const touched = new Set(
    changes.filter(({ status }) => status === "A" || status === "M").map(({ path }) => path)
  );
  const changesets = pending.filter(({ path }) => touched.has(path));
  const headTree = commitTree(root, env.HEAD_SHA);
  const headConfig = headTree.readFile(".changeset/config.json");
  if (headConfig === undefined) throw new Error("The pull request removes .changeset/config.json");
  const head = { config: readConfig(JSON.parse(headConfig)), packages: readPackages(headTree) };
  return evaluate({
    config,
    packages,
    changes,
    changesets,
    pending,
    head,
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
