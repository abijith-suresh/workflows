// Runs check.mjs in real git repositories, one per case.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "check.mjs");
const config = { changedFilePatterns: ["**", "!test/**", "!**/*.md", "KEEP.md"] };
const cli = { name: "@x/cli", version: "1.0.0", devDependencies: { "@x/core": "*" } };

// A published CLI that bundles a private core, which uses a private util, plus a private site.
const base = {
  "package.json": { private: true, workspaces: ["apps/*", "packages/util", "packages/core"] },
  ".changeset/config.json": config,
  ".changeset/README.md": "About changesets",
  ".changeset/AGENTS.md": "About changesets",
  ".changeset/old.md": '---\n"@x/cli": minor\n---\n\nAlready on main.\n',
  "apps/cli/package.json": cli,
  "apps/site/package.json": { name: "@x/site", version: "0.0.0", private: true, dependencies: { "@x/core": "*" } },
  "packages/core/package.json": { name: "@x/core", version: "0.0.0", private: true, dependencies: { "@x/util": "*" } },
  "packages/util/package.json": { name: "@x/util", version: "0.0.0", private: true, dependencies: { "@x/core": "*" } },
};
const src = { "apps/cli/src/a.ts": "1" };
const patch = (name, bump = "patch") => ({ ".changeset/new.md": `---\n"${name}": ${bump}\n---\n\nChange.\n` });
const raw = (text) => ({ ...src, ".changeset/new.md": text });
const dependabot = { PR_AUTHOR: "dependabot[bot]" };
const release = { HEAD_REF: "changeset-release/main" };
const output = { ".changeset/old.md": null, "apps/cli/package.json": { ...cli, version: "1.1.0" }, "apps/cli/CHANGELOG.md": "1.1.0", "package-lock.json": "{}" };
const fork = { HEAD_REPO: "fork/r" };

