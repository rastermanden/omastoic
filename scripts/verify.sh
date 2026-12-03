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
  validator="omarchy"
fi

if [[ -n $validator ]]; then
  verify_tmp="$(mktemp -d "${TMPDIR:-/tmp}/omastoic-verify-XXXXXX")"
  trap 'rm -rf "$verify_tmp"' EXIT
  archive="$verify_tmp/archive"
  mkdir -p "$archive" "$verify_tmp/home" "$verify_tmp/config/systemd/user" "$verify_tmp/state" "$verify_tmp/data" "$verify_tmp/cache" "$verify_tmp/runtime" "$verify_tmp/bin"
  chmod 700 "$verify_tmp/runtime"
  cat <<'EOF' > "$verify_tmp/bin/systemctl"
#!/usr/bin/env bash
set -euo pipefail
printf 'omastoic: refusing systemctl in isolated test/harness environment: systemctl %s\n' "$*" >&2
exit 126
EOF
  chmod 755 "$verify_tmp/bin/systemctl"
  # Agent skills are export-ignore, so the archive check does not lint vendored skills.
  git archive HEAD | tar -xf - -C "$archive"
  env -u DBUS_SESSION_BUS_ADDRESS -u DBUS_STARTER_ADDRESS -u DBUS_STARTER_BUS_TYPE -u SYSTEMD_EXEC_PID -u NOTIFY_SOCKET \
    HOME="$verify_tmp/home" \
    XDG_CONFIG_HOME="$verify_tmp/config" \
    XDG_STATE_HOME="$verify_tmp/state" \
    XDG_DATA_HOME="$verify_tmp/data" \
    XDG_CACHE_HOME="$verify_tmp/cache" \
    XDG_RUNTIME_DIR="$verify_tmp/runtime" \
    SYSTEMD_UNIT_PATH="$verify_tmp/config/systemd/user" \
    OMASTOIC_NO_SYSTEMCTL=1 \
    PATH="$verify_tmp/bin:$PATH" \
    "$validator" plugin validate "$archive"
fi

printf 'verify: all checks passed.\n'
