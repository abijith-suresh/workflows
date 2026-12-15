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
| `ci.yml` | `ci`, `dependency-review`, `gate` | root `mise.toml`, `bun.lock`, package scripts; dependency review needs a public repository or the licensing for it |
| `pr-title.yml` | `pr-title` | none |
| `dependabot-auto-merge.yml` | `dependabot` | Dependabot config and auto-merge enabled in repository settings |
| `release-please.yml` | `release-please` | root release-please config and manifest, `RELEASE_PLEASE_TOKEN` secret |
| `vercel-preview-cleanup.yml` | `cleanup` | Vercel project link, `VERCEL_TOKEN` secret |

Require exactly two checks in branch protection: `gate` and
`pr-title / Validate title`. `gate` runs the
[gate action](.github/actions/gate/action.yml), which fails unless every job
in its `needs` succeeded. Repository-local jobs (a qpdf smoke, for example) go
in `ci.yml` and in the gate's `needs`. Changesets workspaces also add a
`changeset` job running the [changeset action](.github/actions/changeset/action.yml)
to `ci.yml` and the gate's `needs`, and uninstall the Changesets bot. Keep no inline copies of the shared jobs.
The shared workflow is the only implementation.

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

Pass `built` only when a successful run can publish nothing — for example when
the dev job skips its build for want of a pending changeset, or publishing is
turned off. Pass it as an explicit `true` or `false`: the publish job outputs
`built` as true only when a dev version was resolved and publishing is on, and
a successful run with `built: false` does not count as a recovery, so it
cannot hide an outage. An empty `built` counts as unset. Workflows whose
every successful run builds omit `built` and need every publish job (a
`build` job and its `npm` job, for a two-job dev build). The action's header
comment lists its other inputs and defaults.

A workflow-level concurrency block that queues the whole workflow — the
`publish` group with `queue: max` in Outpost, Runnel, and Plansplease — must
move onto the `release` job, with the `dev` job getting its own job-level
group without `queue: max` and with `cancel-in-progress: false`. A job-level
group under a workflow-level queue does not coalesce dev runs, because the
workflow-level group applies to the whole run:

```yaml
jobs:
  dev:
    concurrency:
      group: dev-build
      cancel-in-progress: false
  release:
    concurrency:
      group: publish
      queue: max
      cancel-in-progress: false
```

A newer push then replaces the dev run waiting in the queue instead of
queueing one build per merge, and a build that has started is never cancelled
halfway; the replaced run raises no alert. The stable release job keeps its
queued group, now on the job itself.

## Continuous integration

[ci.yml](.github/workflows/ci.yml) is the shared CI for Astro projects: Bun
from the root `mise.toml`, a frozen install, then type check, lint, format
check, tests, build, and the Playwright browser suite as separate steps. There
are no inputs. Every step runs; a missing or failing script fails the job.

The Build step runs before the browser suite, and `test:e2e` consumes that
build: it runs Playwright, which owns its preview server through the config,
without building again. For a clean local run, callers can add a
`test:e2e:build` script that runs `bun run build && bun run test:e2e`; CI does
not call it. When the browser run fails, `test-results/` and
`playwright-report/` upload as the `browser-test-results` artifact.

Bun projects without a browser suite use
[bun-quality.yml](.github/workflows/bun-quality.yml), and npm projects use
[npm-quality.yml](.github/workflows/npm-quality.yml). Both run the root
`verify` script.

## Shared defaults

[templates/](templates/) mirrors where each file goes in a consumer:

| File | Default |
|---|---|
| `mise.toml` | the only tool version source, exact versions |
| `.github/dependabot.yml` | weekly grouped minor and patch updates for the package manager and for GitHub Actions |
| `release-please-config.json`, `.release-please-manifest.json` | single `node` package; before 1.0, features bump the patch and breaking changes the minor; default `v` tags |
| `commitlint.config.ts` | the same types, length, and full-stop rules as the PR title check |
| `biome.json` | formatter, recommended lint preset, Markdown and Astro overrides |

Copy a default, then change it only where the project needs to. Keep
project-specific Biome rule overrides beside the shared base.

## Releases and tags

Single-package repositories release with release-please and tag `vX.Y.Z`, the
release-please default. The shared [release-please.yml](.github/workflows/release-please.yml)
rejects configurations that turn the prefix off. Workspaces that publish
several packages with Changesets keep its `<package>@<version>` tags, and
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
