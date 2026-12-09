import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";

import { evaluate, globToRegExp, isChangesetFile, parseChangeset, readConfig, run } from "./check.mjs";

describe("globToRegExp", () => {
  const cases = [
    ["**", "src/a/b.ts", true],
    ["src/**", "src/index.ts", true],
    ["src/**", "src/deep/index.ts", true],
    ["src/**", "test/index.ts", false],
    ["**/*.test.ts", "a.test.ts", true],
    ["**/*.test.ts", "src/x/a.test.ts", true],
    ["*.json", "package.json", true],
    ["*.json", "src/package.json", false],
    ["{src,bin}/**", "bin/cli.js", true],
    ["**", ".npmrc", false],
    ["src/**", "src/.hidden/x.ts", false],
    ["@scope/*", "@scope/site", true],
    ["./src/**", "src/a.ts", true],
    ["src/**", "src", true],
    ["src/**", "srcx", false],
    ["*/**", "a.ts", false],
    ["src/**.ts", "src/x/y.ts", false],
    ["src/**.ts", "src/y.ts", true],
    ["src/a*/**", "src/ab.ts", false],
    ["src/a*/**", "src/ab/c.ts", true],
  ];
  for (const [glob, path, expected] of cases) {
    test(`${glob} ${expected ? "matches" : "does not match"} ${path}`, () => {
      assert.equal(globToRegExp(glob).test(path), expected);
    });
  }
});

test("globToRegExp rejects syntax it does not support", () => {
  for (const glob of ["src/**/*.[jt]s", "*.+(ts|js)", "src/@(a|b).ts", "a\\b", "{a,b", "{1..3}.js"]) {
    assert.throws(() => globToRegExp(glob), undefined, glob);
  }
});

describe("parseChangeset", () => {
  test("reads quoted and bare names", () => {
    const text = "---\n\"@a/cli\": minor\n'b': patch\nc: major\n---\n\nSummary\n";
    assert.deepEqual(parseChangeset(text), [
      { name: "@a/cli", type: "minor" },
      { name: "b", type: "patch" },
      { name: "c", type: "major" },
    ]);
  });
  test("reads an empty changeset", () => {
    assert.deepEqual(parseChangeset("---\n---\n"), []);
  });
  test("accepts a leading blank line", () => {
    assert.deepEqual(parseChangeset('\n---\n"a": patch\n---\n'), [{ name: "a", type: "patch" }]);
  });
  test("reads quoted bumps", () => {
    assert.deepEqual(parseChangeset('---\n"a": "patch"\n---\n'), [{ name: "a", type: "patch" }]);
  });
  test("rejects what @changesets/parse rejects", () => {
    assert.throws(() => parseChangeset('---\n"a": patch\n"a": minor\n---\n'), /twice/);
    assert.throws(() => parseChangeset("---\n@x/cli: patch\n---\n"));
    assert.throws(() => parseChangeset('---\n"a":patch\n---\n'));
    assert.throws(() => parseChangeset('---\n"a": patch\n...\n\nSummary\n'));
    assert.throws(() => parseChangeset('---\n  "a": patch\n"b": minor\n---\n'));
    assert.throws(() => parseChangeset('---\n"a": patch#x\n---\n'));
    assert.deepEqual(parseChangeset('---\n"a": patch # note\n---\n'), [{ name: "a", type: "patch" }]);
  });
  test("rejects missing front matter and unknown bumps", () => {
    assert.throws(() => parseChangeset("no front matter"));
    assert.throws(() => parseChangeset("---\n\"a\": huge\n---\n"));
    assert.throws(() => parseChangeset("---\n\"a\": patch\n"));
  });
});

test("isChangesetFile follows Changesets discovery", () => {
  assert.equal(isChangesetFile(".changeset/brave-cats.md"), true);
  assert.equal(isChangesetFile(".changeset/README.md"), false);
  assert.equal(isChangesetFile(".changeset/.hidden.md"), false);
  assert.equal(isChangesetFile(".changeset/nested/x.md"), false);
  assert.equal(isChangesetFile(".changeset/config.json"), false);
  assert.equal(isChangesetFile(".changeset/pre/typo.md"), true);
  assert.equal(isChangesetFile(".changeset/AGENTS.md"), false);
});

