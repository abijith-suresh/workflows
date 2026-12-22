#!/usr/bin/env bash
# Fail unless every job in NEEDS_JSON, the caller's toJSON(needs), succeeded.
set -euo pipefail

if ! jq -e 'type == "object" and length > 0' <<< "$NEEDS_JSON" > /dev/null 2>&1; then
  echo '::error::Pass the needs context as JSON (toJSON of needs) from a job that needs at least one job.'
  exit 1
fi
jq -r 'to_entries[] | "\(.key): \(.value.result)"' <<< "$NEEDS_JSON"
failed="$(jq -r '[to_entries[] | select(.value.result != "success") | .key] | join(", ")' <<< "$NEEDS_JSON")"
if [[ -n "$failed" ]]; then
  echo "::error::Required jobs did not succeed: $failed"
  exit 1
fi
