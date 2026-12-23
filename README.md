# workflows

Reusable GitHub Actions workflows and default repository configuration for
[Abijith Suresh](https://github.com/abijith-suresh)'s repositories. Callers keep
their triggers and application-specific checks, deployment, and publishing
logic.

## Adopting a workflow

1. Inspect the caller's existing CI and choose a shared job from
   [.github/workflows/](.github/workflows/). Only files exposing `workflow_call`
   are reusable.
2. Choose a release, resolve its tag to a full commit SHA, and read the workflow
   at that SHA. Its declarations, commands, and caller comments define what to
   configure; the current branch may differ.
3. Start from the matching caller file in [templates/](templates/). Replace each
   `FULL_COMMIT_SHA # vX.Y.Z` with the chosen SHA and its exact tag. Pin every
   reference to this repository at the same release. Keep event and branch
   filters in the caller. For other project layouts, add a root wrapper or keep
   the job local.
4. Grant the called jobs' required permissions and pass only declared secrets
   by name. Scope named tokens separately; job permissions govern `GITHUB_TOKEN`.
   Keep ordinary PR CI read-only and free of secrets.
5. Run the caller's checks and lint its workflows. Exercise the intended Actions
   event and confirm check names before updating branch protection. On upgrades,
   review the workflow diff and release notes, then repeat validation.
   Dependabot's `github-actions` ecosystem proposes pin updates; auto-merge
   skips that ecosystem, so each one gets a human review.

## Standard caller set

Projects in the standard setup copy these caller files from
[templates/.github/workflows/](templates/.github/workflows/), with the same file
and job names:

| Caller file | Jobs | Extra setup |
|---|---|---|
| `ci.yml` | `ci`, `gate` | root `mise.toml`, one lockfile, the root scripts its settings need; dependency review needs a public repository or the licensing for it |
| `pr-title.yml` | `pr-title` | none |
| `dependabot-auto-merge.yml` | `dependabot` | Dependabot config and auto-merge enabled in repository settings |
| `release-please.yml` | `release-please` | root release-please config and manifest, `RELEASE_PLEASE_TOKEN` secret |

Require exactly two checks in branch protection: `gate` and
`pr-title / Validate title`. `gate` runs the [gate
action](.github/actions/gate/action.yml), which fails unless every job in its
`needs` succeeded. Keep its `if: always()`: GitHub counts a skipped required
check as passed, so a run cancelled before its jobs finish must still get a
failing gate.
Repository-local jobs (a qpdf smoke, for example) go in `ci.yml` and in the
gate's `needs`. Every job runs on every pull request: do not add path filters,
because the gate treats a skipped job as a failure. Keep no inline copies of the
shared jobs. The shared workflow is the only implementation.

## Dev build failure alerts

A publish workflow that puts a `dev` build on npm on every merge can run the
[failure-issue action](.github/actions/failure-issue/action.yml) as its final
job, so a failed publish job opens one tracking issue assigned to the
repository owner and the next successful built run closes it. Repeat failures
comment on the same issue instead of opening new ones. Add it under `jobs:` as
the only step of a job that needs the publish jobs, with `issues: write` on
that job alone:

```yaml
  failure-issue:
    name: failure-issue
    if: ${{ !cancelled() }}
    needs: [dev]
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    permissions:
      actions: read
      issues: write
    steps:
      - uses: abijith-suresh/workflows/.github/actions/failure-issue@FULL_COMMIT_SHA # vX.Y.Z
        with:
          needs: ${{ toJSON(needs) }}
          built: ${{ needs.dev.outputs.built }}
```

Pass `built` as an explicit `true` or `false` when a successful run can publish
nothing; `false` does not count as a recovery. Otherwise omit it and need every
publish job.

Put concurrency on the jobs, not the workflow: `queue: max` on the release job,
and a separate group without a queue on the dev job, so close merges publish one
dev build.

## Continuous integration

[ci.yml](.github/workflows/ci.yml) is the shared CI for Node and Bun projects.
It installs the tools pinned in the root `mise.toml` and the one lockfile, then
runs named root scripts. Its header lists each script, and its inputs say when
the script is needed. Put every check that has no script of its own in `verify`,
so CI and a local run agree.

Callers differ only in their settings:

| Project | `with:` |
|---|---|
| Site with browser tests | none |
| Long browser suite | `browser-jobs: 4` splits it over four parallel jobs |
| No browser tests | `browser-jobs: 0` |
| Installable CLI | `test-windows: true`, `test-macos: true`, `npm-package: true` |
| Changesets workspace | `changesets: true`; uninstall the Changesets bot |

A setting and its script must come and go together: CI fails when only one of
them is there. A pull request that removes both passes, so look for that in
review. `ci / verify` also fails when the caller's `gate` does not need every
other job in its file, can be skipped, or does more than run the gate action.

When a browser job leaves results, passed or failed, they upload as
`browser-results-<job>`. The last inner job, `result`, fails unless every other
job succeeded or was skipped because its setting is off.

## New kind of project

`ci.yml` is the Node and Bun implementation, not a general one. For anything
else, such as a native Windows app:

1. Use the gate action, the title check and Dependabot auto-merge as they are,
   and call [dependency-review.yml](.github/workflows/dependency-review.yml)
   directly.
2. Add one local job that builds and tests the project, and list it in the same
   gate's `needs`.
3. Move that job here when a second repository needs it.

## Shared defaults

[templates/](templates/) mirrors where each file goes in a consumer:

| File | Default |
|---|---|
| `.github/dependabot.yml` | weekly grouped minor and patch updates for the package manager and for GitHub Actions |
| `release-please-config.json`, `.release-please-manifest.json` | single `node` package; before 1.0, features bump the patch and breaking changes the minor; default `v` tags |
| `commitlint.config.ts` | the same types, length, and full-stop rules as the PR title check |

Copy a default, then change it only where the project needs to. Projects that
use the shared CI also pin their tools at exact versions in a root `mise.toml`,
the only version source.

## Releases and tags

Single-package repositories release with release-please and tag `vX.Y.Z`, the
release-please default. Leave `include-v-in-tag` and `include-v-in-release-name`
unset for the shared
[release-please.yml](.github/workflows/release-please.yml). Workspaces that
publish several packages with Changesets keep its `<package>@<version>` tags, and
declare in `.changeset/config.json` which packages are versioned
(`privatePackages`, `ignore`) and which of their files count as a change
(`changedFilePatterns`). The changeset action reads those settings, so a
private site or docs package never needs a changeset. This
repository follows the same standard; releases 0.5.0 through 0.8.1 carry both
the unprefixed tag they were cut with and a matching `v` tag.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for changes to this repository and
[SECURITY.md](SECURITY.md) to report vulnerabilities.

Published changes appear in [releases](https://github.com/abijith-suresh/workflows/releases)
and the generated [changelog](CHANGELOG.md).

[MIT license](LICENSE).