describe("readConfig", () => {
  test("private packages are versioned only with privatePackages.version true", () => {
    assert.equal(readConfig({ privatePackages: false }).versionPrivate, false);
    assert.equal(readConfig({ privatePackages: { version: false } }).versionPrivate, false);
    assert.equal(readConfig({}).versionPrivate, false);
    assert.equal(readConfig({ privatePackages: { version: true } }).versionPrivate, true);
  });
  test("changedFilePatterns match in order, like Changesets 4", () => {
    const { changedFile } = readConfig({ changedFilePatterns: ["**", "!test/**", "!**/*.md"] });
    assert.equal(changedFile("src/a.ts"), true);
    assert.equal(changedFile("test/a.ts"), false);
    assert.equal(changedFile("README.md"), false);
    const reinclude = readConfig({ changedFilePatterns: ["**", "!**/*.md", "README.md"] }).changedFile;
    assert.equal(reinclude("README.md"), true);
    assert.equal(readConfig({ changedFilePatterns: ["!test/**", "**"] }).changedFile("test/a.ts"), true);
    assert.equal(readConfig({ changedFilePatterns: ["!docs/**"] }).changedFile("src/a.ts"), false);
  });
  test("rejects malformed fields", () => {
    assert.throws(() => readConfig({ changedFilePatterns: "src/**" }));
    assert.throws(() => readConfig({ ignore: [1] }));
  });
});

// A CLI that bundles a private core package, plus a private marketing site.
const packages = [
  { name: "@x/cli", dir: "apps/cli", private: false, hasVersion: true, dependencies: ["@x/core"] },
  { name: "@x/core", dir: "packages/core", private: true, hasVersion: true, dependencies: ["@x/util"] },
  { name: "@x/util", dir: "packages/util", private: true, hasVersion: true, dependencies: [] },
  { name: "@x/site", dir: "apps/site", private: true, hasVersion: true, dependencies: ["@x/core"] },
];
const pr = { author: "someone", headRef: "feature", headRepo: "o/r", baseRepo: "o/r" };
const config = readConfig({ privatePackages: false, changedFilePatterns: ["**", "!test/**", "!**/*.md"] });
const check = (changes, changesets = [], overrides = {}) =>
  evaluate({ config, packages, changes, changesets, pr: { ...pr, ...overrides } });
const modified = (...paths) => paths.map((path) => ({ status: "M", path }));
const cliPatch = [{ path: ".changeset/a.md", releases: [{ name: "@x/cli", type: "patch" }] }];

