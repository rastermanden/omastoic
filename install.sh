#!/usr/bin/env bash
# Manual install from a checkout, for people who did not use
# `omarchy plugin add`. Copies a clean tree into a hidden staging directory
# next to the target, validates that copy, then renames it into the Omarchy
# plugins directory. The installed plugin is not touched until the copy is
# complete and valid. Enables the service, and runs the same `omastoic setup`
# the shell service runs on first load.
set -euo pipefail

root="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
plugin_id="io.github.rastermanden.omastoic"
plugin_home="${XDG_CONFIG_HOME:-$HOME/.config}/omarchy/plugins"
target="$plugin_home/$plugin_id"

launcher=$(command -v omarchy-launch-screensaver || true)
if [[ -z $launcher ]]; then
  echo "omarchy-launch-screensaver is required; nothing was copied." >&2
  exit 1
fi
# Dev-channel Omarchy execs the native binary and does not need ttfx.
# Stable still launches ttfx from a terminal, and that backend does.
native=0
if [[ -f $launcher ]] && grep -q '/usr/lib/omarchy-screensaver/' "$launcher"; then
  native=1
fi
dependencies=(bun omarchy systemctl jq python3 rsync)
if [[ $native -eq 0 ]]; then
  dependencies+=(ttfx)
fi
for dependency in "${dependencies[@]}"; do
  command -v "$dependency" >/dev/null 2>&1 || { echo "$dependency is required; nothing was copied." >&2; exit 1; }
done
if [[ -L $target || -e $target/.git || $root == "$target" ]]; then
  echo "Refusing to overwrite a linked/Git-managed plugin or copy onto itself: $target" >&2
  exit 1
fi
if [[ -e $target ]] && ! jq -e --arg id "$plugin_id" '.id == $id' "$target/manifest.json" >/dev/null 2>&1; then
  echo "Refusing to overwrite an unrelated directory: $target" >&2
  exit 1
fi

mkdir -p "$plugin_home"

staging=""
staging_owner=""
backup=""
backup_owner=""
swapped=0

new_token() {
  printf '%s-%s-%s' "$$" "$RANDOM" "$RANDOM"
}

# Directories left by an earlier run that was killed before its trap could
# run. A directory is ours only when its sidecar names this exact target.
cleanup_stale() {
  local dir owner token
  shopt -s nullglob
  for dir in "$plugin_home"/.omastoic-staging.*; do
    [[ -d $dir ]] || continue
    token="${dir##*.}"
    owner="$plugin_home/.omastoic-staging-owner.$token"
    [[ -f $owner ]] && [[ "$(cat "$owner")" == "$target" ]] || continue
    rm -rf -- "$dir"
    rm -f -- "$owner"
  done
  for dir in "$plugin_home"/.omastoic-backup.*; do
    [[ -d $dir ]] || continue
    token="${dir##*.}"
    owner="$plugin_home/.omastoic-backup-owner.$token"
    [[ -f $owner ]] && [[ "$(cat "$owner")" == "$target" ]] || continue
    if [[ ! -e $target ]]; then
      mv -T -- "$dir" "$target" || rm -rf -- "$dir"
    else
      rm -rf -- "$dir"
    fi
    rm -f -- "$owner"
  done
  for owner in "$plugin_home"/.omastoic-staging-owner.* "$plugin_home"/.omastoic-backup-owner.*; do
    [[ -f $owner ]] || continue
    [[ "$(cat "$owner")" == "$target" ]] || continue
    token="${owner##*.}"
    if [[ ! -e "$plugin_home/.omastoic-staging.$token" && ! -e "$plugin_home/.omastoic-backup.$token" ]]; then
      rm -f -- "$owner"
    fi
  done
  shopt -u nullglob
}

# Runs on success and on every failure, including SIGINT and SIGTERM. Until the
# swap completes, a backup means the previous install goes back unchanged.
cleanup() {
  local status=$?
  set +e
  trap - EXIT INT TERM
  if [[ -n $staging && -e $staging ]]; then
    rm -rf -- "$staging"
  fi
  if [[ -n $staging_owner ]]; then
    rm -f -- "$staging_owner"
  fi
  if [[ -n $backup && -e $backup ]]; then
    if [[ $swapped -eq 0 ]]; then
      rm -rf -- "$target"
      mv -T -- "$backup" "$target"
    else
      rm -rf -- "$backup"
    fi
  fi
  if [[ -n $backup_owner ]]; then
    rm -f -- "$backup_owner"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cleanup_stale

staging="$plugin_home/.omastoic-staging.$(new_token)"
while [[ -e $staging || -e "$plugin_home/.omastoic-staging-owner.${staging##*.}" ]]; do
  staging="$plugin_home/.omastoic-staging.$(new_token)"
done
staging_owner="$plugin_home/.omastoic-staging-owner.${staging##*.}"
mkdir "$staging"
printf '%s\n' "$target" > "$staging_owner"

if ! rsync -a \
  --exclude node_modules --exclude .git --exclude .agents --exclude .claude --exclude .cursor \
  --exclude .gemini --exclude AGENTS.md --exclude CLAUDE.md --exclude GEMINI.md \
  --exclude .github/copilot-instructions.md --exclude bun.lock --exclude '*.bak.*' \
  --exclude assets/sources --exclude assets/local --exclude assets/originals \
  --exclude assets/portraits \
  --exclude demo.mp4 --exclude preview.gif \
  "$root/" "$staging/"; then
  echo "Copy failed; the installed plugin was not changed: $target" >&2
  exit 1
fi

if ! omarchy plugin validate "$staging"; then
  echo "Validation failed; the installed plugin was not changed: $target" >&2
  exit 1
fi

if [[ -e $target ]]; then
  backup="$plugin_home/.omastoic-backup.$(new_token)"
  while [[ -e $backup || -e "$plugin_home/.omastoic-backup-owner.${backup##*.}" ]]; do
    backup="$plugin_home/.omastoic-backup.$(new_token)"
  done
  backup_owner="$plugin_home/.omastoic-backup-owner.${backup##*.}"
  printf '%s\n' "$target" > "$backup_owner"
  if ! mv -T -- "$target" "$backup"; then
    echo "Could not move the current install aside; nothing was changed: $target" >&2
    exit 1
  fi
fi

if ! mv -T -- "$staging" "$target"; then
  echo "Could not swap the new install into place; restoring the previous install." >&2
  exit 1
fi
swapped=1
staging=""

if [[ -n $backup ]]; then
  rm -rf -- "$backup"
  rm -f -- "$backup_owner"
  backup=""
  backup_owner=""
fi
rm -f -- "$staging_owner"
staging_owner=""

echo "→ $target"

if omarchy-shell shell ping >/dev/null 2>&1; then
  omarchy-shell shell rescanPlugins
  if omarchy plugin list --json 2>/dev/null | jq -e --arg id "$plugin_id" 'any(.[]; .id == $id and .enabled == true)' >/dev/null; then
    echo "→ $plugin_id already enabled"
  else
    omarchy plugin enable "$plugin_id"
  fi
else
  echo "→ shell not running; later: omarchy plugin enable $plugin_id"
fi

"$target/bin/omastoic" setup --on-first
