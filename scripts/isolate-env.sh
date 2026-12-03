#!/usr/bin/env bash
# Shared test/verify environment isolation. Source this file and call
# `omastoic_isolate_env <prefix>` to create a temp HOME/XDG/runtime tree,
# install a refusing systemctl guard shim on PATH, and strip host session vars.

omastoic_isolate_env() {
  local prefix="${1:-omastoic-iso}"
  OMASTOIC_ISOLATED_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/${prefix}-XXXXXX")"
  mkdir -p \
    "$OMASTOIC_ISOLATED_ROOT/home" \
    "$OMASTOIC_ISOLATED_ROOT/config/systemd/user" \
    "$OMASTOIC_ISOLATED_ROOT/state" \
    "$OMASTOIC_ISOLATED_ROOT/data" \
    "$OMASTOIC_ISOLATED_ROOT/cache" \
    "$OMASTOIC_ISOLATED_ROOT/runtime" \
    "$OMASTOIC_ISOLATED_ROOT/bin"
  chmod 700 "$OMASTOIC_ISOLATED_ROOT/runtime"

  cat <<'EOF' > "$OMASTOIC_ISOLATED_ROOT/bin/systemctl"
#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${OMASTOIC_SYSTEMCTL_GUARD_LOG:-} ]]; then
  printf '%s\n' "$*" >> "$OMASTOIC_SYSTEMCTL_GUARD_LOG"
fi
printf 'omastoic: refusing systemctl in isolated test/harness environment: systemctl %s\n' "$*" >&2
exit 126
EOF
  chmod 755 "$OMASTOIC_ISOLATED_ROOT/bin/systemctl"

  export HOME="$OMASTOIC_ISOLATED_ROOT/home"
  export XDG_CONFIG_HOME="$OMASTOIC_ISOLATED_ROOT/config"
  export XDG_STATE_HOME="$OMASTOIC_ISOLATED_ROOT/state"
  export XDG_DATA_HOME="$OMASTOIC_ISOLATED_ROOT/data"
  export XDG_CACHE_HOME="$OMASTOIC_ISOLATED_ROOT/cache"
  export XDG_RUNTIME_DIR="$OMASTOIC_ISOLATED_ROOT/runtime"
  export SYSTEMD_UNIT_PATH="$OMASTOIC_ISOLATED_ROOT/config/systemd/user"
  export OMASTOIC_SYSTEMCTL_GUARD_DIR="$OMASTOIC_ISOLATED_ROOT/bin"
  export OMASTOIC_TEST_ISOLATED="1"
  export PATH="$OMASTOIC_ISOLATED_ROOT/bin:$PATH"
  unset DBUS_SESSION_BUS_ADDRESS DBUS_STARTER_ADDRESS DBUS_STARTER_BUS_TYPE SYSTEMD_EXEC_PID NOTIFY_SOCKET DISPLAY WAYLAND_DISPLAY
}
