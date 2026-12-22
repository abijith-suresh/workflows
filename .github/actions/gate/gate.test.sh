#!/usr/bin/env bash
# Each case: name | expected exit code | NEEDS_JSON
set -uo pipefail
cd "$(dirname "$0")" || exit 1
failed=0
while IFS='|' read -r name want json; do
  NEEDS_JSON="$json" bash gate.sh > /dev/null 2>&1
  got=$?
  if [[ "$got" == "$want" ]]; then
    echo "ok: $name"
  else
    echo "::error::$name: exit $got, expected $want"
    failed=1
  fi
done << 'CASES'
every job succeeded|0|{"a":{"result":"success"},"b":{"result":"success"}}
a job failed|1|{"a":{"result":"success"},"b":{"result":"failure"}}
a job was cancelled|1|{"a":{"result":"success"},"b":{"result":"cancelled"}}
a job was skipped|1|{"a":{"result":"success"},"b":{"result":"skipped"}}
a job was skipped after a failure|1|{"a":{"result":"failure"},"b":{"result":"skipped"}}
a result is missing|1|{"a":{"result":"success"},"b":{}}
a job is not an object|5|{"a":{"result":"success"},"b":3}
a result is unknown|1|{"a":{"result":"neutral"}}
no needs|1|{}
an array|1|["success"]
not JSON|1|success
empty input|1|
CASES
exit "$failed"
