#!/usr/bin/env bash
# Pre-push gate: lefthook script, runs on every push (see lefthook.yml).
set -euo pipefail
# Git's hook environment points at the real repository; inherited by a fixture, it can write there.
git_local_env=$(git rev-parse --local-env-vars)
# shellcheck disable=SC2086 # variable names, no spaces
unset $git_local_env
exec bun run verify
