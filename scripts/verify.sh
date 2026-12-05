#!/usr/bin/env bash
# Everything CI runs. Exit 0 when the tree is releasable by these checks,
# and 1 as soon as any check fails.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

./tests/run

validator=""
if [[ -n ${OMARCHY_TEST_ROOT:-} && -x ${OMARCHY_TEST_ROOT}/bin/omarchy ]]; then
  validator="${OMARCHY_TEST_ROOT}/bin/omarchy"
elif command -v omarchy >/dev/null 2>&1; then
  validator="$(command -v omarchy)"
fi
if [[ -n $validator ]]; then
  validator="$(readlink -f "$validator" 2>/dev/null || printf '%s' "$validator")"
fi

if [[ -n $validator ]]; then
  # shellcheck source=scripts/isolate-env.sh
  source "$root/scripts/isolate-env.sh"
  omastoic_isolate_env "omastoic-verify"
  trap 'rm -rf "$OMASTOIC_ISOLATED_ROOT"' EXIT
  archive="$OMASTOIC_ISOLATED_ROOT/archive"
  mkdir -p "$archive"
  # Agent skills are export-ignore, so the archive check does not lint vendored skills.
  git archive HEAD | tar -xf - -C "$archive"
  "$validator" plugin validate "$archive"
fi

printf 'verify: all checks passed.\n'
