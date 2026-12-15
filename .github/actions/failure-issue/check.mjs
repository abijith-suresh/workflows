// Tracks a publish failure in a single caller issue.
//
// A failed needed job opens the tracking issue, or comments on the open one
// with the commit, the failed jobs and steps from the run's jobs API, and the
// run URL. When every needed job succeeds, the run comments with the run link
// and closes the issue. A successful run the caller marks `built: false` built
// nothing, so it is not a recovery, and neither is a run with a skipped or
// cancelled needed job and no failure. Failures are reported even when
// `built` is false: the flag only distinguishes a no-op success from a
// recovery, and a job can fail before anything was built. An empty `built`
// counts as unset; callers should pass an explicit true or false.
//
// The issue is identified by its label and exact title. The label is created
// with a fixed color only when it is missing. The assignee defaults to the
// repository owner (action.yml passes the "@owner" sentinel for that, and an
// unset env var means the same); an explicit empty assignee means no
// assignee. If gh rejects the assignee, creation is retried without one so
// the alert still opens. The assignee is never mentioned in issue text.
// Step names come from the paginated Actions jobs API and are best-effort:
// if that call fails, the issue still opens with the failed job ids.
//
// Uses the runner's gh CLI with the built-in GITHUB_TOKEN (passed as GH_TOKEN
// by action.yml). No checkout is needed because every gh call names the
// repository explicitly.

import { execFileSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const DEFAULT_TITLE = "Dev build is failing on main";
export const DEFAULT_LABEL = "dev-build-failed";

const LABEL_COLOR = "b60205";
const LABEL_DESCRIPTION = "Tracks a failing dev build";
const NEEDS_ERROR =
  "Pass the needs context as JSON (toJSON of needs) from a job that needs at least one job.";

/** Read the needs context the caller passes as toJSON(needs). */
export function parseNeeds(json) {
  let parsed;
  try {
    parsed = JSON.parse(json ?? "");
  } catch {
    throw new Error(NEEDS_ERROR);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
    throw new Error(NEEDS_ERROR);
  }
  return Object.entries(parsed).map(([id, value]) => {
    if (typeof value?.result !== "string") {
      throw new Error(
        `Needs entry ${JSON.stringify(id)} has no result: pass the needs context as JSON (toJSON of needs)`
      );
    }
    return { id, result: value.result };
  });
}

const isBuiltFalse = (built) =>
  built === false || (typeof built === "string" && built.trim().toLowerCase() === "false");

/**
 * Decide the outcome from already-gathered inputs. No I/O.
 *
 * entries: [{ id, result }] from parseNeeds. built: the caller's `built`
 * input, where only false marks a successful run that built nothing.
 * A failure wins over every other result, so a job that fails while a later
 * job is skipped (because it needs the failed one) still reports.
 */
export function decide({ entries, built }) {
  const failedJobs = entries.filter((entry) => entry.result === "failure").map((entry) => entry.id);
  if (failedJobs.length > 0) {
    return { action: "failure", failedJobs, message: `Needed job(s) failed: ${failedJobs.join(", ")}.` };
  }
  if (entries.every((entry) => entry.result === "success")) {
    if (isBuiltFalse(built)) {
      return {
        action: "none",
        failedJobs,
        message: "Every needed job succeeded, but built is false: the run built nothing, so it is not a recovery.",
      };
    }
    return { action: "recovery", failedJobs, message: "Every needed job succeeded." };
  }
  return {
    action: "none",
    failedJobs,
    message: "No needed job failed and not every needed job succeeded: a needed job was skipped or cancelled.",
  };
}

const singleLine = (value) => (typeof value === "string" ? value.replace(/\s*\n\s*/g, " ").trim() : "");

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);

/** The failed jobs and steps from the run's jobs API, in API order. */
export function failedJobsFromRun(runJobs) {
  if (!Array.isArray(runJobs)) return [];
  return runJobs
    .filter((job) => FAILED_CONCLUSIONS.has(job?.conclusion))
    .map((job) => ({
      name: singleLine(job.name),
      steps: (Array.isArray(job.steps) ? job.steps : [])
        .filter((step) => FAILED_CONCLUSIONS.has(step?.conclusion))
        .map((step) => singleLine(step.name))
        .filter(Boolean),
    }))
    .filter((job) => job.name !== "");
}

/** Body for a new issue and for a comment on a repeat failure. */
export function failureBody({ commitSha, runUrl, failedJobs, runJobs }) {
  const detailed = failedJobsFromRun(runJobs);
  const lines =
    detailed.length > 0
      ? detailed.map((job) => `  - ${job.name}${job.steps.length > 0 ? `: ${job.steps.join(", ")}` : ""}`)
      : failedJobs.map((id) => `  - ${singleLine(id)}`);
  return [
    "A watched job failed.",
    "",
    `- Commit: \`${commitSha}\``,
    `- Run: ${runUrl}`,
    "- Failed jobs:",
    ...lines,
  ].join("\n");
}

