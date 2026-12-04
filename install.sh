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
config_home="${XDG_CONFIG_HOME:-$HOME/.config}"
while [[ $config_home == */ && $config_home != / ]]; do
  config_home="${config_home%/}"
done
plugin_home="$config_home/omarchy/plugins"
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
dependencies=(bun omarchy systemctl jq python3 rsync flock)
if [[ $native -eq 0 ]]; then
  dependencies+=(ttfx)
fi
for dependency in "${dependencies[@]}"; do
  command -v "$dependency" >/dev/null 2>&1 || { echo "$dependency is required; nothing was copied." >&2; exit 1; }
done

# Resolve the real plugin directory once, so a trailing slash or a symlinked
# config directory cannot give the same target two different names.
mkdir -p "$plugin_home"
plugin_home="$(cd "$plugin_home" && pwd -P)"
target="$plugin_home/$plugin_id"

refuse_protected_target() {
  if [[ -L $target || -e $target/.git || $root == "$target" ]]; then
    echo "Refusing to overwrite a linked/Git-managed plugin or copy onto itself: $target" >&2
    exit 1
  fi
}

refuse_unrelated_target() {
  if [[ -e $target ]] && ! jq -e --arg id "$plugin_id" '.id == $id' "$target/manifest.json" >/dev/null 2>&1 9>&-; then
    echo "Refusing to overwrite an unrelated directory: $target" >&2
    exit 1
  fi
}

refuse_protected_target

lock_file="$plugin_home/.omastoic-install.lock"
lock_held=0
staging=""
staging_owner=""
backup=""
backup_owner=""
swapped=0
swap_attempted=0
target_before=0

new_token() {
  printf '%s-%s-%s' "$$" "$RANDOM" "$RANDOM"
}

remove_dir() {
  local path=$1
  [[ -e $path || -L $path ]] || return 0
  rm -rf -- "$path" 2>/dev/null && return 0
  # A read-only directory inside an old install can block rm. It is ours, so
  # make it writable and try once more.
  chmod -R u+w -- "$path" 2>/dev/null || true
  rm -rf -- "$path"
}

# Hold a kernel flock on a persistent hidden file in plugin_home (never
# unlinked, so overlapping runs cannot race on inode replacement).
acquire_lock() {
  if [[ ! -w $plugin_home ]]; then
    echo "Plugin directory is not writable: $plugin_home" >&2
    return 1
  fi
  if [[ -L $lock_file || ( -e $lock_file && ! -f $lock_file ) ]]; then
    echo "Refusing to use invalid install lock: $lock_file" >&2
    return 1
  fi
  if ! { exec 9>>"$lock_file"; } 2>/dev/null; then
    if [[ ! -f $lock_file ]] || ! { exec 9<"$lock_file"; } 2>/dev/null; then
      echo "Could not open install lock: $lock_file" >&2
      return 1
    fi
  fi
  if ! flock -n 9; then
    exec 9>&-
    echo "Another Omastoic install is already running for $target." >&2
    return 1
  fi
  lock_held=1
}

release_lock() {
  if [[ $lock_held -eq 0 ]]; then
    return 0
  fi
  flock -u 9 2>/dev/null || true
  exec 9>&-
  lock_held=0
}

# Older runs may have written the target with a trailing or doubled slash.
# Canonicalize the sidecar value before trusting it.
owner_matches() {
  local owner=$1 value
  [[ -f $owner ]] || return 1
  value="$(cat "$owner")"
  [[ $value == "$target" ]] && return 0
  value="$(readlink -f -- "$value" 2>/dev/null || true)"
  [[ -n $value && $value == "$target" ]]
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
    owner_matches "$owner" || continue
    if remove_dir "$dir"; then
      rm -f -- "$owner"
    else
      echo "Could not remove stale staging directory: $dir" >&2
    fi
  done
  for dir in "$plugin_home"/.omastoic-backup.*; do
    [[ -d $dir ]] || continue
    token="${dir##*.}"
    owner="$plugin_home/.omastoic-backup-owner.$token"
    owner_matches "$owner" || continue
    if [[ ! -e $target ]]; then
      # Set this before the rename, so a signal between the rename and the
      # next line cannot make cleanup delete the install just restored.
      target_before=1
      if ! mv -T -- "$dir" "$target"; then
        echo "Could not restore the previous install from $dir; leaving it in place." >&2
        shopt -u nullglob
        exit 1
      fi
      rm -f -- "$owner"
    elif remove_dir "$dir"; then
      rm -f -- "$owner"
    else
      echo "Could not remove stale backup: $dir" >&2
    fi
  done
  for owner in "$plugin_home"/.omastoic-staging-owner.* "$plugin_home"/.omastoic-backup-owner.*; do
    [[ -f $owner ]] || continue
    owner_matches "$owner" || continue
    token="${owner##*.}"
    if [[ ! -e "$plugin_home/.omastoic-staging.$token" && ! -e "$plugin_home/.omastoic-backup.$token" ]]; then
      rm -f -- "$owner"
    fi
  done
  shopt -u nullglob
}

