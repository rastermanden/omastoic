import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export type SystemctlContext = {
  env: Record<string, string | undefined>;
  systemctlPath: string | null;
  passwdHome: string | null;
};

export type SystemctlQueryResult = {
  skipped: boolean;
  exitCode: number;
  stdout: string;
};

export function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no";
}

export function isSystemBinaryPath(resolvedPath: string): boolean {
  return (
    resolvedPath.startsWith("/usr/") ||
    resolvedPath.startsWith("/bin/") ||
    resolvedPath.startsWith("/sbin/") ||
    resolvedPath.startsWith("/run/current-system/") ||
    resolvedPath.startsWith("/nix/store/")
  );
}

export function parsePasswdHomedir(passwdContent: string, uid: number): string | null {
  const target = String(uid);
  for (const line of passwdContent.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const fields = line.split(":");
    if (fields.length >= 6 && fields[2] === target) {
      return fields[5] || null;
    }
  }
  return null;
}

export function readPasswdHomedir(uid: number | undefined = process.getuid?.()): string | null {
  if (uid == null) return null;
  try {
    const fromFile = parsePasswdHomedir(readFileSync("/etc/passwd", "utf8"), uid);
    if (fromFile) return fromFile;
  } catch {
    // Fall back to getent when /etc/passwd is unavailable.
  }
  try {
    if (Bun.which("getent")) {
      const result = Bun.spawnSync(["getent", "passwd", String(uid)], {
        stdout: "pipe",
        stderr: "ignore",
      });
      if (result.exitCode === 0) {
        return parsePasswdHomedir(result.stdout.toString(), uid);
      }
    }
  } catch {
    // Ignore lookup failures.
  }
  return null;
}

const MAX_SYMLINK_HOPS = 40;

const SYSTEMD_UNIT_FILES = [
  "omastoic.service",
  "omastoic-prune.service",
  "omastoic-prune.path",
] as const;

export function canonicalPath(inputPath: string, cwd: string = process.cwd()): string {
  const raw = inputPath.trim();
  if (!raw) return "";
  const queue = isAbsolute(raw)
    ? raw.split("/").filter((s) => s !== "" && s !== ".")
    : [...cwd.split("/"), ...raw.split("/")].filter((s) => s !== "" && s !== ".");
  let current = "/";
  let hops = 0;
  while (queue.length > 0) {
    const segment = queue.shift()!;
    if (segment === ".") continue;
    if (segment === "..") {
      current = dirname(current);
      continue;
    }
    const next = join(current, segment);
    let stat;
    try {
      stat = lstatSync(next);
    } catch {
      current = next;
      continue;
    }
    if (stat.isSymbolicLink() && hops < MAX_SYMLINK_HOPS) {
      hops++;
      let target: string;
      try {
        target = readlinkSync(next);
      } catch {
        current = next;
        continue;
      }
      const targetParts = target.split("/").filter((s) => s !== "" && s !== ".");
      if (isAbsolute(target)) {
        current = "/";
      }
      queue.unshift(...targetParts);
      continue;
    }
    current = next;
  }
  return current;
}

export function isPathInside(candidate: string, parent: string): boolean {
  const c = canonicalPath(candidate);
  const p = canonicalPath(parent);
  if (!c || !p) return false;
  return c === p || c.startsWith(p === "/" ? "/" : `${p}/`);
}

function isTempPath(path: string, env: Record<string, string | undefined>, passwdHome: string | null): boolean {
  const roots = ["/tmp", "/var/tmp", "/dev/shm"];
  const envTmp = env.TMPDIR?.trim();
  if (envTmp && envTmp !== "/" && (!passwdHome || !isPathInside(passwdHome, envTmp))) {
    roots.push(envTmp);
  }
  return roots.some((dir) => isPathInside(path, dir));
}

