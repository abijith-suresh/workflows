#!/usr/bin/env bash
# Runs alert.sh against a stub gh that records the calls that change something.
# Each case: name | needed results | open issue | built | expected calls
set -uo pipefail
cd "$(dirname "$0")" || exit 1
stub="$(mktemp -d)"
trap 'rm -rf "$stub"' EXIT
cat > "$stub/gh" << 'GH'
#!/usr/bin/env bash
case "$1 $2" in
  'issue list') echo "$OPEN_ISSUE" ;;
  'run view') [[ -z "${NO_STEPS:-}" ]] && echo '- Dev build: Publish' ;;
  *) echo "$1 $2" >> "$CALLS"; printf '%s\n' "$@" >> "$CALLS.args"; [[ "$1 $2" != 'label create' ]] ;;
esac
GH
chmod +x "$stub/gh"
export CALLS="$stub/calls" PATH="$stub:$PATH" GITHUB_REPOSITORY=owner/repo GITHUB_REPOSITORY_OWNER=owner
export GITHUB_SERVER_URL=https://github.com GITHUB_RUN_ID=7 GITHUB_SHA=abc123

failed=0
check() { # name, expected, actual
  if [[ "$2" == "$3" ]]; then echo "ok: $1"; else echo "::error::$1: got '$3', expected '$2'"; failed=1; fi
}
run() { # results, open issue, built
  : > "$CALLS"; : > "$CALLS.args"
  NEEDS_JSON="$(jq -nc --arg r "$1" '$r | split(" ") | to_entries | map({key: "job\(.key)", value: {result: .value}}) | from_entries')" \
    OPEN_ISSUE="$2" BUILT="$3" bash alert.sh > /dev/null 2>&1 || echo failed >> "$CALLS"
}

while IFS='|' read -r name results open built expected; do
  run "$results" "$open" "$built"
  check "$name" "$expected" "$(paste -sd, "$CALLS")"
done << 'CASES'
a failure opens an issue|failure||true|label create,issue create
a failure beside a skipped job opens an issue|failure skipped||true|label create,issue create
a repeat failure comments|failure|5|true|issue comment
a failure is reported when built is false|failure||false|label create,issue create
a success closes the issue|success success|5|true|issue close
a success counts when built is empty|success|5||issue close
a success with no issue does nothing|success||true|
a success that built nothing does nothing|success|5|false|
a skipped job does nothing|success skipped|5|true|
a cancelled job does nothing|success cancelled|5|true|
CASES

run failure '' true
check 'the issue names the commit, run, failed step and owner' 4 \
  "$(grep -cE '^owner$|abc123.*actions/runs/7$|^- Dev build: Publish$|^dev-build-failed$' <(sed '1,/^create$/d' "$CALLS.args" | sed '1,/^create$/d'))"
NO_STEPS=1 run failure '' true
check 'the issue opens without step names' 'label create,issue create' "$(paste -sd, "$CALLS")"
NEEDS_JSON='{}' OPEN_ISSUE='' BUILT=true bash alert.sh > /dev/null 2>&1
check 'a missing needs context fails' 1 "$?"
exit "$failed"
