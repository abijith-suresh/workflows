#!/usr/bin/env bash
# Runs alert.sh against a stub gh that records every call that changes something.
set -uo pipefail
cd "$(dirname "$0")" || exit 1
stub="$(mktemp -d)"
trap 'rm -rf "$stub"' EXIT
cat > "$stub/gh" << 'GH'
#!/usr/bin/env bash
# FAIL names the one command that fails, such as "issue create".
[[ "$GH_REPO" == owner/repo ]] || exit 1
case "$1 $2" in
  'issue list' | 'run view') ;;
  *) echo "$1 $2" >> "$CALLS"; printf '%s\n' "$@" > "$CALLS.$2" ;;
esac
[[ "$1 $2" == "${FAIL:-}" ]] && exit 1
case "$1 $2" in
  'issue list') [[ "$*" == *'--state open --label dev-build-failed '* ]] && echo "$OPEN_ISSUE" ;;
  'run view') echo '- Dev build: Publish' ;;
esac
exit 0
GH
chmod +x "$stub/gh"
export CALLS="$stub/calls" PATH="$stub:$PATH" GITHUB_REPOSITORY=owner/repo GITHUB_REPOSITORY_OWNER=owner
export GITHUB_SERVER_URL=https://github.com GITHUB_RUN_ID=7 GITHUB_SHA=abc123

failed=0
check() { # name, expected, actual
  if [[ "$2" == "$3" ]]; then echo "ok: $1"; else echo "::error::$1: got '$3', expected '$2'"; failed=1; fi
}
run() { # results of job0, job1, ...; open issue; built; command that fails
  : > "$CALLS"
  NEEDS_JSON="$(jq -nc --arg r "$1" '$r | split(" ") | to_entries | map({key: "job\(.key)", value: {result: .value}}) | from_entries')" \
    OPEN_ISSUE="$2" BUILT="$3" FAIL="${4:-}" bash alert.sh > /dev/null 2>&1 || echo failed >> "$CALLS"
}

while IFS='|' read -r name results open built fail expected; do
  run "$results" "$open" "$built" "$fail"
  check "$name" "$expected" "$(paste -sd, "$CALLS")"
done << 'CASES'
a failure opens an issue|failure||true||label create,issue create
a failure beside a skipped job opens an issue|failure skipped||true||label create,issue create
a repeat failure comments|failure|5|true||issue comment
a failure is reported when built is false|failure||false||label create,issue create
a success closes the issue|success success|5|true||issue close
a success counts when built is empty|success|5|||issue close
a success with no issue does nothing|success||true||
a success that built nothing does nothing|success|5|false||
a skipped job does nothing|success skipped|5|true||
a cancelled job does nothing|success cancelled|5|true||
a no-op never calls GitHub|success skipped||true|issue list|
an existing label is fine|failure||true|label create|label create,issue create
missing step names still open an issue|failure||true|run view|label create,issue create
a failed lookup fails the job|failure||true|issue list|failed
a failed lookup on success fails the job|success|5|true|issue list|failed
a failed create fails the job|failure||true|issue create|label create,issue create,failed
a failed comment fails the job|failure|5|true|issue comment|issue comment,failed
a failed close fails the job|success|5|true|issue close|issue close,failed
CASES

url=https://github.com/owner/repo/actions/runs/7
run failure '' true
check 'the new issue is complete' \
  "issue create --title Dev build is failing on main --label dev-build-failed --assignee owner --body Commit abc123 failed: $url  - Dev build: Publish" \
  "$(paste -sd' ' "$CALLS.create" | sed 's/^label create.*//')"
run failure 5 true
check 'the comment goes to the open issue' "issue comment 5 --body Commit abc123 failed: $url  - Dev build: Publish" "$(paste -sd' ' "$CALLS.comment")"
run success 5 true
check 'the close links the good run' "issue close 5 --comment Commit abc123 succeeded: $url" "$(paste -sd' ' "$CALLS.close")"
run 'failure success' 5 true 'run view'
check 'only failed jobs are named without step names' '- job0' "$(tail -n 1 "$CALLS.comment")"
for needs in '' '{}' '[]' success '{"a":{"result":"success"},"b":{}}'; do
  NEEDS_JSON="$needs" OPEN_ISSUE=5 BUILT=true bash alert.sh > /dev/null 2>&1
  check "bad needs fail: '$needs'" 1 "$?"
done
exit "$failed"
