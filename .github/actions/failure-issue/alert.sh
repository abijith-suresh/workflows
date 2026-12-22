#!/usr/bin/env bash
# One open issue, found by its label, tracks one outage:
#   a needed job failed           -> open the issue, or comment on the open one
#   all succeeded, BUILT not false -> comment on the open issue and close it
#   anything else                 -> change nothing
set -euo pipefail

title='Dev build is failing on main'
label=dev-build-failed
export GH_REPO="$GITHUB_REPOSITORY"
run_url="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"

if ! jq -e 'type == "object" and length > 0 and all(.[]; .result | type == "string")' <<< "$NEEDS_JSON" > /dev/null 2>&1; then
  echo '::error::Pass the needs context as JSON (toJSON of needs) from a job that needs at least one job.'
  exit 1
fi
results="$(jq -r 'map(.result) | unique | join(" ")' <<< "$NEEDS_JSON")"
open_issue() { gh issue list --state open --label "$label" --json number --jq 'min_by(.number).number // empty'; }

if [[ " $results " == *' failure '* ]]; then
  # Step names are a convenience: name the failed jobs when they can't be read.
  failed="$(gh run view "$GITHUB_RUN_ID" --json jobs --jq '
    def failed: select(.conclusion == "failure" or .conclusion == "timed_out");
    .jobs[] | failed | "- \(.name): \([.steps[] | failed | .name] | join(", "))"')" || failed=''
  [[ -n "$failed" ]] ||
    failed="$(jq -r 'to_entries[] | select(.value.result == "failure") | "- \(.key)"' <<< "$NEEDS_JSON")"
  body="$(printf 'Commit %s failed: %s\n\n%s' "$GITHUB_SHA" "$run_url" "$failed")"
  open="$(open_issue)"
  if [[ -n "$open" ]]; then
    gh issue comment "$open" --body "$body"
  else
    gh label create "$label" --color b60205 --description 'Tracks a failing dev build' 2> /dev/null || true
    gh issue create --title "$title" --label "$label" --assignee "$GITHUB_REPOSITORY_OWNER" --body "$body"
  fi
elif [[ "$results" == success && "$BUILT" != false ]]; then
  open="$(open_issue)"
  if [[ -n "$open" ]]; then
    gh issue close "$open" --comment "Commit $GITHUB_SHA succeeded: $run_url"
  fi
else
  echo "Nothing to do (results: $results, built: ${BUILT:-unset})."
fi
