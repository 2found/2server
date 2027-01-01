#!/usr/bin/env bash
# What must pass before work lands on main (RELEASE.md, `delivery.check`): generated types, types, the release
# scripts and the docs. It is quick on purpose: a change runs the tests of what it touched, and CI runs all of
# them, Docker and Terraform too, on the pull request.
set -euo pipefail
cd "$(dirname "$0")/.."
version() { node -p 'JSON.parse(require("fs").readFileSync(0)).version'; }

# A new version on main is the release. Landing work is not a yes to one.
base="$(git merge-base HEAD origin/main 2>/dev/null || git merge-base HEAD main)"
if [ "$(git show "$base:package.json" | version)" != "$(version <package.json)" ]; then
  echo "The version in package.json changed: that is a release, which the owner says yes to. Take it out of this change." >&2
  exit 1
fi

bun install --frozen-lockfile
bun scripts/gen-extension-types.ts --check
bunx tsc --noEmit
bunx tsc --noEmit -p scripts/live/tsconfig.json
node --test scripts/*.test.mjs
node scripts/check-docs.mjs