describe("evaluate", () => {
  test("site-only and docs-only changes need nothing", () => {
    assert.equal(check(modified("apps/site/src/index.astro", "apps/cli/README.md", "README.md")).ok, true);
  });
  test("tests of a released package need nothing", () => {
    assert.equal(check(modified("apps/cli/test/a.test.ts")).ok, true);
  });
  test("a released package change needs a changeset naming it", () => {
    const result = check(modified("apps/cli/src/index.ts"));
    assert.equal(result.ok, false);
    assert.match(result.message, /@x\/cli:\n {2}apps\/cli\/src\/index.ts/);
    assert.equal(check(modified("apps/cli/src/index.ts"), cliPatch).ok, true);
  });
  test("a change to a bundled private package counts against the released package", () => {
    const result = check(modified("packages/util/src/a.ts"));
    assert.equal(result.ok, false);
    assert.match(result.message, /@x\/cli:\n {2}packages\/util\/src\/a.ts/);
    assert.doesNotMatch(result.message, /@x\/site/);
  });
  test("an empty changeset releases nothing on purpose", () => {
    assert.equal(check(modified("apps/cli/src/index.ts"), [{ path: ".changeset/e.md", releases: [] }]).ok, true);
  });
  test("a changeset for an unknown or unversioned package fails", () => {
    const unknown = [{ path: ".changeset/a.md", releases: [{ name: "nope", type: "patch" }] }];
    assert.equal(check(modified("README.md"), unknown).ok, false);
    const site = [{ path: ".changeset/a.md", releases: [{ name: "@x/site", type: "patch" }] }];
    assert.equal(check(modified("README.md"), site).ok, false);
  });
  test("an unreadable changeset fails", () => {
    assert.equal(check(modified("apps/cli/src/a.ts"), [{ path: ".changeset/a.md", error: "bad" }]).ok, false);
  });
  test("a none bump does not cover a change", () => {
    const none = [{ path: ".changeset/a.md", releases: [{ name: "@x/cli", type: "none" }] }];
    assert.equal(check(modified("apps/cli/src/a.ts"), none).ok, false);
  });
  test("same-repository Dependabot pull requests are exempt", () => {
    assert.equal(check(modified("apps/cli/package.json"), [], { author: "dependabot[bot]" }).ok, true);
    const fork = { author: "dependabot[bot]", headRepo: "fork/r" };
    assert.equal(check(modified("apps/cli/package.json"), [], fork).ok, false);
  });
  test("the generated version pull request is exempt only when it holds release output", () => {
    const release = { headRef: "changeset-release/main" };
    const output = [
      { status: "D", path: ".changeset/a.md" },
      ...modified("apps/cli/package.json", "apps/cli/CHANGELOG.md", "package-lock.json"),
    ];
    assert.equal(check(output, [], release).ok, true);
    assert.equal(check([...output, ...modified("apps/cli/src/a.ts")], [], release).ok, false);
    assert.equal(check(output, [], { ...release, headRepo: "fork/r" }).ok, false);
  });
  test("every changed versioned package must be named", () => {
    const both = [
      { name: "@x/a", dir: "packages/a", private: false, hasVersion: true, dependencies: [] },
      { name: "@x/b", dir: "packages/b", private: false, hasVersion: true, dependencies: ["@x/a"] },
    ];
    const changes = modified("packages/a/x.ts", "packages/b/x.ts");
    const onlyA = [{ path: ".changeset/a.md", releases: [{ name: "@x/a", type: "minor" }] }];
    const result = evaluate({ config: readConfig({}), packages: both, changes, changesets: onlyA, pr });
    assert.equal(result.ok, false);
    assert.match(result.message, /@x\/b:/);
  });
  test("packages without a version need nothing", () => {
    const unversioned = [{ name: "@x/m", dir: "apps/m", private: false, hasVersion: false, dependencies: [] }];
    const result = evaluate({ config: readConfig({}), packages: unversioned, changes: modified("apps/m/a.ts"), changesets: [], pr });
    assert.equal(result.ok, true);
  });
  test("a changeset may name a package the pull request adds or starts versioning", () => {
    const added = [{ path: ".changeset/a.md", releases: [{ name: "@x/new", type: "minor" }] }];
    const head = {
      config,
      packages: [...packages, { name: "@x/new", dir: "packages/new", private: false, hasVersion: true, dependencies: [] }],
    };
    const changes = modified("packages/new/index.ts");
    assert.equal(evaluate({ config, packages, changes, changesets: added, pr, head }).ok, true);
    assert.equal(evaluate({ config, packages, changes, changesets: added, pr }).ok, false);
  });
  test("a changeset naming a package gone at head fails", () => {
    const old = [{ path: ".changeset/a.md", releases: [{ name: "@x/cli", type: "major" }] }];
    const head = { config, packages: packages.filter((pkg) => pkg.name !== "@x/cli") };
    const result = evaluate({ config, packages, changes: modified("apps/cli/src/a.ts"), changesets: old, pr, head });
    assert.equal(result.ok, false);
    assert.match(result.message, /not a package/);
  });
  test("ignored packages need nothing", () => {
    const ignoring = readConfig({ privatePackages: false, ignore: ["@x/*"] });
    const result = evaluate({ config: ignoring, packages, changes: modified("apps/cli/src/a.ts"), changesets: [], pr });
    assert.equal(result.ok, true);
  });
  test("a single-package repository is its own package", () => {
    const root = [{ name: "skills", dir: ".", private: true, hasVersion: true, dependencies: [] }];
    const versionPrivate = readConfig({ privatePackages: { version: true } });
    const result = evaluate({ config: versionPrivate, packages: root, changes: modified("skills/x/SKILL.md"), changesets: [], pr });
    assert.equal(result.ok, false);
  });
});

