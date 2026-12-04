#!/usr/bin/env bash
# Copies the agent skills into .agents/skills and .claude/skills of this
# checkout. They live on the `agent-skills` branch, not on main, so that
# `omarchy plugin add` (which clones every tracked file) does not install
# them. Both directories are git-ignored real copies: omarchy plugin validate
# rejects symlinks.
set -euo pipefail
cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.."
remote="${OMASTOIC_SKILLS_REMOTE:-origin}"
git fetch --quiet --depth=1 "$remote" agent-skills
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git archive FETCH_HEAD skills | tar -x -C "$tmp"
for dir in .agents/skills .claude/skills; do
  rm -rf "$dir"
  mkdir -p "$(dirname "$dir")"
  cp -a "$tmp/skills" "$dir"
done
echo "→ skills copied to .agents/skills and .claude/skills"
