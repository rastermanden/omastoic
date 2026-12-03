import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

export const SYSTEMCTL_GUARD_EXIT = 126;

export const SYSTEMCTL_GUARD_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail
if [[ -n \${OMASTOIC_SYSTEMCTL_GUARD_LOG:-} ]]; then
  printf '%s\\n' "$*" >> "$OMASTOIC_SYSTEMCTL_GUARD_LOG"
fi
printf 'omastoic: refusing systemctl in isolated test/harness environment: systemctl %s\\n' "$*" >&2
exit ${SYSTEMCTL_GUARD_EXIT}
`;

export function writeSystemctlGuard(binDir: string): string {
  mkdirSync(binDir, { recursive: true });
  const guardPath = join(binDir, "systemctl");
  writeFileSync(guardPath, SYSTEMCTL_GUARD_SCRIPT);
  chmodSync(guardPath, 0o755);
  return guardPath;
}

export type IsolatedEnvOptions = {
  prefix?: string;
  baseEnv?: Record<string, string | undefined>;
  preserveWayland?: boolean;
  noSystemctl?: boolean;
  includeSystemctlGuard?: boolean;
};

export type IsolatedEnv = {
  root: string;
  home: string;
  config: string;
  state: string;
  data: string;
  cache: string;
  runtime: string;
  systemdUserDir: string;
  bin: string;
  guardPath: string | null;
  env: Record<string, string>;
  cleanup: () => void;
};

export function createIsolatedEnv(opts: IsolatedEnvOptions = {}): IsolatedEnv {
  const baseEnv = opts.baseEnv ?? process.env;
  const root = mkdtempSync(join(tmpdir(), opts.prefix ?? "omastoic-isolated-"));
  const home = join(root, "home");
  const config = join(root, "config");
  const state = join(root, "state");
  const data = join(root, "data");
  const cache = join(root, "cache");
  const runtime = join(root, "runtime");
  const systemdUserDir = join(config, "systemd/user");
  const bin = join(root, "bin");

  for (const dir of [home, config, systemdUserDir, state, data, cache, bin]) {
    mkdirSync(dir, { recursive: true });
  }
  mkdirSync(runtime, { recursive: true, mode: 0o700 });

  const guardPath = opts.includeSystemctlGuard === false ? null : writeSystemctlGuard(bin);

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.DBUS_SESSION_BUS_ADDRESS;
  delete env.DBUS_STARTER_ADDRESS;
  delete env.DBUS_STARTER_BUS_TYPE;
  delete env.SYSTEMD_EXEC_PID;
  delete env.NOTIFY_SOCKET;
  delete env.DISPLAY;
  if (!opts.preserveWayland) delete env.WAYLAND_DISPLAY;

  env.HOME = home;
  env.XDG_CONFIG_HOME = config;
  env.XDG_STATE_HOME = state;
  env.XDG_DATA_HOME = data;
  env.XDG_CACHE_HOME = cache;
  env.XDG_RUNTIME_DIR = runtime;
  env.SYSTEMD_UNIT_PATH = systemdUserDir;
  env.OMASTOIC_TEST_ISOLATED = "1";

  if (guardPath) {
    env.OMASTOIC_SYSTEMCTL_GUARD_DIR = bin;
    env.PATH = env.PATH ? `${bin}:${env.PATH}` : bin;
  }
  if (opts.noSystemctl) {
    env.OMASTOIC_NO_SYSTEMCTL = "1";
  }

  // Bridge only the Wayland display socket for opt-in compositor smoke runs,
  // leaving D-Bus and systemd runtime sockets completely absent.
  if (opts.preserveWayland) {
    const waylandDisplay = baseEnv.WAYLAND_DISPLAY?.trim();
    const origRuntime = baseEnv.XDG_RUNTIME_DIR?.trim();
    if (waylandDisplay && !isAbsolute(waylandDisplay) && !waylandDisplay.includes("/") && origRuntime) {
      const sourceSocket = join(origRuntime, waylandDisplay);
      if (existsSync(sourceSocket)) {
        symlinkSync(sourceSocket, join(runtime, waylandDisplay));
      }
    }
  }

  return {
    root,
    home,
    config,
    state,
    data,
    cache,
    runtime,
    systemdUserDir,
    bin,
    guardPath,
    env,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