describe("run against a git repository", () => {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const write = (root, files) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), typeof content === "string" ? content : JSON.stringify(content));
    }
  };
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), "changeset-check-"));
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.email", "test@example.com");
    git(root, "config", "user.name", "test");
    write(root, {
      "package.json": { name: "root", private: true, workspaces: ["apps/*", "packages/*"] },
      ".changeset/config.json": { privatePackages: false, changedFilePatterns: ["**", "!test/**"] },
      "apps/cli/package.json": { name: "@x/cli", version: "1.0.0", devDependencies: { "@x/core": "*" } },
      "apps/cli/src/index.ts": "1",
      "apps/site/package.json": { name: "@x/site", version: "0.0.0", private: true },
      "packages/core/package.json": { name: "@x/core", version: "0.0.0", private: true },
      "packages/core/src/a.ts": "1",
    });
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    return { root, base: git(root, "rev-parse", "HEAD") };
  };
  const commit = (root, files) => {
    write(root, files);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "head");
    return git(root, "rev-parse", "HEAD");
  };
  const env = (base, head) => ({
    EVENT_NAME: "pull_request",
    BASE_SHA: base,
    HEAD_SHA: head,
    HEAD_REF: "feature",
    HEAD_REPO: "o/r",
    BASE_REPO: "o/r",
    PR_AUTHOR: "someone",
  });

  test("passes on push events without reading anything", () => {
    assert.equal(run({ EVENT_NAME: "push" }, tmpdir()).ok, true);
  });

  test("site change passes, bundled core change fails, a changeset fixes it", (t) => {
    const { root, base } = setup();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const site = commit(root, { "apps/site/index.astro": "x" });
    assert.equal(run(env(base, site), root).ok, true);
    const core = commit(root, { "packages/core/src/a.ts": "2" });
    const failed = run(env(base, core), root);
    assert.equal(failed.ok, false);
    assert.match(failed.message, /packages\/core\/src\/a.ts/);
    const fixed = commit(root, { ".changeset/fix.md": '---\n"@x/cli": patch\n---\n\nFix.\n' });
    assert.equal(run(env(base, fixed), root).ok, true);
  });

  test("a pull request cannot loosen its own rules", (t) => {
    const { root, base } = setup();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const head = commit(root, {
      ".changeset/config.json": { privatePackages: false, changedFilePatterns: ["nothing"] },
      "apps/cli/src/index.ts": "2",
    });
    assert.equal(run(env(base, head), root).ok, false);
  });

  test("finds packages in directories with special characters", (t) => {
    const { root } = setup();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const base = commit(root, { "packages/café/package.json": { name: "@x/cafe", version: "1.0.0" } });
    const head = commit(root, { "packages/café/index.ts": "1" });
    const result = run(env(base, head), root);
    assert.equal(result.ok, false);
    assert.match(result.message, /@x\/cafe/);
  });

  test("a changeset may name the package's new name after a rename", (t) => {
    const { root, base } = setup();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const head = commit(root, {
      "apps/cli/package.json": { name: "@x/renamed", version: "1.0.0", devDependencies: { "@x/core": "*" } },
      ".changeset/rename.md": '---\n"@x/renamed": major\n---\n\nRename.\n',
    });
    assert.equal(run(env(base, head), root).ok, true);
  });

  test("a rename that strands a changeset pending on main fails", (t) => {
    const { root } = setup();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const base = commit(root, { ".changeset/pending.md": '---\n"@x/cli": minor\n---\n\nPending.\n' });
    const head = commit(root, {
      "apps/cli/package.json": { name: "@x/renamed", version: "1.0.0", devDependencies: { "@x/core": "*" } },
      ".changeset/rename.md": '---\n"@x/renamed": major\n---\n\nRename.\n',
    });
    const result = run(env(base, head), root);
    assert.equal(result.ok, false);
    assert.match(result.message, /pending.md: @x\/cli is not a package/);
  });

  test("a fixed group that no longer matches a package fails", (t) => {
    const { root } = setup();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const base = commit(root, {
      ".changeset/config.json": { privatePackages: false, changedFilePatterns: ["**", "!test/**"], fixed: [["@x/cli"]] },
    });
    const head = commit(root, {
      "apps/cli/package.json": { name: "@x/renamed", version: "1.0.0" },
      ".changeset/rename.md": '---\n"@x/renamed": major\n---\n\nRename.\n',
    });
    const result = run(env(base, head), root);
    assert.equal(result.ok, false);
    assert.match(result.message, /fixed or linked entry @x\/cli/);
  });

  test("a versioned package depending at runtime on an unversioned one fails", (t) => {
    const { root, base } = setup();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const head = commit(root, {
      "apps/cli/package.json": { name: "@x/cli", version: "1.0.0", dependencies: { "@x/core": "*" } },
      ".changeset/dep.md": '---\n"@x/cli": patch\n---\n\nDep.\n',
    });
    const result = run(env(base, head), root);
    assert.equal(result.ok, false);
    assert.match(result.message, /depends on unversioned @x\/core/);
  });

  test("checks changesets under .changeset/pre", (t) => {
    const { root, base } = setup();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const head = commit(root, { ".changeset/pre/typo.md": '---\n"does-not-exist": minor\n---\n\nhi\n' });
    assert.equal(run(env(base, head), root).ok, false);
  });

  test("fails closed without a Changesets config", (t) => {
    const { root, base } = setup();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    rmSync(join(root, ".changeset"), { recursive: true });
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "drop config");
    const head = git(root, "rev-parse", "HEAD");
    assert.throws(() => run(env(head, head), root), /Missing .changeset\/config.json/);
  });
});