export function dbusUnixPath(address: string | undefined): string | null {
  if (!address) return null;
  for (const entry of address.split(";")) {
    const trimmed = entry.trim();
    if (!trimmed.startsWith("unix:")) continue;
    for (const param of trimmed.slice(5).split(",")) {
      if (!param.startsWith("path=")) continue;
      const raw = param.slice(5).trim();
      if (!raw) continue;
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return null;
}

function pathPresent(path: string): boolean {
  if (existsSync(path)) return true;
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function realUserSystemdRoots(passwdHome: string): string[] {
  const roots = [
    canonicalPath(join(passwdHome, ".config/systemd")),
    canonicalPath(join(passwdHome, ".config/systemd/user")),
  ];
  const defaultRealState = join(passwdHome, ".local/state/omastoic");
  const recorded = readRecordedConfigRoot(defaultRealState);
  if (recorded) {
    roots.push(canonicalPath(join(recorded, "systemd")));
    roots.push(canonicalPath(join(recorded, "systemd/user")));
  }
  return roots.filter(Boolean);
}

export function systemdDirEscapesRealUser(
  envConfig: string | undefined,
  passwdHome: string | null,
  envHome?: string,
): boolean {
  const trimmed = envConfig?.trim();
  if (!trimmed || !passwdHome) return false;
  const realHome = canonicalPath(passwdHome);
  const homeCanon = envHome?.trim() ? canonicalPath(envHome.trim()) : "";
  const sameHome = !homeCanon || homeCanon === realHome;
  const configCanon = canonicalPath(trimmed);
  const realConfig = canonicalPath(join(passwdHome, ".config"));
  const defaultRecorded = readRecordedConfigRoot(join(passwdHome, ".local/state/omastoic"));
  if (sameHome && (configCanon === realConfig || (defaultRecorded && configCanon === defaultRecorded))) {
    return false;
  }

  const realSystemdRoots = realUserSystemdRoots(passwdHome);
  const probes = [
    join(trimmed, "systemd"),
    join(trimmed, "systemd/user"),
    ...SYSTEMD_UNIT_FILES.map((file) => join(trimmed, "systemd/user", file)),
  ];
  for (const probe of probes) {
    if (!pathPresent(probe)) continue;
    const probeCanon = canonicalPath(probe);
    if (!probeCanon) continue;
    if (!sameHome) {
      if (isPathInside(probeCanon, realHome) && (!homeCanon || !isPathInside(probeCanon, homeCanon))) {
        return true;
      }
      if (realSystemdRoots.some((rootDir) => isPathInside(probeCanon, rootDir) && (!homeCanon || !isPathInside(probeCanon, homeCanon)))) {
        return true;
      }
    } else {
      if (!isPathInside(probeCanon, configCanon) && realSystemdRoots.some((rootDir) => isPathInside(probeCanon, rootDir))) {
        return true;
      }
    }
  }
  return false;
}

function effectiveEnvPaths(env: Record<string, string | undefined>) {
  const envHome = env.HOME?.trim() ?? "";
  const envConfig = env.XDG_CONFIG_HOME?.trim() ?? "";
  const envStateHome = env.XDG_STATE_HOME?.trim() ?? "";
  const envDataHome = env.XDG_DATA_HOME?.trim() ?? "";
  const effectiveConfig = envConfig || (envHome ? join(envHome, ".config") : "");
  const effectiveStateHome = envStateHome || (envHome ? join(envHome, ".local/state") : "");
  const effectiveState = effectiveStateHome ? join(effectiveStateHome, "omastoic") : "";
  const effectiveData = envDataHome || (envHome ? join(envHome, ".local/share") : "");
  return { envHome, envConfig, effectiveConfig, effectiveState, effectiveData };
}

function readRecordedRoot(stateDir: string, filename: string): string | null {
  if (!stateDir) return null;
  try {
    const raw = readFileSync(join(stateDir, filename), "utf8").trim();
    return raw ? canonicalPath(raw) : null;
  } catch {
    return null;
  }
}

function readRecordedConfigRoot(stateDir: string): string | null {
  return readRecordedRoot(stateDir, "config.root");
}

function readRecordedDataRoot(stateDir: string): string | null {
  return readRecordedRoot(stateDir, "data.root");
}

function shellJsonMentionsOmastoic(shellJsonPath: string): boolean {
  if (!existsSync(shellJsonPath)) return false;
  let text: string;
  try {
    text = readFileSync(shellJsonPath, "utf8");
  } catch {
    return false;
  }
  try {
    const parsed = JSON.parse(text) as { plugins?: unknown } | null;
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.plugins)) {
      return parsed.plugins.some((entry) => {
        if (typeof entry === "string") {
          return entry === "io.github.rastermanden.omastoic" || entry === "omastoic";
        }
        if (entry && typeof entry === "object") {
          const id = (entry as { id?: unknown }).id;
          return id === "io.github.rastermanden.omastoic" || id === "omastoic";
        }
        return false;
      });
    }
  } catch {
    // Malformed or transient shell.json: fall back to text check so a mention is not missed.
  }
  return text.includes("io.github.rastermanden.omastoic") || /"omastoic"/.test(text);
}

function hasCompletionArtifacts(dataDir: string): boolean {
  if (!dataDir) return false;
  return (
    pathPresent(join(dataDir, "bash-completion/completions/omastoic")) ||
    pathPresent(join(dataDir, "fish/vendor_completions.d/omastoic.fish"))
  );
}

function hasInstallationState(stateDir: string): boolean {
  if (!stateDir) return false;
  for (const rel of [
    "installed",
    "launcher.target",
    "owned/unit",
    "owned/prune-unit",
    "owned/prune-path",
    "owned/prune-script",
  ]) {
    if (existsSync(join(stateDir, rel))) return true;
  }
  return false;
}

export function isTargetingRealUser(
  env: Record<string, string | undefined>,
  passwdHome: string | null,
): boolean {
  if (!passwdHome) return false;
  const { envHome, effectiveConfig, effectiveState, effectiveData } = effectiveEnvPaths(env);
  const realHome = canonicalPath(passwdHome);
  const homeCanon = envHome ? canonicalPath(envHome) : "";
  if (homeCanon && homeCanon === realHome) return true;
  for (const path of [effectiveConfig, effectiveState, effectiveData]) {
    if (!path) continue;
    if (isPathInside(path, realHome) && (!homeCanon || !isPathInside(path, homeCanon))) {
      return true;
    }
  }
  return false;
}

export type BoundaryContext = {
  env: Record<string, string | undefined>;
  passwdHome: string | null;
  requireExistingOwner?: boolean;
};

/**
 * Single source of truth for refusing unit/launcher/state mutations when HOME,
 * XDG_CONFIG_HOME, XDG_STATE_HOME, XDG_DATA_HOME, or systemd unit paths split
 * across roots or escape into the real user's ~/.config/systemd.
 */
export function installationBoundaryViolation(ctx: BoundaryContext): string | null {
  const { passwdHome } = ctx;
  const { envHome, effectiveConfig, effectiveState, effectiveData } = effectiveEnvPaths(ctx.env);

  if (passwdHome && effectiveConfig && systemdDirEscapesRealUser(effectiveConfig, passwdHome, envHome)) {
    return "refusing to modify files when systemd unit paths resolve into the real user's ~/.config/systemd";
  }

  const recordedConfig = readRecordedConfigRoot(effectiveState);
  const recordedData = readRecordedDataRoot(effectiveState);
  const configCanon = effectiveConfig ? canonicalPath(effectiveConfig) : "";
  const dataCanon = effectiveData ? canonicalPath(effectiveData) : "";

  if (!passwdHome) {
    if (recordedConfig && configCanon && recordedConfig !== configCanon) {
      return "refusing to modify state owned by a different XDG_CONFIG_HOME";
    }
    if (recordedData && dataCanon && recordedData !== dataCanon) {
      return "refusing to modify state owned by a different XDG_DATA_HOME";
    }
    return null;
  }

  const realHome = canonicalPath(passwdHome);
  const homeCanon = envHome ? canonicalPath(envHome) : "";
  const sameHome = Boolean(homeCanon && homeCanon === realHome);

  if (!sameHome) {
    for (const [label, path] of [
      ["XDG_CONFIG_HOME", effectiveConfig],
      ["XDG_STATE_HOME", effectiveState],
      ["XDG_DATA_HOME", effectiveData],
    ] as const) {
      if (path && isPathInside(path, realHome) && (!homeCanon || !isPathInside(path, homeCanon))) {
        return `refusing to modify real user ${label} from an isolated HOME`;
      }
    }
    if (recordedConfig && configCanon && recordedConfig !== configCanon) {
      return "refusing to modify state owned by a different XDG_CONFIG_HOME";
    }
    if (recordedData && dataCanon && recordedData !== dataCanon) {
      return "refusing to modify state owned by a different XDG_DATA_HOME";
    }
    return null;
  }

  // HOME resolves to the real passwd home: require CONFIG, STATE, and DATA to
  // stay inside the same real home root and match the recorded installation owner.
  if (!effectiveConfig || !isPathInside(effectiveConfig, realHome)) {
    return "refusing to use an XDG_CONFIG_HOME outside the real user HOME";
  }
  if (!effectiveState || !isPathInside(effectiveState, realHome)) {
    return "refusing to use an XDG_STATE_HOME outside the real user HOME";
  }
  if (!effectiveData || !isPathInside(effectiveData, realHome)) {
    return "refusing to use an XDG_DATA_HOME outside the real user HOME";
  }
  if (isPathInside(effectiveConfig, join(realHome, ".cache"))) {
    return "refusing to use a cache directory as XDG_CONFIG_HOME with the real user HOME";
  }
  if (recordedConfig && recordedConfig !== configCanon) {
    return "refusing to modify real user state owned by a different XDG_CONFIG_HOME";
  }
  if (recordedData && recordedData !== dataCanon) {
    return "refusing to modify real user state owned by a different XDG_DATA_HOME";
  }

  const defaultRealConfig = canonicalPath(join(realHome, ".config"));
  const defaultRealState = canonicalPath(join(realHome, ".local/state/omastoic"));
  const defaultRealData = canonicalPath(join(realHome, ".local/share"));
  const stateCanon = canonicalPath(effectiveState);
  const nonDefaultConfig = configCanon !== defaultRealConfig;
  const nonDefaultState = stateCanon !== defaultRealState;
  const nonDefaultData = dataCanon !== defaultRealData;

  if (nonDefaultConfig || nonDefaultState || nonDefaultData) {
    const defaultRecordedConfig = readRecordedConfigRoot(defaultRealState);
    const defaultRecordedData = readRecordedDataRoot(defaultRealState);
    if (defaultRecordedConfig && defaultRecordedConfig !== configCanon) {
      return "refusing to modify real user installation owned by a different XDG_CONFIG_HOME";
    }
    if (defaultRecordedData && defaultRecordedData !== dataCanon) {
      return "refusing to modify real user installation owned by a different XDG_DATA_HOME";
    }
    const defaultHasState = hasInstallationState(defaultRealState);
    const defaultUnitsExist = SYSTEMD_UNIT_FILES.some((file) =>
      pathPresent(join(defaultRealConfig, "systemd/user", file)),
    );
    const defaultConfigEvidence =
      defaultUnitsExist ||
      pathPresent(join(defaultRealConfig, "omarchy/plugins/io.github.rastermanden.omastoic")) ||
      pathPresent(join(defaultRealConfig, "omarchy/plugins/omastoic")) ||
      shellJsonMentionsOmastoic(join(defaultRealConfig, "omarchy/shell.json"));
    const defaultDataEvidence = hasCompletionArtifacts(defaultRealData);

    if (nonDefaultState) {
      if (defaultHasState) {
        return "refusing to split XDG_STATE_HOME from an existing real user installation";
      }
      if (defaultUnitsExist && recordedConfig !== configCanon) {
        return "refusing to split XDG_STATE_HOME from existing real user systemd units";
      }
    }

    if (nonDefaultConfig) {
      if ((defaultHasState || defaultConfigEvidence) && defaultRecordedConfig !== configCanon) {
        return "refusing to modify real user installation from a non-default XDG_CONFIG_HOME";
      }
      if (defaultDataEvidence && defaultRecordedConfig !== configCanon && recordedConfig !== configCanon) {
        return "refusing to modify real user installation from an unrecorded XDG_CONFIG_HOME";
      }
    }

    if (nonDefaultData) {
      if ((defaultDataEvidence || defaultHasState || defaultUnitsExist) && recordedData !== dataCanon) {
        return "refusing to modify real user installation from a non-default XDG_DATA_HOME";
      }
      if (!recordedData && ctx.requireExistingOwner && !hasCompletionArtifacts(dataCanon)) {
        return "refusing cleanup for an unrecorded non-default XDG_DATA_HOME under the real user HOME";
      }
    }

    const homeLauncherOrPruneExists =
      pathPresent(join(realHome, ".local/bin/omastoic")) ||
      pathPresent(join(realHome, ".local/lib/omastoic/prune.sh"));
    if (
      homeLauncherOrPruneExists &&
      (recordedConfig !== configCanon || (nonDefaultData && recordedData !== dataCanon))
    ) {
      return "refusing to overwrite real user launcher or prune script from an unrecorded XDG configuration";
    }

    if (!recordedConfig && nonDefaultConfig) {
      const configHasUnit = existsSync(join(configCanon, "systemd/user/omastoic.service"));
      if (hasInstallationState(effectiveState) && !configHasUnit) {
        return "refusing to modify existing real user installation from a different XDG_CONFIG_HOME";
      }
      if (ctx.requireExistingOwner && !configHasUnit) {
        return "refusing cleanup for an unrecorded non-default XDG_CONFIG_HOME under the real user HOME";
      }
    }
  }

  return null;
}

export function shouldSkipSystemctl(ctx: SystemctlContext): boolean {
  if (isTruthyEnv(ctx.env.OMASTOIC_NO_SYSTEMCTL)) return true;
  if (!ctx.systemctlPath) return true;
  const resolvedBin = canonicalPath(ctx.systemctlPath);
  // Test stubs (such as $HOME/bin/systemctl in tests/sandbox.ts) live outside
  // system binary directories and continue to execute under isolated HOME/tests.
  if (!isSystemBinaryPath(resolvedBin)) return false;
  const nodeEnv = ctx.env.NODE_ENV?.trim().toLowerCase();
  const bunEnv = ctx.env.BUN_ENV?.trim().toLowerCase();
  if (nodeEnv === "test" || bunEnv === "test") return true;
  const envHome = ctx.env.HOME?.trim();
  if (!envHome) return true;
  if (ctx.passwdHome && canonicalPath(envHome) !== canonicalPath(ctx.passwdHome)) {
    return true;
  }
  if (installationBoundaryViolation({ env: ctx.env, passwdHome: ctx.passwdHome }) !== null) {
    return true;
  }
  const envConfig = ctx.env.XDG_CONFIG_HOME?.trim();
  if (envConfig && isTempPath(envConfig, ctx.env, ctx.passwdHome) && (!ctx.passwdHome || !isPathInside(envConfig, ctx.passwdHome))) {
    return true;
  }
  const envRuntime = ctx.env.XDG_RUNTIME_DIR?.trim();
  if (envRuntime && isTempPath(envRuntime, ctx.env, ctx.passwdHome)) {
    return true;
  }
  const busPath = dbusUnixPath(ctx.env.DBUS_SESSION_BUS_ADDRESS);
  if (busPath && isPathInside(busPath, "/run/user")) {
    if (!envRuntime || !isPathInside(busPath, envRuntime)) {
      return true;
    }
  }
  return false;
}

export function realUserSystemctlBlocked(ctx: SystemctlContext): string | null {
  if (isTargetingRealUser(ctx.env, ctx.passwdHome) && shouldSkipSystemctl(ctx)) {
    return "refusing to modify or remove real user systemd units while systemctl is skipped";
  }
  return null;
}

export function assertSafeInstallationBoundary(opts: { requireSystemctlForRealUser?: boolean } = {}): void {
  const ctx = currentContext();
  const boundary = installationBoundaryViolation({ env: ctx.env, passwdHome: ctx.passwdHome });
  if (boundary) {
    throw new Error(boundary);
  }
  if (opts.requireSystemctlForRealUser) {
    const blocked = realUserSystemctlBlocked(ctx);
    if (blocked) {
      throw new Error(blocked);
    }
  }
}

function currentContext(): SystemctlContext {
  return {
    env: process.env,
    systemctlPath: Bun.which("systemctl", { PATH: process.env.PATH ?? "" }),
    passwdHome: readPasswdHomedir(),
  };
}

export function systemctlSkipped(): boolean {
  return shouldSkipSystemctl(currentContext());
}

export async function runSystemctl(args: string[]): Promise<number> {
  if (systemctlSkipped()) return 0;
  return Bun.spawn(["systemctl", "--user", ...args], {
    env: process.env,
    stdout: "inherit",
    stderr: "inherit",
  }).exited;
}

export async function checkedSystemctl(args: string[]): Promise<void> {
  const cmd = ["systemctl", "--user", ...args];
  const code = await runSystemctl(args);
  if (code !== 0) {
    throw new Error(
      `${cmd.join(" ")} failed (exit ${code}); check the user session bus and journalctl --user -u omastoic.service, then retry setup`,
    );
  }
}

export function querySystemctl(args: string[]): SystemctlQueryResult {
  if (systemctlSkipped()) {
    return { skipped: true, exitCode: 3, stdout: "" };
  }
  const proc = Bun.spawnSync(["systemctl", "--user", ...args], {
    env: process.env,
    stdout: "pipe",
    stderr: "ignore",
  });
  return {
    skipped: false,
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
  };
}

export function isUnitActive(unit: string): boolean {
  const result = querySystemctl(["is-active", "--quiet", unit]);
  return !result.skipped && result.exitCode === 0;
}

export function isUnitEnabled(unit: string): boolean {
  const result = querySystemctl(["is-enabled", "--quiet", unit]);
  return !result.skipped && result.exitCode === 0;
}
