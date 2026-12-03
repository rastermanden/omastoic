import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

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

function canonicalPath(inputPath: string): string {
  const abs = resolve(inputPath);
  const parts = abs.split("/").filter(Boolean);
  let current = "/";
  let hops = 0;
  let i = 0;
  while (i < parts.length) {
    const segment = parts[i]!;
    if (segment === ".") {
      i++;
      continue;
    }
    if (segment === "..") {
      current = dirname(current);
      i++;
      continue;
    }
    const next = join(current, segment);
    let stat;
    try {
      stat = lstatSync(next);
    } catch {
      current = next;
      i++;
      continue;
    }
    if (stat.isSymbolicLink() && hops < MAX_SYMLINK_HOPS) {
      hops++;
      let target: string;
      try {
        target = readlinkSync(next);
      } catch {
        current = next;
        i++;
        continue;
      }
      const targetParts = target.split("/").filter(Boolean);
      const remaining = parts.slice(i + 1);
      if (isAbsolute(target)) {
        current = "/";
      }
      parts.splice(0, parts.length, ...targetParts, ...remaining);
      i = 0;
      continue;
    }
    current = next;
    i++;
  }
  return current;
}

export function isPathInside(candidate: string, parent: string): boolean {
  const c = canonicalPath(candidate);
  const p = canonicalPath(parent);
  return c === p || c.startsWith(p === "/" ? "/" : `${p}/`);
}

function isTempPath(path: string, env: Record<string, string | undefined>, passwdHome: string | null): boolean {
  const roots = ["/tmp", "/var/tmp"];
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

export function systemdDirEscapesRealUser(
  envConfig: string | undefined,
  passwdHome: string | null,
  envHome?: string,
): boolean {
  const trimmed = envConfig?.trim();
  if (!trimmed || !passwdHome) return false;
  const realConfig = join(passwdHome, ".config");
  const sameHome = !envHome?.trim() || canonicalPath(envHome.trim()) === canonicalPath(passwdHome);
  if (sameHome && canonicalPath(trimmed) === canonicalPath(realConfig)) return false;
  const realSystemd = join(realConfig, "systemd");
  for (const probe of [
    join(trimmed, "systemd"),
    join(trimmed, "systemd/user"),
    join(trimmed, "systemd/user/omastoic.service"),
  ]) {
    let present = existsSync(probe);
    if (!present) {
      try {
        lstatSync(probe);
        present = true;
      } catch {
        present = false;
      }
    }
    if (present && isPathInside(probe, realSystemd)) return true;
  }
  return false;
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
  const envConfig = ctx.env.XDG_CONFIG_HOME?.trim();
  const effectiveConfig = envConfig || join(envHome, ".config");
  if (envConfig && isTempPath(envConfig, ctx.env, ctx.passwdHome) && (!ctx.passwdHome || !isPathInside(envConfig, ctx.passwdHome))) {
    return true;
  }
  if (systemdDirEscapesRealUser(effectiveConfig, ctx.passwdHome, envHome)) {
    return true;
  }
  const envRuntime = ctx.env.XDG_RUNTIME_DIR?.trim();
  if (envRuntime) {
    if (isTempPath(envRuntime, ctx.env, ctx.passwdHome)) {
      return true;
    }
    const busPath = dbusUnixPath(ctx.env.DBUS_SESSION_BUS_ADDRESS);
    if (busPath && !isPathInside(busPath, envRuntime) && isPathInside(busPath, "/run/user")) {
      return true;
    }
  }
  return false;
}

function currentContext(): SystemctlContext {
  return {
    env: process.env,
    systemctlPath: Bun.which("systemctl"),
    passwdHome: readPasswdHomedir(),
  };
}

export function systemctlSkipped(): boolean {
  return shouldSkipSystemctl(currentContext());
}

export async function runSystemctl(args: string[]): Promise<number> {
  if (systemctlSkipped()) return 0;
  return Bun.spawn(["systemctl", "--user", ...args], {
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
