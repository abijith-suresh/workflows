import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { decide, failedJobsFromRun, findOpenIssue, parseNeeds, run } from "./check.mjs";

const asNeeds = (results) =>
  Object.fromEntries(Object.entries(results).map(([id, result]) => [id, { result, outputs: {} }]));

describe("parseNeeds", () => {
  test("reads the job ids and results from toJSON(needs)", () => {
    assert.deepEqual(parseNeeds(JSON.stringify(asNeeds({ dev: "failure", release: "success" }))), [
      { id: "dev", result: "failure" },
      { id: "release", result: "success" },
    ]);
  });

  test("rejects anything that is not a non-empty needs object", () => {
    for (const json of [undefined, "", "not json", "[]", "{}", '"dev"', "null"]) {
      assert.throws(() => parseNeeds(json), /toJSON of needs/, String(json));
    }
    assert.throws(() => parseNeeds(JSON.stringify({ dev: {} })), /no result/);
    assert.throws(() => parseNeeds(JSON.stringify({ dev: { result: 1 } })), /no result/);
  });
});

describe("decide", () => {
  const entries = (...results) => results.map((result, index) => ({ id: `job${index}`, result }));

  test("a failure anywhere is a failure, even beside a skipped job", () => {
    const outcome = decide({ entries: entries("failure", "skipped"), built: "true" });
    assert.equal(outcome.action, "failure");
    assert.deepEqual(outcome.failedJobs, ["job0"]);
  });

  test("every success is a recovery unless built is false", () => {
    assert.equal(decide({ entries: entries("success"), built: "true" }).action, "recovery");
    assert.equal(decide({ entries: entries("success"), built: undefined }).action, "recovery");
    assert.equal(decide({ entries: entries("success"), built: "" }).action, "recovery");
    for (const built of [false, "false", "False", " false "]) {
      assert.equal(decide({ entries: entries("success"), built }).action, "none", String(built));
    }
  });

  test("skipped and cancelled jobs with no failure change nothing", () => {
    assert.equal(decide({ entries: entries("skipped"), built: "true" }).action, "none");
    assert.equal(decide({ entries: entries("success", "cancelled"), built: "true" }).action, "none");
  });
});

test("findOpenIssue matches the exact title and takes the earliest issue", () => {
  const issues = [
    { number: 9, title: "Dev build is failing on main" },
    { number: 3, title: "Dev build is failing on main" },
    { number: 1, title: "Dev build is failing" },
  ];
  assert.equal(findOpenIssue(issues, "Dev build is failing on main").number, 3);
  assert.equal(findOpenIssue([], "Dev build is failing on main"), undefined);
});

describe("failedJobsFromRun", () => {
  test("timed_out and startup_failure count as failed, for jobs and steps", () => {
    const jobs = [
      { name: "Slow", conclusion: "timed_out", steps: [{ name: "Build", conclusion: "timed_out" }] },
      {
        name: "Broken runner",
        conclusion: "startup_failure",
        steps: [{ name: "Set up job", conclusion: "startup_failure" }],
      },
      { name: "Fine", conclusion: "success", steps: [{ name: "Build", conclusion: "success" }] },
      { name: "Skipped", conclusion: "skipped", steps: [] },
    ];
    assert.deepEqual(failedJobsFromRun(jobs), [
      { name: "Slow", steps: ["Build"] },
      { name: "Broken runner", steps: ["Set up job"] },
    ]);
    assert.deepEqual(failedJobsFromRun(undefined), []);
  });
});