/** Comment left on the tracking issue when a built run succeeds again. */
export function recoveryBody({ commitSha, runUrl }) {
  return ["The watched jobs succeeded again.", "", `- Commit: \`${commitSha}\``, `- Run: ${runUrl}`].join("\n");
}

/** The open tracking issue: exact title, earliest number if there are several. */
export function findOpenIssue(issues, title) {
  if (!Array.isArray(issues)) return undefined;
  return issues
    .filter((issue) => issue?.title === title && Number.isInteger(issue?.number))
    .sort((a, b) => a.number - b.number)[0];
}

function defaultGh(args) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

export function run(env = process.env, gh = defaultGh) {
  const entries = parseNeeds(env.NEEDS_JSON);
  const outcome = decide({ entries, built: env.BUILT });
  if (outcome.action === "none") {
    return { action: "none", message: outcome.message };
  }

  const repo = env.GITHUB_REPOSITORY?.trim();
  if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
  const commitSha = env.GITHUB_SHA?.trim();
  if (!commitSha) throw new Error("GITHUB_SHA is not set");
  const runId = env.GITHUB_RUN_ID?.trim();
  if (!runId) throw new Error("GITHUB_RUN_ID is not set");
  const title = env.ISSUE_TITLE?.trim() || DEFAULT_TITLE;
  const label = env.ISSUE_LABEL?.trim() || DEFAULT_LABEL;
  // Unset or the action's "@owner" sentinel means the repository owner; an
  // explicit empty assignee means no assignee.
  const requestedAssignee = env.ISSUE_ASSIGNEE?.trim();
  const assignee =
    requestedAssignee === undefined || requestedAssignee === "@owner"
      ? env.GITHUB_REPOSITORY_OWNER?.trim() || ""
      : requestedAssignee;
  const warnings = [];
  const serverUrl = (env.GITHUB_SERVER_URL?.trim() || "https://github.com").replace(/\/+$/, "");
  const runUrl = `${serverUrl}/${repo}/actions/runs/${runId}`;

  const listed = gh([
    "issue",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--label",
    label,
    "--json",
    "number,title",
    "--limit",
    "100",
  ]);
  const open = findOpenIssue(JSON.parse(listed), title);

  if (outcome.action === "recovery") {
    if (!open) {
      return {
        action: "recovery",
        message: "Every needed job succeeded and no tracking issue is open: nothing to do.",
      };
    }
    gh(["issue", "comment", "--repo", repo, String(open.number), "--body", recoveryBody({ commitSha, runUrl })]);
    gh(["issue", "close", "--repo", repo, String(open.number), "--reason", "completed"]);
    return {
      action: "recovery",
      issueNumber: open.number,
      warnings,
      message: `Commented on and closed #${open.number}.`,
    };
  }

  let runJobs = [];
  try {
    const pages = JSON.parse(gh(["api", "--paginate", "--slurp", `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`]));
    runJobs = Array.isArray(pages) ? pages.flatMap((page) => page.jobs ?? []) : (pages?.jobs ?? []);
  } catch {
    // Step names are best-effort; the issue still opens with the job ids.
    runJobs = [];
  }
  const body = failureBody({ commitSha, runUrl, failedJobs: outcome.failedJobs, runJobs });

  if (open) {
    gh(["issue", "comment", "--repo", repo, String(open.number), "--body", body]);
    return {
      action: "failure",
      issueNumber: open.number,
      warnings,
      message: `Commented on #${open.number} with the failure.`,
    };
  }

  const labels = JSON.parse(
    gh(["label", "list", "--repo", repo, "--json", "name", "--limit", "200"])
  );
  const labelExists =
    Array.isArray(labels) && labels.some((entry) => entry?.name === label);
  if (!labelExists) {
    gh([
      "label",
      "create",
      "--repo",
      repo,
      "--color",
      LABEL_COLOR,
      "--description",
      LABEL_DESCRIPTION,
      "--",
      label,
    ]);
  }
  const createArgs = (withAssignee) => [
    "issue",
    "create",
    "--repo",
    repo,
    "--title",
    title,
    "--label",
    label,
    ...(withAssignee ? ["--assignee", assignee] : []),
    "--body",
    body,
  ];
  let created;
  try {
    created = gh(createArgs(assignee !== "")).trim();
  } catch (error) {
    if (!assignee) throw error;
    const reason = (error.stderr?.toString() || error.message).trim().split("\n")[0];
    warnings.push(`Creating the issue with assignee ${assignee} failed (${reason}); retrying without an assignee.`);
    created = gh(createArgs(false)).trim();
  }
  return {
    action: "failure",
    issueUrl: created || undefined,
    warnings,
    message: created ? `Opened the tracking issue: ${created}` : "Opened the tracking issue.",
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = run();
    for (const warning of result.warnings ?? []) {
      process.stdout.write(`::warning::${warning}\n`);
    }
    process.stdout.write(`${result.message}\n`);
  } catch (error) {
    process.stdout.write(`::error::Failure issue could not run: ${error.message}\n`);
    process.exitCode = 1;
  }
}