const PASS = 0;
const missing = /changed without a changeset[^]*@x\/cli:/;
const cases = [
  // name, files changed by the pull request (null deletes), expected, environment, base files, files main gained since
  ["a package change needs a changeset", src, missing],
  ["a changeset covers it", { ...src, ...patch("@x/cli") }, PASS],
  ["a changeset already on main does not cover it", { ...src, "README.md": "x" }, missing],
  ["a none bump does not cover it", { ...src, ...patch("@x/cli", "none") }, missing],
  ["an empty changeset releases nothing", raw("---\n---\n"), PASS],
  ["a bundled private package counts against the CLI", { "packages/util/a.ts": "1" }, missing],
  ["a private site needs nothing", { "apps/site/a.ts": "1" }, PASS],
  ["files outside packages need nothing", { "README.md": "1", "scripts/a.mjs": "1" }, PASS],
  ["excluded files need nothing", { "apps/cli/test/a.ts": "1", "apps/cli/docs/a.md": "1" }, PASS],
  ["a later pattern includes a file again", { "apps/cli/KEEP.md": "1" }, missing],
  ["deleting a source file counts", { "apps/cli/src/a.ts": null }, missing, {}, src],
  ["moving a source file to an excluded folder counts", { "apps/cli/src/a.ts": null, "apps/cli/test/a.ts": "1" }, missing, {}, src],
  ["a package without a version needs nothing", { "apps/new/package.json": { name: "@x/new" } }, PASS],
  ["a file belongs to its innermost package", { "apps/site/embed/package.json": { name: "@x/embed", version: "1.0.0" } }, /@x\/embed:/, {}, { "package.json": { workspaces: ["apps/*", "apps/site/embed", "packages/*"] } }],
  ["a new versioned package needs a changeset", { "apps/new/package.json": { name: "@x/new", version: "0.0.0" } }, /@x\/new:/],
  ["every changed package must be named", { ...src, ...patch("@x/cli"), "apps/new/package.json": { name: "@x/new", version: "0.0.0" } }, /@x\/new:/],
  ["a pull request cannot loosen its own rules", { ...src, ".changeset/config.json": { changedFilePatterns: [] } }, missing],
  ["a pull request cannot ignore its own package", { ...src, ".changeset/config.json": { ignore: ["@x/cli"], privatePackages: { version: true } }, ".changeset/old.md": null }, missing],
  ["ignored packages need nothing", src, PASS, {}, { ".changeset/config.json": { ignore: ["@x/cli"], privatePackages: { version: true } }, ".changeset/old.md": null }],
  ["private packages stay unversioned with version false", { "apps/site/a.ts": "1" }, PASS, {}, { ".changeset/config.json": { privatePackages: { version: false } } }],
  ["a pattern may start with ./", src, missing, {}, { ".changeset/config.json": { changedFilePatterns: ["./src/**"] } }],
  ["changes main gained do not count", { "README.md": "1" }, PASS, {}, {}, src],
  ["rules main gained do not count", src, missing, {}, {}, { ".changeset/config.json": { changedFilePatterns: [] } }],
  ["an empty changeset on main does not cover it", src, missing, {}, { ".changeset/empty.md": "---\n---\n" }],
  ["private packages can be versioned", { "apps/site/a.ts": "1" }, /@x\/site:/, {}, { ".changeset/config.json": { privatePackages: { version: true } } }],
  ["a single-package repository is its own package", { "a.ts": "1" }, /^solo:/m, {}, { "package.json": { name: "solo", version: "1.0.0" }, ".changeset/old.md": null }],
  ["an unknown package fails", patch("@x/typo"), /@x\/typo is not a package/],
  ["an unversioned package fails", patch("@x/site"), /@x\/site is not a package/],
  ["a rename that strands a pending changeset fails", { "apps/cli/package.json": { ...cli, name: "@x/new" }, ...patch("@x/new") }, /old.md: @x\/cli is not a package/],
  ["a package listed twice fails", raw('---\n"@x/cli": patch\n"@x/cli": none\n---\n'), /listed twice/],
  ["unbalanced quotes fail", raw('---\n"@x/cli": "patch\n---\n'), /cannot read/],
  ["Windows line endings are fine", raw('---\r\n"@x/cli": patch\r\n---\r\n'), PASS],
  ["an unknown bump fails", patch("@x/cli", "huge"), /cannot read/],
  ["an unquoted scope fails, as in YAML", raw("---\n@x/cli: patch\n---\n"), /cannot read/],
  ["missing front matter fails", raw("Fix.\n"), /no front matter/],
  ["unclosed front matter fails", raw('---\n"@x/cli": patch\n'), /no front matter/],
  ["Dependabot is exempt", src, PASS, dependabot],
  ["a fork is not Dependabot", src, missing, { ...dependabot, ...fork }],
  ["the version pull request is exempt", output, PASS, release],
  ["a version pull request with source changes is not", { ...output, ...src }, missing, release],
  ["a fork is not the version pull request", output, missing, { ...release, ...fork }],
  ["a missing config fails", src, /could not run/, {}, { ".changeset/config.json": null }],
  ["introducing Changesets needs a changeset", { ...src, ".changeset/config.json": config }, missing, {}, { ".changeset/config.json": null }],
  ["introducing Changesets with a changeset passes", { ...src, ...patch("@x/cli"), ".changeset/config.json": config }, PASS, {}, { ".changeset/config.json": null }],
  ["patterns that are not a list fail", src, /must be arrays/, {}, { ".changeset/config.json": { changedFilePatterns: "src/**" } }],
  ["workspaces that match nothing fail", src, /no package here is versioned/, {}, { "package.json": { workspaces: ["nope/*"] } }],
  ["making the last versioned package private fails", { "apps/cli/package.json": { ...cli, private: true }, ".changeset/old.md": null }, /no package here is versioned/],
  ["a config that versions nothing fails", { ".changeset/config.json": { ignore: ["@x/*"] }, ".changeset/old.md": null }, /no package here is versioned/],
  ["a pull request can repair such a config", { ".changeset/config.json": config }, PASS, {}, { ".changeset/config.json": { ignore: ["@x/*"] } }],
  ["a pull request can start versioning a package", { ".changeset/config.json": { privatePackages: { version: true } }, ...patch("@x/site") }, PASS],
  ["deleting the config fails", { ".changeset/config.json": null }, /could not run/],
  ["other events fail", src, /run this action on pull_request/, { BASE_SHA: "" }],
];

for (const [name, files, expected, env = {}, baseFiles = {}, mainGained] of cases) {
  test(name, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "changeset-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });
    const commit = (changes) => {
      for (const [path, content] of Object.entries(changes)) {
        const file = join(cwd, path);
        if (content === null) rmSync(file, { force: true });
        else {
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
        }
      }
      git("add", "-A");
      git("commit", "-qm", "change");
      return git("rev-parse", "HEAD").trim();
    };
    git("init", "-q");
    let BASE_SHA = commit({ ...base, ...baseFiles });
    if (mainGained) {
      const start = BASE_SHA;
      BASE_SHA = commit(mainGained);
      git("checkout", "-q", "--detach", start);
    }
    commit(files);
    const repos = { HEAD_REF: "feature", HEAD_REPO: "o/r", BASE_REPO: "o/r", PR_AUTHOR: "someone" };
    const result = spawnSync(process.execPath, [script], { cwd, encoding: "utf8", env: { ...process.env, BASE_SHA, ...repos, ...env } });
    assert.equal(result.status, expected === PASS ? 0 : 1, result.stdout + result.stderr);
    if (expected !== PASS) assert.match(result.stdout, expected);
  });
}