# Runs on success and on every failure, including SIGINT, SIGTERM and SIGHUP.
# Until the swap completes, a backup means the previous install goes back
# unchanged. Signals are ignored while cleanup runs, so a second Ctrl-C cannot
# stop the restore half way.
cleanup() {
  local status=$?
  set +e
  trap - EXIT
  trap '' INT TERM HUP
  if [[ $lock_held -eq 1 ]]; then
    if [[ $swapped -eq 0 ]]; then
      if [[ -n $backup && -e $backup ]]; then
        remove_dir "$target"
        if ! mv -T -- "$backup" "$target"; then
          echo "Could not restore the previous install from $backup; leaving it in place." >&2
        fi
      elif [[ $target_before -eq 0 && $swap_attempted -eq 1 && -n $staging && ! -e $staging ]]; then
        # This run renamed its staging copy into place on a first install, then
        # exited before swapped=1. A failed first install must leave no target.
        remove_dir "$target"
      fi
    fi
    if [[ -n $staging ]]; then
      remove_dir "$staging"
    fi
    if [[ -n $staging_owner && ! -e $staging && ! -L $staging ]]; then
      rm -f -- "$staging_owner"
    fi
    if [[ -n $backup && -e $backup && $swapped -eq 1 ]]; then
      if ! remove_dir "$backup"; then
        echo "Could not remove the previous install backup: $backup" >&2
      fi
    fi
    if [[ -n $backup_owner && ! -e $backup && ! -L $backup ]]; then
      rm -f -- "$backup_owner"
    fi
  fi
  release_lock
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
acquire_lock || exit 1

refuse_protected_target
refuse_unrelated_target

if [[ -e $target ]]; then
  target_before=1
fi

cleanup_stale

staging="$plugin_home/.omastoic-staging.$(new_token)"
while [[ -e $staging || -e "$plugin_home/.omastoic-staging-owner.${staging##*.}" ]]; do
  staging="$plugin_home/.omastoic-staging.$(new_token)"
done
staging_owner="$plugin_home/.omastoic-staging-owner.${staging##*.}"
printf '%s\n' "$target" > "$staging_owner"
mkdir "$staging"

if ! rsync -a \
  --exclude node_modules --exclude .git --exclude .agents --exclude .claude --exclude .cursor \
  --exclude .gemini --exclude AGENTS.md --exclude CLAUDE.md --exclude GEMINI.md \
  --exclude .github/copilot-instructions.md --exclude bun.lock --exclude '*.bak.*' \
  --exclude assets/sources --exclude assets/local --exclude assets/originals \
  --exclude assets/portraits \
  --exclude demo.mp4 --exclude preview.gif \
  "$root/" "$staging/" 9>&-; then
  echo "Copy failed; the installed plugin was not changed: $target" >&2
  exit 1
fi

if ! omarchy plugin validate "$staging" 9>&-; then
  echo "Validation failed; the installed plugin was not changed: $target" >&2
  exit 1
fi

if [[ $target_before -eq 0 && ( -e $target || -L $target ) ]]; then
  echo "Refusing to overwrite a target that appeared during install: $target" >&2
  exit 1
fi
refuse_protected_target
refuse_unrelated_target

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

if [[ -z $backup && $target_before -eq 0 ]]; then
  swap_attempted=1
fi
if ! mv -T -- "$staging" "$target"; then
  if [[ -n $backup ]]; then
    echo "Could not swap the new install into place; restoring the previous install." >&2
  else
    echo "Could not swap the new install into place; nothing was installed." >&2
  fi
  exit 1
fi
swapped=1
staging=""

if [[ -n $backup ]]; then
  if remove_dir "$backup"; then
    rm -f -- "$backup_owner"
    backup=""
    backup_owner=""
  else
    echo "Could not remove the previous install backup; it stays for the next run: $backup" >&2
  fi
fi
rm -f -- "$staging_owner"
staging_owner=""

echo "→ $target"

if omarchy-shell shell ping >/dev/null 2>&1 9>&-; then
  omarchy-shell shell rescanPlugins 9>&-
  if omarchy plugin list --json 2>/dev/null 9>&- | jq -e --arg id "$plugin_id" 'any(.[]; .id == $id and .enabled == true)' >/dev/null 9>&-; then
    echo "→ $plugin_id already enabled"
  else
    omarchy plugin enable "$plugin_id" 9>&-
  fi
else
  echo "→ shell not running; later: omarchy plugin enable $plugin_id"
fi

"$target/bin/omastoic" setup --on-first 9>&-
