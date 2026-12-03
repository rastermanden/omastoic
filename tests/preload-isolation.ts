import { createIsolatedEnv } from "../scripts/isolated-env.ts";

// Isolate bare `bun test` invocations without double-wrapping when `tests/run`
// or an outer harness already created an isolated environment.
if (process.env.OMASTOIC_TEST_ISOLATED !== "1") {
  const isolated = createIsolatedEnv({ prefix: "omastoic-buntest-" });
  for (const key of [
    "DBUS_SESSION_BUS_ADDRESS",
    "DBUS_STARTER_ADDRESS",
    "DBUS_STARTER_BUS_TYPE",
    "SYSTEMD_EXEC_PID",
    "NOTIFY_SOCKET",
    "DISPLAY",
    "WAYLAND_DISPLAY",
  ]) {
    delete process.env[key];
  }
  for (const key of [
    "HOME",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR",
    "SYSTEMD_UNIT_PATH",
    "OMASTOIC_SYSTEMCTL_GUARD_DIR",
    "OMASTOIC_TEST_ISOLATED",
    "PATH",
  ]) {
    const value = isolated.env[key];
    if (value !== undefined) process.env[key] = value;
  }
  process.on("exit", () => {
    try {
      isolated.cleanup();
    } catch {
      // Ignore best-effort temp cleanup failures on exit.
    }
  });
}