// A gh stand-in: records every call and answers the commands check.mjs runs.
// jobPages is the --slurp array of jobs API pages; labels are the label names
// that already exist; failCreateTimes makes the first issue creates throw.
function stubGh({ issues = [], jobs = [], jobPages, labels = [], failJobsApi = false, failCreateTimes = 0 } = {}) {
  const calls = [];
  let createAttempts = 0;
  const gh = (args) => {
    calls.push([...args]);
    if (args[0] === "issue" && args[1] === "list") return JSON.stringify(issues);
    if (args[0] === "api") {
      if (failJobsApi) throw new Error("jobs API unavailable");
      return JSON.stringify(jobPages ?? [{ jobs }]);
    }
    if (args[0] === "label" && args[1] === "list") return JSON.stringify(labels.map((name) => ({ name })));
    if (args[0] === "label" && args[1] === "create") return "";
    if (args[0] === "issue" && args[1] === "create") {
      createAttempts += 1;
      if (createAttempts <= failCreateTimes) throw new Error("assignee is not assignable");
      return "https://github.com/o/r/issues/42\n";
    }
    if (args[0] === "issue" && args[1] === "comment") return "";
    if (args[0] === "issue" && args[1] === "close") return "";
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  return { calls, gh };
}

const envFor = (results, extra = {}) => ({
  NEEDS_JSON: JSON.stringify(asNeeds(results)),
  GITHUB_REPOSITORY: "o/r",
  GITHUB_REPOSITORY_OWNER: "o",
  GITHUB_SHA: "abc123def",
  GITHUB_RUN_ID: "999",
  GITHUB_SERVER_URL: "https://github.com",
  ...extra,
});

const callTo = (calls, prefix) => calls.find((args) => args.join(" ").startsWith(prefix));
const bodyOf = (call) => call[call.indexOf("--body") + 1];
const failedStepJobs = [
  {
    name: "Dev build",
    conclusion: "failure",
    steps: [
      { name: "Checkout", conclusion: "success" },
      { name: "Build and test", conclusion: "failure" },
      { name: "Publish to npm", conclusion: "skipped" },
    ],
  },
  { name: "Stable release", conclusion: "success", steps: [{ name: "Publish", conclusion: "success" }] },
];

describe("run against a stubbed gh", () => {
  test("failure with no open issue creates the label and opens an assigned issue", () => {
    const { calls, gh } = stubGh({ jobs: failedStepJobs });
    const result = run(envFor({ dev: "failure" }), gh);

    assert.equal(result.action, "failure");
    assert.equal(result.issueUrl, "https://github.com/o/r/issues/42");
    assert.ok(callTo(calls, "issue list"), calls.map((a) => a.join(" ")).join("\n"));

    const label = callTo(calls, "label create");
    assert.ok(label);
    assert.ok(!label.includes("--force"));
    assert.equal(label[label.indexOf("--") + 1], "dev-build-failed");

    const api = callTo(calls, "api");
    assert.ok(api.includes("--paginate") && api.includes("--slurp"));

    const create = callTo(calls, "issue create");
    assert.ok(create);
    assert.equal(create[create.indexOf("--title") + 1], "Dev build is failing on main");
    assert.equal(create[create.indexOf("--label") + 1], "dev-build-failed");
    // The repository owner is the default assignee, and is never mentioned.
    assert.equal(create[create.indexOf("--assignee") + 1], "o");

    const body = bodyOf(create);
    assert.match(body, /`abc123def`/);
    assert.match(body, /https:\/\/github\.com\/o\/r\/actions\/runs\/999/);
    assert.match(body, /Dev build: Build and test/);
    assert.doesNotMatch(body, /@o\b/);
    assert.equal(callTo(calls, "issue comment"), undefined);
    assert.equal(callTo(calls, "issue close"), undefined);
  });

  test("failure with an open issue comments on it instead of opening another", () => {
    const { calls, gh } = stubGh({
      issues: [{ number: 7, title: "Dev build is failing on main" }],
      jobs: failedStepJobs,
    });
    const result = run(envFor({ dev: "failure" }), gh);

    assert.equal(result.action, "failure");
    assert.equal(result.issueNumber, 7);
    const comment = callTo(calls, "issue comment");
    assert.ok(comment);
    assert.ok(comment.includes("7"));
    assert.match(bodyOf(comment), /Dev build: Build and test/);
    assert.match(bodyOf(comment), /`abc123def`/);
    assert.match(bodyOf(comment), /actions\/runs\/999/);
    assert.equal(callTo(calls, "issue create"), undefined);
    assert.equal(callTo(calls, "label create"), undefined);
    assert.equal(callTo(calls, "issue close"), undefined);
  });

  test("success with an open issue comments with the run link and closes it", () => {
    const { calls, gh } = stubGh({ issues: [{ number: 7, title: "Dev build is failing on main" }] });
    const result = run(envFor({ dev: "success" }, { BUILT: "true" }), gh);

    assert.equal(result.action, "recovery");
    assert.equal(result.issueNumber, 7);
    const comment = callTo(calls, "issue comment");
    assert.ok(comment);
    assert.match(bodyOf(comment), /`abc123def`/);
    assert.match(bodyOf(comment), /https:\/\/github\.com\/o\/r\/actions\/runs\/999/);
    assert.doesNotMatch(bodyOf(comment), /@o\b/);

    const close = callTo(calls, "issue close");
    assert.ok(close);
    assert.ok(close.includes("7"));
    assert.ok(
      calls.indexOf(comment) < calls.indexOf(close),
      "the recovery comment lands before the close"
    );
    assert.equal(callTo(calls, "issue create"), undefined);
    assert.equal(callTo(calls, "api"), undefined);
  });

  test("success with no open issue does nothing beyond looking", () => {
    const { calls, gh } = stubGh();
    const result = run(envFor({ dev: "success" }), gh);

    assert.equal(result.action, "recovery");
    assert.deepEqual(
      calls.map((args) => args.slice(0, 2).join(" ")),
      ["issue list"]
    );
  });

  test("success with built: false builds nothing and changes nothing", () => {
    const { calls, gh } = stubGh({ issues: [{ number: 7, title: "Dev build is failing on main" }] });
    const result = run(envFor({ dev: "success" }, { BUILT: "false" }), gh);

    assert.equal(result.action, "none");
    assert.match(result.message, /built is false/);
    assert.deepEqual(calls, []);
  });

  test("a skipped needed job changes nothing", () => {
    const { calls, gh } = stubGh({ issues: [{ number: 7, title: "Dev build is failing on main" }] });
    const result = run(envFor({ dev: "success", release: "skipped" }), gh);

    assert.equal(result.action, "none");
    assert.deepEqual(calls, []);
  });

  test("a cancelled needed job changes nothing", () => {
    const { calls, gh } = stubGh({ issues: [{ number: 7, title: "Dev build is failing on main" }] });
    const result = run(envFor({ dev: "cancelled" }), gh);

    assert.equal(result.action, "none");
    assert.deepEqual(calls, []);
  });

  test("a failed build job still reports when the job after it is skipped", () => {
    const { calls, gh } = stubGh({ jobs: [failedStepJobs[0]] });
    const result = run(envFor({ build: "failure", npm: "skipped" }), gh);

    assert.equal(result.action, "failure");
    assert.ok(callTo(calls, "issue create"));
    assert.match(bodyOf(callTo(calls, "issue create")), /Dev build: Build and test/);
  });

  test("a failure is reported even when built is false", () => {
    // built only separates a no-op success from a recovery; a job that fails
    // before building anything is still an outage worth an issue.
    const { calls, gh } = stubGh({ jobs: failedStepJobs });
    const result = run(envFor({ dev: "failure" }, { BUILT: "false" }), gh);

    assert.equal(result.action, "failure");
    assert.ok(callTo(calls, "issue create"));
  });

  test("the issue still opens with job ids when the jobs API is unavailable", () => {
    const { calls, gh } = stubGh({ failJobsApi: true });
    const result = run(envFor({ dev: "failure" }), gh);

    assert.equal(result.action, "failure");
    const body = bodyOf(callTo(calls, "issue create"));
    assert.match(body, /- dev$/m);
    assert.match(body, /actions\/runs\/999/);
  });

  test("custom title, label, and assignee replace the defaults", () => {
    const { calls, gh } = stubGh({ jobs: failedStepJobs });
    const result = run(
      envFor(
        { dev: "failure" },
        { ISSUE_TITLE: "Publish is failing", ISSUE_LABEL: "publish-failed", ISSUE_ASSIGNEE: "someone" }
      ),
      gh
    );

    assert.equal(result.action, "failure");
    const create = callTo(calls, "issue create");
    assert.equal(create[create.indexOf("--title") + 1], "Publish is failing");
    assert.equal(create[create.indexOf("--label") + 1], "publish-failed");
    assert.equal(create[create.indexOf("--assignee") + 1], "someone");
    assert.ok(callTo(calls, "label create").includes("publish-failed"));
    assert.ok(callTo(calls, "issue list").includes("publish-failed"));
    assert.doesNotMatch(bodyOf(create), /@someone\b/);
  });

  test("an existing label is not recreated", () => {
    const { calls, gh } = stubGh({ jobs: failedStepJobs, labels: ["dev-build-failed"] });
    const result = run(envFor({ dev: "failure" }), gh);

    assert.equal(result.action, "failure");
    assert.ok(callTo(calls, "label list"));
    assert.equal(callTo(calls, "label create"), undefined);
    assert.ok(callTo(calls, "issue create"));
  });

  test("an explicit empty assignee means no assignee, and @owner means the owner", () => {
    const none = stubGh({ jobs: failedStepJobs });
    run(envFor({ dev: "failure" }, { ISSUE_ASSIGNEE: "" }), none.gh);
    assert.ok(!callTo(none.calls, "issue create").includes("--assignee"));

    const owner = stubGh({ jobs: failedStepJobs });
    run(envFor({ dev: "failure" }, { ISSUE_ASSIGNEE: "@owner" }), owner.gh);
    const create = callTo(owner.calls, "issue create");
    assert.equal(create[create.indexOf("--assignee") + 1], "o");
  });

  test("an unassignable assignee retries the create without one, with a warning", () => {
    const { calls, gh } = stubGh({ jobs: failedStepJobs, failCreateTimes: 1 });
    const result = run(envFor({ dev: "failure" }), gh);

    assert.equal(result.action, "failure");
    assert.equal(result.issueUrl, "https://github.com/o/r/issues/42");
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /retrying without an assignee/);

    const creates = calls.filter((args) => args.slice(0, 2).join(" ") === "issue create");
    assert.equal(creates.length, 2);
    assert.equal(creates[0][creates[0].indexOf("--assignee") + 1], "o");
    assert.ok(!creates[1].includes("--assignee"));
  });

  test("a failing create with no assignee is not retried", () => {
    const { calls, gh } = stubGh({ jobs: failedStepJobs, failCreateTimes: 10 });
    assert.throws(() => run(envFor({ dev: "failure" }, { ISSUE_ASSIGNEE: "" }), gh), /not assignable/);
    assert.equal(calls.filter((args) => args.slice(0, 2).join(" ") === "issue create").length, 1);
  });

  test("failed jobs on the second jobs API page are still listed", () => {
    const { calls, gh } = stubGh({
      jobPages: [
        { jobs: [{ name: "Stable release", conclusion: "success", steps: [] }] },
        {
          jobs: [
            {
              name: "Dev build",
              conclusion: "failure",
              steps: [{ name: "Publish to npm", conclusion: "failure" }],
            },
          ],
        },
      ],
    });
    const result = run(envFor({ dev: "failure" }), gh);

    assert.equal(result.action, "failure");
    assert.match(bodyOf(callTo(calls, "issue create")), /Dev build: Publish to npm/);
  });

  test("success with an empty built counts as unset and recovers", () => {
    const { calls, gh } = stubGh({ issues: [{ number: 7, title: "Dev build is failing on main" }] });
    const result = run(envFor({ dev: "success" }, { BUILT: "" }), gh);

    assert.equal(result.action, "recovery");
    assert.ok(callTo(calls, "issue close"));
  });

  test("an open issue with a different title is not the tracking issue", () => {
    const { calls, gh } = stubGh({
      issues: [{ number: 5, title: "Something else broke" }],
      jobs: failedStepJobs,
    });
    const result = run(envFor({ dev: "failure" }), gh);

    assert.equal(result.action, "failure");
    assert.ok(callTo(calls, "issue create"));
    assert.equal(callTo(calls, "issue comment"), undefined);
  });

  test("a missing run id fails the run instead of opening a bare issue", () => {
    const { calls, gh } = stubGh({ jobs: failedStepJobs });
    assert.throws(() => run(envFor({ dev: "failure" }, { GITHUB_RUN_ID: "" }), gh), /GITHUB_RUN_ID/);
    assert.deepEqual(calls, []);
  });

  test("a missing needs context fails before any gh call", () => {
    const { calls, gh } = stubGh();
    assert.throws(() => run(envFor({ dev: "success" }, { NEEDS_JSON: "" }), gh), /toJSON of needs/);
    assert.deepEqual(calls, []);
  });
});
