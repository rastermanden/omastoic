#!/usr/bin/env bash
# Independent of Bun and the plugin tree. Also reconciles disable: hot reload
# leaves shell.json enabled, so destroying/recreating the QML item is a no-op.
set -euo pipefail
CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/omastoic"
PLUGIN_DIR="$CONFIG/omarchy/plugins/io.github.rastermanden.omastoic"
LEGACY_DIR="$CONFIG/omarchy/plugins/omastoic"
SHELL_CONFIG="$CONFIG/omarchy/shell.json"

trim_env() {
  local s="${1:-}"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

is_truthy_env() {
  case "$(trim_env "${1:-}")" in
    ""|0|[Ff][Aa][Ll][Ss][Ee]|[Nn][Oo]) return 1 ;;
    *) return 0 ;;
  esac
}

is_system_binary() {
  case "$1" in
    /usr/*|/bin/*|/sbin/*|/run/current-system/*|/nix/store/*) return 0 ;;
    *) return 1 ;;
  esac
}

passwd_home() {
  local uid line="" home=""
  uid=$(id -u)
  if command -v getent >/dev/null 2>&1; then
    line=$(getent passwd "$uid" 2>/dev/null || true)
    if [[ -n $line ]]; then
      IFS=: read -r _ _ _ _ _ home _ <<< "$line" || true
    fi
  fi
  if [[ -z $home && -r /etc/passwd ]]; then
    home=$(awk -F: -v u="$uid" '$3 == u { print $6; exit }' /etc/passwd 2>/dev/null || true)
  fi
  printf '%s' "$home"
}

canonical_path() {
  local p="$1"
  readlink -m -- "$p" 2>/dev/null || readlink -f -- "$p" 2>/dev/null || { [[ $p == "/" ]] && printf '/' || printf '%s' "${p%/}"; }
}

is_path_inside() {
  local candidate parent
  candidate=$(canonical_path "$1")
  parent=$(canonical_path "$2")
  [[ $candidate == "$parent" || ( $parent == "/" && $candidate == /* ) || $candidate == "$parent/"* ]]
}

is_temp_path() {
  local target="$1" pw_home="${2:-}" env_tmp
  if is_path_inside "$target" "/tmp" || is_path_inside "$target" "/var/tmp" || is_path_inside "$target" "/dev/shm"; then
    return 0
  fi
  env_tmp=$(trim_env "${TMPDIR:-}")
  if [[ -n $env_tmp && $env_tmp != "/" ]]; then
    if [[ -z $pw_home ]] || ! is_path_inside "$pw_home" "$env_tmp"; then
      if is_path_inside "$target" "$env_tmp"; then
        return 0
      fi
    fi
  fi
  return 1
}

dbus_unix_path() {
  local addr="${1:-}" entry param raw
  [[ -n $addr ]] || return 1
  local -a entries=() params=()
  IFS=';' read -ra entries <<< "$addr"
  for entry in "${entries[@]}"; do
    entry=$(trim_env "$entry")
    [[ $entry == unix:* ]] || continue
    IFS=',' read -ra params <<< "${entry#unix:}"
    for param in "${params[@]}"; do
      if [[ $param == path=* ]]; then
        raw=$(trim_env "${param#path=}")
        if [[ -n $raw ]]; then
          printf '%s' "$raw"
          return 0
        fi
      fi
    done
  done
  return 1
}

read_recorded_root() {
  local state_dir="$1" filename="$2" raw
  [[ -n $state_dir && -f "$state_dir/$filename" ]] || return 1
  raw=$(trim_env "$(< "$state_dir/$filename")")
  [[ -n $raw ]] || return 1
  canonical_path "$raw"
}

read_recorded_config_root() {
  read_recorded_root "$1" "config.root"
}

read_recorded_data_root() {
  read_recorded_root "$1" "data.root"
}

shell_json_mentions_omastoic() {
  local shell_json="$1"
  [[ -f $shell_json ]] || return 1
  if command -v jq >/dev/null 2>&1; then
    if jq -e 'type == "object" and ((.plugins // null) | type == "array")' "$shell_json" >/dev/null 2>&1; then
      jq -e 'any(.plugins[]?; (. == "io.github.rastermanden.omastoic" or . == "omastoic") or (type == "object" and (.id == "io.github.rastermanden.omastoic" or .id == "omastoic")))' "$shell_json" >/dev/null 2>&1
      return $?
    fi
  fi
  grep -Fq 'io.github.rastermanden.omastoic' "$shell_json" 2>/dev/null \
    || grep -Fq '"omastoic"' "$shell_json" 2>/dev/null
}

has_completion_artifacts() {
  local data_dir="$1"
  [[ -n $data_dir ]] || return 1
  [[ -e "$data_dir/bash-completion/completions/omastoic" || -L "$data_dir/bash-completion/completions/omastoic" \
    || -e "$data_dir/fish/vendor_completions.d/omastoic.fish" || -L "$data_dir/fish/vendor_completions.d/omastoic.fish" ]]
}

systemd_dir_escapes_real_user() {
  local effective_config="$1" pw_home="$2" env_home="${3:-}"
  [[ -n $effective_config && -n $pw_home ]] || return 1
  local real_home home_canon="" same_home=1 config_canon real_config default_recorded=""
  real_home=$(canonical_path "$pw_home")
  if [[ -n $env_home ]]; then
    home_canon=$(canonical_path "$env_home")
    if [[ $home_canon != "$real_home" ]]; then
      same_home=0
    fi
  fi
  config_canon=$(canonical_path "$effective_config")
  real_config=$(canonical_path "$pw_home/.config")
  default_recorded=$(read_recorded_config_root "$pw_home/.local/state/omastoic" || true)
  if [[ $same_home -eq 1 && ( $config_canon == "$real_config" || ( -n $default_recorded && $config_canon == "$default_recorded" ) ) ]]; then
    return 1
  fi
  local -a real_roots=()
  real_roots+=("$(canonical_path "$pw_home/.config/systemd")")
  real_roots+=("$(canonical_path "$pw_home/.config/systemd/user")")
  if [[ -n $default_recorded ]]; then
    real_roots+=("$(canonical_path "$default_recorded/systemd")")
    real_roots+=("$(canonical_path "$default_recorded/systemd/user")")
  fi
  local probe probe_canon root_dir
  for probe in \
    "$effective_config/systemd" \
    "$effective_config/systemd/user" \
    "$effective_config/systemd/user/omastoic.service" \
    "$effective_config/systemd/user/omastoic-prune.service" \
    "$effective_config/systemd/user/omastoic-prune.path"; do
    [[ -e $probe || -L $probe ]] || continue
    probe_canon=$(canonical_path "$probe")
    [[ -n $probe_canon ]] || continue
    if [[ $same_home -eq 0 ]]; then
      if is_path_inside "$probe_canon" "$real_home"; then
        if [[ -z $home_canon ]] || ! is_path_inside "$probe_canon" "$home_canon"; then
          return 0
        fi
      fi
      for root_dir in "${real_roots[@]}"; do
        if [[ -n $root_dir ]] && is_path_inside "$probe_canon" "$root_dir"; then
          if [[ -z $home_canon ]] || ! is_path_inside "$probe_canon" "$home_canon"; then
            return 0
          fi
        fi
      done
    else
      if ! is_path_inside "$probe_canon" "$config_canon"; then
        for root_dir in "${real_roots[@]}"; do
          if [[ -n $root_dir ]] && is_path_inside "$probe_canon" "$root_dir"; then
            return 0
          fi
        done
      fi
    fi
  done
  return 1
}

has_installation_state() {
  local state_dir="$1" rel
  [[ -n $state_dir ]] || return 1
  for rel in installed launcher.target owned/unit owned/prune-unit owned/prune-path owned/prune-script; do
    if [[ -e "$state_dir/$rel" ]]; then
      return 0
    fi
  done
  return 1
}

is_targeting_real_user() {
  local pw_home="${1:-}" env_home="${2:-}" eff_config="${3:-}" eff_state="${4:-}" eff_data="${5:-}"
  [[ -n $pw_home ]] || return 1
  local real_home home_canon p
  real_home=$(canonical_path "$pw_home")
  home_canon=""
  if [[ -n $env_home ]]; then
    home_canon=$(canonical_path "$env_home")
  fi
  if [[ -n $home_canon && $home_canon == "$real_home" ]]; then
    return 0
  fi
  for p in "$eff_config" "$eff_state" "$eff_data"; do
    [[ -n $p ]] || continue
    if is_path_inside "$p" "$real_home"; then
      if [[ -z $home_canon ]] || ! is_path_inside "$p" "$home_canon"; then
        return 0
      fi
    fi
  done
  return 1
}

installation_boundary_violation() {
  local pw_home="${1:-}" env_home="${2:-}" eff_config="${3:-}" eff_state="${4:-}" eff_data="${5:-}" require_owner="${6:-0}"
  if [[ -n $pw_home && -n $eff_config ]] && systemd_dir_escapes_real_user "$eff_config" "$pw_home" "$env_home"; then
    printf '%s' "refusing to modify files when systemd unit paths resolve into the real user's ~/.config/systemd"
    return 0
  fi

  local recorded_config="" recorded_data="" config_canon="" data_canon=""
  recorded_config=$(read_recorded_config_root "$eff_state" || true)
  recorded_data=$(read_recorded_data_root "$eff_state" || true)
  if [[ -n $eff_config ]]; then
    config_canon=$(canonical_path "$eff_config")
  fi
  if [[ -n $eff_data ]]; then
    data_canon=$(canonical_path "$eff_data")
  fi

  if [[ -z $pw_home ]]; then
    if [[ -n $recorded_config && -n $config_canon && $recorded_config != "$config_canon" ]]; then
      printf '%s' "refusing to modify state owned by a different XDG_CONFIG_HOME"
      return 0
    fi
    if [[ -n $recorded_data && -n $data_canon && $recorded_data != "$data_canon" ]]; then
      printf '%s' "refusing to modify state owned by a different XDG_DATA_HOME"
      return 0
    fi
    return 1
  fi

  local real_home home_canon="" same_home=0
  real_home=$(canonical_path "$pw_home")
  if [[ -n $env_home ]]; then
    home_canon=$(canonical_path "$env_home")
    if [[ $home_canon == "$real_home" ]]; then
      same_home=1
    fi
  fi

  if [[ $same_home -eq 0 ]]; then
    local label p
    for pair in "XDG_CONFIG_HOME:$eff_config" "XDG_STATE_HOME:$eff_state" "XDG_DATA_HOME:$eff_data"; do
      label="${pair%%:*}"
      p="${pair#*:}"
      [[ -n $p ]] || continue
      if is_path_inside "$p" "$real_home"; then
        if [[ -z $home_canon ]] || ! is_path_inside "$p" "$home_canon"; then
          printf 'refusing to modify real user %s from an isolated HOME' "$label"
          return 0
        fi
      fi
    done
    if [[ -n $recorded_config && -n $config_canon && $recorded_config != "$config_canon" ]]; then
      printf '%s' "refusing to modify state owned by a different XDG_CONFIG_HOME"
      return 0
    fi
    if [[ -n $recorded_data && -n $data_canon && $recorded_data != "$data_canon" ]]; then
      printf '%s' "refusing to modify state owned by a different XDG_DATA_HOME"
      return 0
    fi
    return 1
  fi

  if [[ -z $eff_config ]] || ! is_path_inside "$eff_config" "$real_home"; then
    printf '%s' "refusing to use an XDG_CONFIG_HOME outside the real user HOME"
    return 0
  fi
  if [[ -z $eff_state ]] || ! is_path_inside "$eff_state" "$real_home"; then
    printf '%s' "refusing to use an XDG_STATE_HOME outside the real user HOME"
    return 0
  fi
  if [[ -z $eff_data ]] || ! is_path_inside "$eff_data" "$real_home"; then
    printf '%s' "refusing to use an XDG_DATA_HOME outside the real user HOME"
    return 0
  fi
  if is_path_inside "$eff_config" "$real_home/.cache"; then
    printf '%s' "refusing to use a cache directory as XDG_CONFIG_HOME with the real user HOME"
    return 0
  fi
  if [[ -n $recorded_config && $recorded_config != "$config_canon" ]]; then
    printf '%s' "refusing to modify real user state owned by a different XDG_CONFIG_HOME"
    return 0
  fi
  if [[ -n $recorded_data && $recorded_data != "$data_canon" ]]; then
    printf '%s' "refusing to modify real user state owned by a different XDG_DATA_HOME"
    return 0
  fi

  local default_real_config default_real_state default_real_data state_canon
  default_real_config=$(canonical_path "$real_home/.config")
  default_real_state=$(canonical_path "$real_home/.local/state/omastoic")
  default_real_data=$(canonical_path "$real_home/.local/share")
  state_canon=$(canonical_path "$eff_state")
  local non_default_config=0 non_default_state=0 non_default_data=0
  [[ $config_canon != "$default_real_config" ]] && non_default_config=1
  [[ $state_canon != "$default_real_state" ]] && non_default_state=1
  [[ $data_canon != "$default_real_data" ]] && non_default_data=1

  if [[ $non_default_config -eq 1 || $non_default_state -eq 1 || $non_default_data -eq 1 ]]; then
    local default_recorded="" default_recorded_data=""
    default_recorded=$(read_recorded_config_root "$default_real_state" || true)
    default_recorded_data=$(read_recorded_data_root "$default_real_state" || true)
    if [[ -n $default_recorded && $default_recorded != "$config_canon" ]]; then
      printf '%s' "refusing to modify real user installation owned by a different XDG_CONFIG_HOME"
      return 0
    fi
    if [[ -n $default_recorded_data && $default_recorded_data != "$data_canon" ]]; then
      printf '%s' "refusing to modify real user installation owned by a different XDG_DATA_HOME"
      return 0
    fi
    local default_has_state=0 default_units=0 default_config_evidence=0 default_data_evidence=0
    if has_installation_state "$default_real_state"; then
      default_has_state=1
    fi
    if [[ -e "$default_real_config/systemd/user/omastoic.service" || -L "$default_real_config/systemd/user/omastoic.service" \
      || -e "$default_real_config/systemd/user/omastoic-prune.service" || -L "$default_real_config/systemd/user/omastoic-prune.service" \
      || -e "$default_real_config/systemd/user/omastoic-prune.path" || -L "$default_real_config/systemd/user/omastoic-prune.path" ]]; then
      default_units=1
    fi
    if [[ $default_units -eq 1 ]] \
      || [[ -e "$default_real_config/omarchy/plugins/io.github.rastermanden.omastoic" || -L "$default_real_config/omarchy/plugins/io.github.rastermanden.omastoic" ]] \
      || [[ -e "$default_real_config/omarchy/plugins/omastoic" || -L "$default_real_config/omarchy/plugins/omastoic" ]] \
      || shell_json_mentions_omastoic "$default_real_config/omarchy/shell.json"; then
      default_config_evidence=1
    fi
    if has_completion_artifacts "$default_real_data"; then
      default_data_evidence=1
    fi

    if [[ $non_default_state -eq 1 ]]; then
      if [[ $default_has_state -eq 1 ]]; then
        printf '%s' "refusing to split XDG_STATE_HOME from an existing real user installation"
        return 0
      fi
      if [[ $default_units -eq 1 && $recorded_config != "$config_canon" ]]; then
        printf '%s' "refusing to split XDG_STATE_HOME from existing real user systemd units"
        return 0
      fi
    fi

    if [[ $non_default_config -eq 1 ]]; then
      if [[ ( $default_has_state -eq 1 || $default_config_evidence -eq 1 ) && $default_recorded != "$config_canon" ]]; then
        printf '%s' "refusing to modify real user installation from a non-default XDG_CONFIG_HOME"
        return 0
      fi
      if [[ $default_data_evidence -eq 1 && $default_recorded != "$config_canon" && $recorded_config != "$config_canon" ]]; then
        printf '%s' "refusing to modify real user installation from an unrecorded XDG_CONFIG_HOME"
        return 0
      fi
    fi

    if [[ $non_default_data -eq 1 ]]; then
      if [[ ( $default_data_evidence -eq 1 || $default_has_state -eq 1 || $default_units -eq 1 ) && $recorded_data != "$data_canon" ]]; then
        printf '%s' "refusing to modify real user installation from a non-default XDG_DATA_HOME"
        return 0
      fi
      if [[ -z $recorded_data && $require_owner -eq 1 ]] && ! has_completion_artifacts "$data_canon"; then
        printf '%s' "refusing cleanup for an unrecorded non-default XDG_DATA_HOME under the real user HOME"
        return 0
      fi
    fi

    if [[ -e "$real_home/.local/bin/omastoic" || -L "$real_home/.local/bin/omastoic" || -e "$real_home/.local/lib/omastoic/prune.sh" || -L "$real_home/.local/lib/omastoic/prune.sh" ]]; then
      if [[ $recorded_config != "$config_canon" || ( $non_default_data -eq 1 && $recorded_data != "$data_canon" ) ]]; then
        printf '%s' "refusing to overwrite real user launcher or prune script from an unrecorded XDG configuration"
        return 0
      fi
    fi

    if [[ -z $recorded_config && $non_default_config -eq 1 ]]; then
      local config_has_unit=0
      if [[ -e "$config_canon/systemd/user/omastoic.service" ]]; then
        config_has_unit=1
      fi
      if has_installation_state "$eff_state" && [[ $config_has_unit -eq 0 ]]; then
        printf '%s' "refusing to modify existing real user installation from a different XDG_CONFIG_HOME"
        return 0
      fi
      if [[ $require_owner -eq 1 && $config_has_unit -eq 0 ]]; then
        printf '%s' "refusing cleanup for an unrecorded non-default XDG_CONFIG_HOME under the real user HOME"
        return 0
      fi
    fi
  fi
  return 1
}

should_skip_systemctl() {
  if is_truthy_env "${OMASTOIC_NO_SYSTEMCTL:-}"; then return 0; fi
  local bin resolved
  bin=$(command -v systemctl 2>/dev/null || true)
  [[ -n $bin ]] || return 0
  resolved=$(canonical_path "$bin")
  if ! is_system_binary "$resolved"; then return 1; fi
  case "$(trim_env "${NODE_ENV:-}")" in [Tt][Ee][Ss][Tt]) return 0 ;; esac
  case "$(trim_env "${BUN_ENV:-}")" in [Tt][Ee][Ss][Tt]) return 0 ;; esac
  local env_home
  env_home=$(trim_env "${HOME:-}")
  [[ -n $env_home ]] || return 0
  local pw_home
  pw_home=$(passwd_home)
  if [[ -n $pw_home && $(canonical_path "$env_home") != "$(canonical_path "$pw_home")" ]]; then
    return 0
  fi
  local env_config effective_config effective_state effective_data
  env_config=$(trim_env "${XDG_CONFIG_HOME:-}")
  effective_config="${env_config:-$env_home/.config}"
  effective_state="$(trim_env "${XDG_STATE_HOME:-}")"
  effective_state="${effective_state:-$env_home/.local/state}/omastoic"
  effective_data="$(trim_env "${XDG_DATA_HOME:-}")"
  effective_data="${effective_data:-$env_home/.local/share}"
  if installation_boundary_violation "$pw_home" "$env_home" "$effective_config" "$effective_state" "$effective_data" 0 >/dev/null; then
    return 0
  fi
  if [[ -n $env_config ]] && is_temp_path "$env_config" "$pw_home"; then
    if [[ -z $pw_home ]] || ! is_path_inside "$env_config" "$pw_home"; then
      return 0
    fi
  fi
  local env_runtime bus_path
  env_runtime=$(trim_env "${XDG_RUNTIME_DIR:-}")
  if [[ -n $env_runtime ]] && is_temp_path "$env_runtime" "$pw_home"; then
    return 0
  fi
  bus_path=$(dbus_unix_path "${DBUS_SESSION_BUS_ADDRESS:-}" || true)
  if [[ -n $bus_path ]] && is_path_inside "$bus_path" "/run/user"; then
    if [[ -z $env_runtime ]] || ! is_path_inside "$bus_path" "$env_runtime"; then
      return 0
    fi
  fi
  return 1
}

run_systemctl() {
  if should_skip_systemctl; then return 0; fi
  systemctl "$@"
}

unit_needs_disable() {
  if should_skip_systemctl; then return 1; fi
  local active_state enabled_state
  active_state=$(systemctl --user is-active "$1" 2>/dev/null || true)
  enabled_state=$(systemctl --user is-enabled "$1" 2>/dev/null || true)
  case "$active_state:$enabled_state" in
    inactive:disabled|inactive:not-found|failed:disabled|failed:not-found) return 1 ;;
    *) return 0 ;;
  esac
}

# Refuse to tear down real user units, launcher, or state when HOME/CONFIG/STATE/DATA
# disagree, escape through symlinked systemd paths, or mismatch recorded ownership.
_pw_home=$(passwd_home)
_env_home=$(trim_env "${HOME:-}")
if _boundary_err=$(installation_boundary_violation "$_pw_home" "$_env_home" "$CONFIG" "$STATE" "$DATA" 1); then
  echo "omastoic: $_boundary_err" >&2
  exit 1
fi

installed() { [[ -e $PLUGIN_DIR || -e $LEGACY_DIR ]]; }
active() {
  # A transient/invalid config is not evidence that the plugin was disabled.
  [[ -f $SHELL_CONFIG ]] || return 0
  jq -e 'type == "object" and ((.plugins // []) | type == "array")' "$SHELL_CONFIG" >/dev/null 2>&1 || return 0
  jq -e 'any(.plugins[]?; (.id == "io.github.rastermanden.omastoic" or .id == "omastoic") and .enabled != false)' "$SHELL_CONFIG" >/dev/null || return 1
  # Host branding commands (including Restore Default) win even when no saver
  # window is open. The path unit watches this file as well as shell.json.
  if [[ -f $STATE/written.sha ]]; then
    [[ -f $CONFIG/omarchy/branding/screensaver.txt ]] || return 1
    local current expected
    current=$(sha256sum "$CONFIG/omarchy/branding/screensaver.txt"); current=${current%% *}
    expected=$(< "$STATE/written.sha")
    [[ $current == "$expected" ]] || return 1
  fi
  return 0
}
if installed && active; then exit 0; fi
# Let a checkout/remove+add or an atomic config replacement settle.
sleep 2
if installed && active; then exit 0; fi

# Never delete real user units, launcher, or ownership records when systemctl is skipped.
if is_targeting_real_user "$_pw_home" "$_env_home" "$CONFIG" "$STATE" "$DATA" && should_skip_systemctl; then
  echo "omastoic: refusing to modify or remove real user systemd units while systemctl is skipped" >&2
  exit 1
fi

mkdir -p "$STATE"
exec 9>"$STATE/transaction.flock"
flock --exclusive --wait 15 9 || { echo 'omastoic: cleanup busy; retry prune.sh' >&2; exit 1; }
trap '[[ -z ${temp:-} ]] || rm -f -- "$temp"' EXIT
if installed && active; then exit 0; fi

owns() {
  local id=$1 path=$2 current expected
  [[ -f $path && ! -L $path && -f $STATE/owned/$id ]] || return 1
  current=$(sha256sum "$path"); current=${current%% *}
  expected=$(< "$STATE/owned/$id")
  [[ $current == "$expected" ]]
}
remove_owned() {
  if owns "$1" "$2"; then rm -f "$2"; fi
  rm -f "$STATE/owned/$1"
}
UNIT="$CONFIG/systemd/user/omastoic.service"
PRUNE_PATH="$CONFIG/systemd/user/omastoic-prune.path"
PRUNE_UNIT="$CONFIG/systemd/user/omastoic-prune.service"
BRANDING="$CONFIG/omarchy/branding/screensaver.txt"
BACKUP="$BRANDING.pre-omastoic"

# Fail loudly and retain units/records if systemd cannot stop the service.
if owns unit "$UNIT" && unit_needs_disable omastoic.service; then run_systemctl --user disable --now omastoic.service; fi
if command -v omarchy-toggle >/dev/null 2>&1; then omarchy-toggle omastoic off; fi

still_ours() {
  [[ -f $STATE/written.sha && -e $BRANDING ]] || return 1
  local current expected
  current=$(sha256sum -- "$BRANDING"); current=${current%% *}
  expected=$(< "$STATE/written.sha")
  [[ $current == "$expected" ]]
}
# A symlink stays a symlink. The bytes land on its target.
commit_branding() {
  local payload=$1 final=$BRANDING
  if [[ -L $BRANDING ]]; then
    final=$(readlink -f -- "$BRANDING") || {
      echo "omastoic: screensaver symlink is dangling — leaving it and keeping the backup" >&2
      return 1
    }
    if [[ ! -f $final || -L $final ]]; then
      echo "omastoic: screensaver symlink does not point at a regular file — leaving it and keeping the backup" >&2
      return 1
    fi
  elif [[ -e $BRANDING && ! -f $BRANDING ]]; then
    echo "omastoic: screensaver path is not a regular file — leaving it and keeping the backup" >&2
    return 1
  fi
  if ! still_ours; then
    echo "omastoic: the screensaver file changed after we wrote it — leaving it in place and keeping the backup" >&2
    return 1
  fi
  local tmp
  tmp=$(mktemp "${final}.omastoic-XXXXXXXX") || return 2
  # set -e does not apply while this function runs from `if commit_branding`.
  if ! cp -- "$payload" "$tmp"; then
    rm -f -- "$tmp"
    echo "omastoic: could not copy the screensaver backup — leaving the active file and the backup" >&2
    return 2
  fi
  local src_size tmp_size
  src_size=$(stat -c '%s' -- "$payload") || { rm -f -- "$tmp"; return 2; }
  tmp_size=$(stat -c '%s' -- "$tmp") || { rm -f -- "$tmp"; return 2; }
  if [[ $src_size != "$tmp_size" ]] || ! cmp -s -- "$payload" "$tmp"; then
    rm -f -- "$tmp"
    echo "omastoic: screensaver backup copy was incomplete — leaving the active file and the backup" >&2
    return 2
  fi
  if ! python3 -c 'import os,sys; fd=os.open(sys.argv[1], os.O_RDONLY); os.fsync(fd); os.close(fd)' "$tmp"; then
    rm -f -- "$tmp"
    echo "omastoic: could not commit the screensaver backup copy — leaving the active file and the backup" >&2
    return 2
  fi
  if [[ -n ${OMASTOIC_BEFORE_BRANDING_REPLACE:-} ]]; then
    if ! bash -c "$OMASTOIC_BEFORE_BRANDING_REPLACE"; then
      rm -f -- "$tmp"
      echo "omastoic: could not finish the screensaver restore — leaving the active file and the backup" >&2
      return 2
    fi
  fi
  if ! still_ours; then
    rm -f -- "$tmp"
    echo "omastoic: the screensaver file changed after we wrote it — leaving it in place and keeping the backup" >&2
    return 1
  fi
  if ! mv -- "$tmp" "$final"; then
    rm -f -- "$tmp"
    echo "omastoic: could not replace the screensaver file — leaving the active file and the backup" >&2
    return 2
  fi
}
clear_branding() {
  if ! still_ours; then
    echo "omastoic: the screensaver file changed after we wrote it — leaving it in place and keeping the backup" >&2
    return 1
  fi
  if [[ -L $BRANDING ]]; then
    # Remove the link, not the file it names. Deleting that file would leave
    # the link dangling and could remove a canvas the user moved aside.
    if ! still_ours; then
      echo "omastoic: the screensaver file changed after we wrote it — leaving it in place and keeping the backup" >&2
      return 1
    fi
    if ! rm -f -- "$BRANDING"; then
      echo "omastoic: could not remove the screensaver link — leaving it in place" >&2
      return 2
    fi
    return
  fi
  if [[ -e $BRANDING && ! -f $BRANDING ]]; then
    echo "omastoic: screensaver path is not a regular file — leaving it in place" >&2
    return 1
  fi
  if ! rm -f -- "$BRANDING"; then
    echo "omastoic: could not remove the screensaver file — leaving it in place" >&2
    return 2
  fi
}

restored=0
if [[ -f $STATE/written.sha ]]; then
  kind=""
  [[ -f $STATE/displaced.kind ]] && kind=$(< "$STATE/displaced.kind")
  if [[ $kind == absent && ! -e $BRANDING ]]; then
    restored=1
  elif still_ours; then
    if [[ $kind == absent ]]; then
      if clear_branding; then
        restored=1
      else
        rc=$?
        if [[ $rc -ne 1 ]]; then exit "$rc"; fi
      fi
    elif owns backup "$BACKUP"; then
      if commit_branding "$BACKUP"; then
        restored=1
      else
        rc=$?
        if [[ $rc -ne 1 ]]; then exit "$rc"; fi
      fi
    elif [[ $kind == file ]]; then
      echo "omastoic: displaced branding backup changed or is missing: $BACKUP; restore the backup before retrying off/uninstall" >&2
      exit 1
    elif [[ -f ${OMARCHY_PATH:-/usr/share/omarchy}/logo.txt ]]; then
      if commit_branding "${OMARCHY_PATH:-/usr/share/omarchy}/logo.txt"; then
        restored=1
      else
        rc=$?
        if [[ $rc -ne 1 ]]; then exit "$rc"; fi
      fi
    fi
  else
    echo "omastoic: the screensaver file changed after we wrote it — leaving it in place and keeping the backup" >&2
  fi
fi
if [[ $restored == 1 ]]; then
  remove_owned backup "$BACKUP"
  rm -f "$STATE/written.sha" "$STATE/displaced.kind"
fi
# Disable keeps plumbing for re-enable; remove tears it down entirely.
if installed; then exit 0; fi

if owns prune-path "$PRUNE_PATH"; then run_systemctl --user disable --now omastoic-prune.path; fi
MENU="$CONFIG/omarchy/extensions/omarchy-menu.jsonc"
if [[ -f $MENU ]]; then
  # jq is already a host dependency. Python preserves comments/whitespace and
  # validates the host JSONC grammar before atomically replacing the document.
  python3 - "$MENU" <<'PY'
import json, os, pathlib, re, sys, tempfile
path = pathlib.Path(sys.argv[1])
dest = path.resolve(strict=True) if path.is_symlink() else path
if path.is_symlink() and (not dest.is_file() or dest.is_symlink()):
    raise SystemExit(f"omastoic: refusing to replace symlink {path}")
text = path.read_text()
nxt = re.sub(r"\n  // >>> omastoic:begin v2[^\n]*\n[\s\S]*?  // <<< omastoic:end\n", "", text, count=1)
if nxt == text:
    nxt = re.sub(r"(?:\r?\n)*[ \t]*// >>> omastoic:begin[^\n]*\n[\s\S]*?// <<< omastoic:end[ \t]*(?=\r?\n|$)", "", text, count=1)
if nxt != text:
    stripped = re.sub(r"^\s*//[^\n]*(\n|$)", "", nxt, flags=re.M)
    if stripped.strip(): json.loads(re.sub(r",(\s*[}\]])", r"\1", stripped))
    fd, temp = tempfile.mkstemp(prefix=".omastoic-menu-", dir=dest.parent)
    try:
        with os.fdopen(fd, 'w') as stream: stream.write(nxt)
        if path.read_text() != text: raise RuntimeError('menu changed during cleanup; retry')
        os.replace(temp, dest)
    finally:
        if os.path.exists(temp): os.unlink(temp)
PY
fi
LAUNCHER="$HOME/.local/bin/omastoic"
if [[ -L $LAUNCHER && -f $STATE/launcher.target && $(readlink "$LAUNCHER") == "$(< "$STATE/launcher.target")" ]]; then rm -f "$LAUNCHER"; fi
remove_owned bash "$DATA/bash-completion/completions/omastoic"
remove_owned fish "$DATA/fish/vendor_completions.d/omastoic.fish"
remove_owned unit "$UNIT"
remove_owned prune-unit "$PRUNE_UNIT"
remove_owned prune-path "$PRUNE_PATH"
remove_owned prune-script "$HOME/.local/lib/omastoic/prune.sh"
rmdir "$HOME/.local/lib/omastoic" 2>/dev/null || true
rm -f "$STATE/installed" "$STATE/launcher.target"
# Drop runtime state. Leave transaction.flock: this script holds it on fd 9.
if [[ -d $STATE ]]; then
  find "$STATE" -mindepth 1 -maxdepth 1 ! -name transaction.flock -exec rm -rf -- {} +
fi
run_systemctl --user daemon-reload
