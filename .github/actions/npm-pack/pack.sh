#!/usr/bin/env bash
# Checks the project as PACKAGE@VERSION and leaves the checked tarball in DIRECTORY.
set -euo pipefail

# npm runs an empty script without an error.
if ! jq -e '.scripts | [.verify, .build, ."pack:check"] | all(type == "string" and test("\\S"))' package.json > /dev/null; then
  echo '::error::package.json needs verify, build and pack:check scripts that are not empty.'
  exit 1
fi

# The version comes first, so that the file that was checked is the one published.
npm pkg set version="$VERSION" --workspace "$PACKAGE"
npm run verify
npm run build
mkdir -p "$DIRECTORY"
file="$(npm pack --silent --ignore-scripts --workspace "$PACKAGE" --pack-destination "$DIRECTORY")"
npm run pack:check -- --tarball "$DIRECTORY/$file"
