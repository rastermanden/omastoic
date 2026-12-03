import { expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SYSTEMCTL_GUARD_EXIT, writeSystemctlGuard } from "../scripts/isolated-env.ts";
import {
  canonicalPath,
  installationBoundaryViolation,
  readPasswdHomedir,
  realUserSystemctlBlocked,
  shouldSkipSystemctl,
  systemdDirEscapesRealUser,
} from "../src/systemctl.ts";
import { root, sandbox } from "./sandbox.ts";

const FAKE_RUNTIME_DIR = "/run/user/999999/omastoic-nonexistent";
const FAKE_REAL_BUS = `unix:path=${FAKE_RUNTIME_DIR}/bus`;
const BWRAP_WORK = "/tmp/omastoic-work";
const BWRAP_SRC = "/tmp/omastoic-src";
const BWRAP_BUN = "/tmp/omastoic-bun";

function probeBwrap(): boolean {
  if (!Bun.which("bwrap")) return false;
  const uid = process.getuid?.();
  if (uid == null) return false;
  const res = Bun.spawnSync(
    ["bwrap", "--ro-bind", "/", "/", "--tmpfs", "/tmp", "--tmpfs", `/run/user/${uid}`, "--clearenv", "--setenv", "PATH", "/usr/bin:/bin", "/bin/true"],
    { stdout: "ignore", stderr: "ignore" },
  );
  return res.exitCode === 0;
}

const HAS_BWRAP = probeBwrap();

function writeFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function writeStub(binDir: string, name: string, body: string): void {
  const path = join(binDir, name);
  writeFile(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`);
  chmodSync(path, 0o755);
}

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function seedRealInstallation(realHome: string, opts: { withConfigRoot?: boolean; configDir?: string; recordedConfigDir?: string } = {}) {
  const configDir = opts.configDir ?? join(realHome, ".config");
  const stateDir = join(realHome, ".local/state/omastoic");
  const dataDir = join(realHome, ".local/share");
  const unitDir = join(configDir, "systemd/user");
  const unitFile = join(unitDir, "omastoic.service");
  const pruneUnitFile = join(unitDir, "omastoic-prune.service");
  const prunePathFile = join(unitDir, "omastoic-prune.path");
  const launcher = join(realHome, ".local/bin/omastoic");
  const launcherTarget = join(realHome, "installed-plugin/bin/omastoic");
  const pruneLib = join(realHome, ".local/lib/omastoic/prune.sh");
  const bashCompletion = join(dataDir, "bash-completion/completions/omastoic");

  const unitBody = `[Unit]\nDescription=Real user omastoic service\n\n[Service]\nExecStart=${launcher} daemon\n`;
  const pruneUnitBody = `[Unit]\nDescription=Real prune service\n\n[Service]\nExecStart=${pruneLib}\n`;
  const prunePathBody = `[Unit]\nDescription=Real prune path\n\n[Path]\nPathChanged=${join(configDir, "omarchy/plugins")}\nUnit=omastoic-prune.service\n`;
  const pruneScriptBody = "#!/usr/bin/env bash\nexit 0\n";
  const completionBody = "# real completion\n";

  writeFile(unitFile, unitBody);
  writeFile(pruneUnitFile, pruneUnitBody);
  writeFile(prunePathFile, prunePathBody);
  writeFile(launcherTarget, "#!/usr/bin/env bash\nexit 0\n");
  mkdirSync(dirname(launcher), { recursive: true });
  symlinkSync(launcherTarget, launcher);
  writeFile(pruneLib, pruneScriptBody);
  writeFile(bashCompletion, completionBody);
  writeFile(join(configDir, "omarchy/plugins/io.github.rastermanden.omastoic/manifest.json"), '{"id":"io.github.rastermanden.omastoic"}\n');
  writeFile(join(configDir, "omarchy/shell.json"), '{"plugins":[{"id":"io.github.rastermanden.omastoic","enabled":true}]}\n');
  writeFile(join(realHome, "toggle"), "on\n");

  writeFile(join(stateDir, "owned/unit"), `${sha256(unitBody)}\n`);
  writeFile(join(stateDir, "owned/prune-unit"), `${sha256(pruneUnitBody)}\n`);
  writeFile(join(stateDir, "owned/prune-path"), `${sha256(prunePathBody)}\n`);
  writeFile(join(stateDir, "owned/prune-script"), `${sha256(pruneScriptBody)}\n`);
  writeFile(join(stateDir, "owned/bash"), `${sha256(completionBody)}\n`);
  writeFile(join(stateDir, "launcher.target"), launcherTarget);
  writeFile(join(stateDir, "installed"), '{"root":"/real/plugin","fingerprint":"real"}\n');
  if (opts.withConfigRoot !== false) {
    writeFile(join(stateDir, "config.root"), `${opts.recordedConfigDir ?? configDir}\n`);
  }

  return {
    configDir,
    stateDir,
    dataDir,
    unitFile,
    pruneUnitFile,
    prunePathFile,
    launcher,
    launcherTarget,
    pruneLib,
    bashCompletion,
    unitBody,
    prunePathBody,
    assertIntact() {
      expect(existsSync(unitFile)).toBe(true);
      expect(readFileSync(unitFile, "utf8")).toBe(unitBody);
      expect(existsSync(pruneUnitFile)).toBe(true);
      expect(existsSync(prunePathFile)).toBe(true);
      expect(readFileSync(prunePathFile, "utf8")).toBe(prunePathBody);
      expect(lstatSync(launcher).isSymbolicLink()).toBe(true);
      expect(readlinkSync(launcher)).toBe(launcherTarget);
      expect(existsSync(pruneLib)).toBe(true);
      expect(existsSync(bashCompletion)).toBe(true);
      expect(existsSync(join(stateDir, "owned/unit"))).toBe(true);
      expect(existsSync(join(stateDir, "installed"))).toBe(true);
      expect(existsSync(join(realHome, "toggle"))).toBe(true);
    },
  };
}

function runInBwrap(opts: {
  scratch: string;
  simHome: string;
  hostPasswdHome: string;
  command: string[];
  env: Record<string, string>;
  roBinds?: Array<[string, string]>;
}) {
  const uid = process.getuid!();
  // Bind simHome onto hostPasswdHome BEFORE binding scratch/src/bun under /tmp
  // so host TMPDIR or ~/.bun/bin/bun living under hostPasswdHome is never shadowed.
  const args = [
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    "--tmpfs", "/dev/shm",
    "--tmpfs", `/run/user/${uid}`,
    "--bind", opts.simHome, opts.hostPasswdHome,
    "--bind", opts.scratch, BWRAP_WORK,
    "--ro-bind", root, BWRAP_SRC,
    "--ro-bind", realpathSync(process.execPath), BWRAP_BUN,
  ];
  for (const [src, dst] of opts.roBinds ?? []) {
    args.push("--ro-bind", src, dst);
  }
  args.push("--clearenv");
  for (const [k, v] of Object.entries(opts.env)) {
    args.push("--setenv", k, v);
  }
  args.push(...opts.command);
  const proc = Bun.spawnSync(["bwrap", ...args], { stdout: "pipe", stderr: "pipe" });
  return {
    code: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function makeStubBin(binDir: string, mode: "guard" | "mock" | "none" = "guard") {
  mkdirSync(binDir, { recursive: true });
  writeStub(binDir, "omarchy-toggle-enabled", '[[ -f "$HOME/toggle" ]]');
  writeStub(binDir, "omarchy-toggle", 'if [[ ${2:-} == on ]]; then touch "$HOME/toggle"; else rm -f "$HOME/toggle"; fi');
  writeStub(binDir, "omarchy", "exit 0");
  writeStub(binDir, "omarchy-shell", "echo ok");
  writeStub(binDir, "omarchy-notification-send", "exit 0");
  writeStub(binDir, "omarchy-launch-screensaver", "exit 0");
  writeStub(binDir, "ttfx", "exit 0");
  writeStub(binDir, "hyprctl", 'echo "[]"');
  if (mode === "guard") {
    writeSystemctlGuard(binDir);
  } else if (mode === "mock") {
    writeStub(
      binDir,
      "systemctl",
      `echo "$*" >> "$HOME/systemctl.log"
unit=\${!#}
if [[ " $* " == *" is-active "* ]]; then
  [[ -f "$HOME/$unit.active" ]] && { [[ " $* " == *" --quiet "* ]] || echo "active"; exit 0; }
  [[ " $* " == *" --quiet "* ]] || echo "inactive"
  exit 3
fi
if [[ " $* " == *" is-enabled "* ]]; then
  [[ -f "$HOME/$unit.enabled" ]] && { [[ " $* " == *" --quiet "* ]] || echo "enabled"; exit 0; }
  [[ " $* " == *" --quiet "* ]] || echo "disabled"
  exit 1
fi
if [[ " $* " == *" disable "* || " $* " == *" stop "* ]]; then rm -f "$HOME/$unit.active"; fi
if [[ " $* " == *" disable "* ]]; then rm -f "$HOME/$unit.enabled"; fi
if [[ " $* " == *" enable "* ]]; then touch "$HOME/$unit.enabled"; fi
if [[ " $* " == *" --now "* && " $* " == *" enable "* || " $* " == *" restart "* || " $* " == *" start "* ]]; then touch "$HOME/$unit.active"; fi
exit 0`,
    );
  }
}

test("MUST-FIX 1 & 2 (unit): installationBoundaryViolation covers symlink escapes, external/cache/mismatched XDG_CONFIG_HOME, and state-only splits", () => {
  const scratch = mkdtempSync(join(tmpdir(), "omastoic-boundary-unit-"));
  try {
    const realHome = join(scratch, "real-home");
    seedRealInstallation(realHome, { withConfigRoot: true });

    // Default real installation: allowed.
    expect(
      installationBoundaryViolation({
        env: {
          HOME: realHome,
          XDG_CONFIG_HOME: join(realHome, ".config"),
          XDG_STATE_HOME: join(realHome, ".local/state"),
          XDG_DATA_HOME: join(realHome, ".local/share"),
        },
        passwdHome: realHome,
      }),
    ).toBeNull();

    // Symlinked systemd dir: refused.
    const symlinkCfg = join(scratch, "symlink-cfg");
    mkdirSync(symlinkCfg, { recursive: true });
    symlinkSync(join(realHome, ".config/systemd"), join(symlinkCfg, "systemd"));
    expect(
      installationBoundaryViolation({
        env: {
          HOME: realHome,
          XDG_CONFIG_HOME: symlinkCfg,
          XDG_STATE_HOME: join(realHome, ".local/state"),
          XDG_DATA_HOME: join(realHome, ".local/share"),
        },
        passwdHome: realHome,
      }),
    ).toContain("refusing");

    // Counterexamples with real HOME and NO systemd symlink: all refused.
    for (const badConfig of [
      join(realHome, "temp-shell/.config"),
      join(realHome, ".cache/temp-shell/.config"),
      "/dev/shm/omastoic-nonexistent",
      `${FAKE_RUNTIME_DIR}/temp-config`,
      "/tmp/omastoic-nonexistent",
    ]) {
      expect(
        installationBoundaryViolation({
          env: {
            HOME: realHome,
            XDG_CONFIG_HOME: badConfig,
            XDG_STATE_HOME: join(realHome, ".local/state"),
            XDG_DATA_HOME: join(realHome, ".local/share"),
          },
          passwdHome: realHome,
        }),
        badConfig,
      ).toContain("refusing");
    }

    // State-only split (isolated HOME with real XDG_STATE_HOME): refused.
    expect(
      installationBoundaryViolation({
        env: {
          HOME: join(scratch, "isolated-home"),
          XDG_STATE_HOME: join(realHome, ".local/state"),
        },
        passwdHome: realHome,
      }),
    ).toContain("refusing");

    // Custom non-temp XDG_CONFIG_HOME owned by that same installation: allowed.
    const customHome = join(scratch, "custom-user");
    const customCfg = join(customHome, ".xdg/config");
    seedRealInstallation(customHome, { withConfigRoot: true, configDir: customCfg });
    expect(
      installationBoundaryViolation({
        env: {
          HOME: customHome,
          XDG_CONFIG_HOME: customCfg,
          XDG_STATE_HOME: join(customHome, ".local/state"),
          XDG_DATA_HOME: join(customHome, ".local/share"),
        },
        passwdHome: customHome,
      }),
    ).toBeNull();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test.skipIf(!HAS_BWRAP)("MUST-FIX 1 & 2 (bwrap): CLI refuses setup, uninstall, off, and on for symlinked systemd and counterexample split envs", () => {
  const hostPasswdHome = readPasswdHomedir()!;
  const scratch = mkdtempSync(join(tmpdir(), "omastoic-mf1-"));
  try {
    const simHome = join(scratch, "sim-home");
    const stubBin = join(scratch, "stubs");
    const guardLog = join(scratch, "guard.log");
    const runtimeDir = join(scratch, "runtime");
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    makeStubBin(stubBin, "guard");

    const realInstall = seedRealInstallation(simHome, {
      withConfigRoot: true,
      recordedConfigDir: join(hostPasswdHome, ".config"),
    });

    const tempShellConfig = join(scratch, "temp-shell-config");
    mkdirSync(tempShellConfig, { recursive: true });
    symlinkSync(join(hostPasswdHome, ".config/systemd"), join(tempShellConfig, "systemd"));

    const scenarios: Array<{ label: string; env: Record<string, string> }> = [
      {
        label: "symlinked systemd dir",
        env: {
          HOME: hostPasswdHome,
          XDG_CONFIG_HOME: `${BWRAP_WORK}/temp-shell-config`,
          XDG_STATE_HOME: join(hostPasswdHome, ".local/state"),
          XDG_DATA_HOME: join(hostPasswdHome, ".local/share"),
          XDG_CACHE_HOME: join(hostPasswdHome, ".cache"),
          XDG_RUNTIME_DIR: `${BWRAP_WORK}/runtime`,
        },
      },
      {
        label: "XDG_CONFIG_HOME under $HOME",
        env: {
          HOME: hostPasswdHome,
          XDG_CONFIG_HOME: join(hostPasswdHome, "temp-shell/.config"),
          XDG_STATE_HOME: join(hostPasswdHome, ".local/state"),
          XDG_DATA_HOME: join(hostPasswdHome, ".local/share"),
          XDG_CACHE_HOME: join(hostPasswdHome, ".cache"),
          XDG_RUNTIME_DIR: `${BWRAP_WORK}/runtime`,
        },
      },
      {
        label: "XDG_CONFIG_HOME under /dev/shm",
        env: {
          HOME: hostPasswdHome,
          XDG_CONFIG_HOME: "/dev/shm/omastoic-temp-cfg",
          XDG_STATE_HOME: join(hostPasswdHome, ".local/state"),
          XDG_DATA_HOME: join(hostPasswdHome, ".local/share"),
          XDG_CACHE_HOME: join(hostPasswdHome, ".cache"),
          XDG_RUNTIME_DIR: `${BWRAP_WORK}/runtime`,
        },
      },
      {
        label: "state-only split",
        env: {
          HOME: `${BWRAP_WORK}/isolated-home`,
          XDG_STATE_HOME: join(hostPasswdHome, ".local/state"),
          XDG_DATA_HOME: `${BWRAP_WORK}/isolated-home/.local/share`,
          XDG_CACHE_HOME: `${BWRAP_WORK}/isolated-home/.cache`,
          XDG_RUNTIME_DIR: `${BWRAP_WORK}/runtime`,
        },
      },
    ];

    for (const scenario of scenarios) {
      for (const cliArgs of [
        ["setup", "--on-first", "--quiet"],
        ["uninstall"],
        ["off"],
        ["on"],
      ]) {
        writeFile(guardLog, "");
        const res = runInBwrap({
          scratch,
          simHome,
          hostPasswdHome,
          command: [BWRAP_BUN, `${BWRAP_SRC}/src/cli.ts`, ...cliArgs],
          env: {
            ...scenario.env,
            OMASTOIC_SYSTEMCTL_GUARD_LOG: `${BWRAP_WORK}/guard.log`,
            PATH: `${BWRAP_WORK}/stubs:/usr/bin:/bin`,
          },
        });
        expect(res.code, `${scenario.label} / ${cliArgs.join(" ")} should refuse: ${res.stdout}\n${res.stderr}`).not.toBe(0);
        expect(res.stderr, `${scenario.label} / ${cliArgs.join(" ")} stderr`).toContain("refusing");
        realInstall.assertIntact();
        expect(readFileSync(guardLog, "utf8"), `${scenario.label} must not invoke systemctl`).toBe("");
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("MUST-FIX 2: prune.sh refuses counterexample XDG_CONFIG_HOME paths (under $HOME, /dev/shm, /run/user, ~/.cache) and state-only split without touching real files", async () => {
  const s = sandbox();
  try {
    const guardBin = join(s.home, "guard-bin");
    const guardLog = join(s.home, "guard.log");
    makeStubBin(guardBin, "guard");

    for (const withConfigRoot of [true, false]) {
      const subHome = join(s.home, withConfigRoot ? "real-with-root" : "real-legacy");
      const subPrune = join(s.home, withConfigRoot ? "prune-with-root.sh" : "prune-legacy.sh");
      writeFileSync(
        subPrune,
        readFileSync(join(root, "scripts/prune.sh"), "utf8").replace(
          /passwd_home\(\) \{[\s\S]*?\n\}/,
          `passwd_home() { printf '%s' ${JSON.stringify(subHome)}; }`,
        ),
      );
      const install = seedRealInstallation(subHome, { withConfigRoot });

      const cases: Array<{ label: string; env: Record<string, string> }> = [
        {
          label: `under-$HOME (config.root=${withConfigRoot})`,
          env: {
            HOME: subHome,
            XDG_CONFIG_HOME: join(subHome, "temp-shell/.config"),
            XDG_STATE_HOME: join(subHome, ".local/state"),
            XDG_DATA_HOME: join(subHome, ".local/share"),
          },
        },
        {
          label: `under-~/.cache (config.root=${withConfigRoot})`,
          env: {
            HOME: subHome,
            XDG_CONFIG_HOME: join(subHome, ".cache/temp-shell/.config"),
            XDG_STATE_HOME: join(subHome, ".local/state"),
            XDG_DATA_HOME: join(subHome, ".local/share"),
          },
        },
        {
          label: `under-/dev/shm (config.root=${withConfigRoot})`,
          env: {
            HOME: subHome,
            XDG_CONFIG_HOME: `/dev/shm/omastoic-nonexistent-${process.pid}`,
            XDG_STATE_HOME: join(subHome, ".local/state"),
            XDG_DATA_HOME: join(subHome, ".local/share"),
          },
        },
        {
          label: `under-/run/user (config.root=${withConfigRoot})`,
          env: {
            HOME: subHome,
            XDG_CONFIG_HOME: `${FAKE_RUNTIME_DIR}/temp-config`,
            XDG_STATE_HOME: join(subHome, ".local/state"),
            XDG_DATA_HOME: join(subHome, ".local/share"),
          },
        },
        {
          label: `state-only-split (config.root=${withConfigRoot})`,
          env: {
            HOME: join(s.home, "isolated-temp-home"),
            XDG_CONFIG_HOME: "",
            XDG_STATE_HOME: join(subHome, ".local/state"),
            XDG_DATA_HOME: join(subHome, ".local/share"),
          },
        },
      ];

      for (const c of cases) {
        writeFile(guardLog, "");
        const res = await s.exec(["bash", subPrune], {
          ...c.env,
          XDG_RUNTIME_DIR: s.env.XDG_RUNTIME_DIR,
          OMASTOIC_NO_SYSTEMCTL: "",
          OMASTOIC_SYSTEMCTL_GUARD_LOG: guardLog,
          PATH: `${guardBin}:/usr/bin:/bin`,
        });
        expect(res.code, `${c.label} must refuse non-zero: ${res.stdout}\n${res.stderr}`).not.toBe(0);
        expect(res.stderr, `${c.label} stderr`).toContain("refusing");
        expect(readFileSync(guardLog, "utf8"), `${c.label} must not call systemctl`).toBe("");
        install.assertIntact();
      }
    }
  } finally {
    s.cleanup();
  }
}, 20000);

test("MUST-FIX 3: prune.sh and CLI uninstall/off refuse and retain real unit files/records when systemctl is skipped for real config", async () => {
  // Pure unit proof (runs on CI and locally without bwrap).
  expect(
    realUserSystemctlBlocked({
      env: {
        HOME: "/home/user",
        XDG_CONFIG_HOME: "/home/user/.config",
        XDG_STATE_HOME: "/home/user/.local/state",
        XDG_RUNTIME_DIR: "/tmp/temp-runtime",
      },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toContain("refusing");
  expect(
    realUserSystemctlBlocked({
      env: {
        HOME: "/home/user",
        XDG_CONFIG_HOME: "/home/user/.config",
        XDG_RUNTIME_DIR: FAKE_RUNTIME_DIR,
        OMASTOIC_NO_SYSTEMCTL: "1",
      },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toContain("refusing");
  // Isolated sandbox with OMASTOIC_NO_SYSTEMCTL=1 is NOT targeting real user -> allowed.
  expect(
    realUserSystemctlBlocked({
      env: {
        HOME: "/tmp/omastoic-sandbox",
        XDG_CONFIG_HOME: "/tmp/omastoic-sandbox/.config",
        XDG_STATE_HOME: "/tmp/omastoic-sandbox/.state",
        OMASTOIC_NO_SYSTEMCTL: "1",
      },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBeNull();

  // 1. prune.sh targeting real config with OMASTOIC_NO_SYSTEMCTL=1 refuses non-zero and retains units/state.
  const s = sandbox();
  try {
    const realHome = join(s.home, "real-user-mf3");
    const install = seedRealInstallation(realHome, { withConfigRoot: true });
    writeFile(join(realHome, ".config/omarchy/shell.json"), '{"plugins":[]}\n');
    rmSync(join(realHome, ".config/omarchy/plugins/io.github.rastermanden.omastoic"), { recursive: true, force: true });

    const guardBin = join(s.home, "guard-bin-mf3");
    const guardLog = join(s.home, "guard-mf3.log");
    makeStubBin(guardBin, "guard");

    const pruneCopy = join(s.home, "prune-mf3.sh");
    writeFileSync(
      pruneCopy,
      readFileSync(join(root, "scripts/prune.sh"), "utf8").replace(
        /passwd_home\(\) \{[\s\S]*?\n\}/,
        `passwd_home() { printf '%s' ${JSON.stringify(realHome)}; }`,
      ),
    );

    writeFile(guardLog, "");
    const pruneNoSys = await s.exec(["bash", pruneCopy], {
      HOME: realHome,
      XDG_CONFIG_HOME: join(realHome, ".config"),
      XDG_STATE_HOME: join(realHome, ".local/state"),
      XDG_DATA_HOME: join(realHome, ".local/share"),
      XDG_RUNTIME_DIR: s.env.XDG_RUNTIME_DIR,
      OMASTOIC_NO_SYSTEMCTL: "1",
      OMASTOIC_SYSTEMCTL_GUARD_LOG: guardLog,
      PATH: `${guardBin}:/usr/bin:/bin`,
    });
    expect(pruneNoSys.code, `prune.sh with OMASTOIC_NO_SYSTEMCTL=1 must fail closed: ${pruneNoSys.stderr}`).not.toBe(0);
    expect(pruneNoSys.stderr).toContain("refusing");
    expect(readFileSync(guardLog, "utf8")).toBe("");
    install.assertIntact();
  } finally {
    s.cleanup();
  }

  // 2. Non-bwrap CLI uninstall/off refusal coverage using sandbox + refusing systemctl shim
  // so uninstall/off retention guarantees are always verified even on hosts without bwrap.
  const cliSandbox = sandbox();
  try {
    expect((await cliSandbox.cli(["setup", "--on-first", "--quiet"])).code).toBe(0);
    const unitPath = join(cliSandbox.config, "systemd/user/omastoic.service");
    const unitBefore = readFileSync(unitPath, "utf8");
    const guardBin = join(cliSandbox.home, "guard-cli-mf3");
    const guardLog = join(cliSandbox.home, "guard-cli-mf3.log");
    writeSystemctlGuard(guardBin);
    writeFile(guardLog, "");
    rmSync(join(cliSandbox.bin, "systemctl"), { force: true });

    for (const cmd of [["off"], ["uninstall"]]) {
      const res = await cliSandbox.cli(cmd, {
        PATH: `${guardBin}:${cliSandbox.env.PATH}`,
        OMASTOIC_NO_SYSTEMCTL: "",
        OMASTOIC_SYSTEMCTL_GUARD_LOG: guardLog,
      });
      expect(res.code, `cli ${cmd.join(" ")} with refusing shim must fail closed: ${res.stderr}`).not.toBe(0);
      expect(res.stderr).toContain("refusing systemctl");
      expect(existsSync(unitPath)).toBe(true);
      expect(readFileSync(unitPath, "utf8")).toBe(unitBefore);
      expect(existsSync(join(cliSandbox.state, "owned/unit"))).toBe(true);
    }
    expect(readFileSync(guardLog, "utf8")).toContain("disable --now omastoic.service");
  } finally {
    cliSandbox.cleanup();
  }
}, 25000);

test.skipIf(!HAS_BWRAP)("MUST-FIX 3 (bwrap): CLI uninstall/off and prune.sh refuse with real /usr/bin/systemctl when systemctl is skipped for real config", () => {
  const hostPasswdHome = readPasswdHomedir()!;
  const scratch = mkdtempSync(join(tmpdir(), "omastoic-mf3-bwrap-"));
  try {
    const simHome = join(scratch, "sim-home");
    const stubBin = join(scratch, "stubs");
    const runtimeDir = join(scratch, "temp-runtime");
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    makeStubBin(stubBin, "none");

    const install = seedRealInstallation(simHome, {
      withConfigRoot: true,
      recordedConfigDir: join(hostPasswdHome, ".config"),
    });
    writeFile(join(simHome, ".config/omarchy/shell.json"), '{"plugins":[]}\n');
    rmSync(join(simHome, ".config/omarchy/plugins/io.github.rastermanden.omastoic"), { recursive: true, force: true });

    for (const [label, extraEnv] of [
      ["temp XDG_RUNTIME_DIR", { XDG_RUNTIME_DIR: `${BWRAP_WORK}/temp-runtime`, OMASTOIC_NO_SYSTEMCTL: "", NODE_ENV: "", BUN_ENV: "" }],
      ["NODE_ENV=test", { XDG_RUNTIME_DIR: FAKE_RUNTIME_DIR, OMASTOIC_NO_SYSTEMCTL: "", NODE_ENV: "test", BUN_ENV: "" }],
      ["OMASTOIC_NO_SYSTEMCTL=1", { XDG_RUNTIME_DIR: FAKE_RUNTIME_DIR, OMASTOIC_NO_SYSTEMCTL: "1", NODE_ENV: "", BUN_ENV: "" }],
      ["unset XDG_RUNTIME_DIR + /run/user bus", { XDG_RUNTIME_DIR: "", DBUS_SESSION_BUS_ADDRESS: FAKE_REAL_BUS, OMASTOIC_NO_SYSTEMCTL: "", NODE_ENV: "", BUN_ENV: "" }],
    ] as const) {
      for (const cmd of [
        [BWRAP_BUN, `${BWRAP_SRC}/src/cli.ts`, "uninstall"],
        [BWRAP_BUN, `${BWRAP_SRC}/src/cli.ts`, "off"],
        ["bash", `${BWRAP_SRC}/scripts/prune.sh`],
      ]) {
        const res = runInBwrap({
          scratch,
          simHome,
          hostPasswdHome,
          command: cmd,
          env: {
            HOME: hostPasswdHome,
            XDG_CONFIG_HOME: join(hostPasswdHome, ".config"),
            XDG_STATE_HOME: join(hostPasswdHome, ".local/state"),
            XDG_DATA_HOME: join(hostPasswdHome, ".local/share"),
            XDG_CACHE_HOME: join(hostPasswdHome, ".cache"),
            PATH: `${BWRAP_WORK}/stubs:/usr/bin:/bin`,
            ...extraEnv,
          },
        });
        expect(res.code, `${cmd.join(" ")} (${label}) must refuse: ${res.stdout}\n${res.stderr}`).not.toBe(0);
        expect(res.stderr, `${cmd.join(" ")} (${label}) stderr`).toContain("refusing");
        install.assertIntact();
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 25000);

test.skipIf(!HAS_BWRAP || !existsSync("/usr/bin/systemctl"))("Production behavior preserved: default HOME+XDG, owned custom non-temp XDG_CONFIG_HOME, and dbus-run-session work cleanly through real /usr/bin/systemctl path (bwrap)", () => {
  const hostPasswdHome = readPasswdHomedir()!;
  for (const mode of ["default", "custom-xdg"] as const) {
    const scratch = mkdtempSync(join(tmpdir(), `omastoic-prod-${mode}-`));
    try {
      const simHome = join(scratch, "sim-home");
      const stubBin = join(scratch, "stubs");
      const mockBinDir = join(scratch, "mock-sys");
      makeStubBin(stubBin, "none");
      makeStubBin(mockBinDir, "mock");
      // Bind the recording mock directly over /usr/bin/systemctl so isSystemBinaryPath()
      // returns true and the full shouldSkipSystemctl() system-binary guard runs.
      const roBinds: Array<[string, string]> = [[join(mockBinDir, "systemctl"), "/usr/bin/systemctl"]];

      const relConfig = mode === "default" ? ".config" : ".xdg/config";
      const cfgDir = join(hostPasswdHome, relConfig);
      writeFile(join(simHome, relConfig, "omarchy/plugins/io.github.rastermanden.omastoic/manifest.json"), '{"id":"io.github.rastermanden.omastoic"}\n');
      writeFile(join(simHome, relConfig, "omarchy/shell.json"), '{"plugins":[{"id":"io.github.rastermanden.omastoic","enabled":true}]}\n');
      writeFile(join(simHome, "host/logo.txt"), "DEFAULT LOGO\n");

      const env: Record<string, string> = {
        HOME: hostPasswdHome,
        XDG_CONFIG_HOME: cfgDir,
        XDG_STATE_HOME: join(hostPasswdHome, ".local/state"),
        XDG_DATA_HOME: join(hostPasswdHome, ".local/share"),
        XDG_CACHE_HOME: join(hostPasswdHome, ".cache"),
        XDG_RUNTIME_DIR: FAKE_RUNTIME_DIR,
        DBUS_SESSION_BUS_ADDRESS: mode === "default" ? FAKE_REAL_BUS : "unix:path=/tmp/dbus-user-session",
        OMARCHY_PATH: join(hostPasswdHome, "host"),
        PATH: `${BWRAP_WORK}/stubs:/usr/bin:/bin`,
      };

      const setupRes = runInBwrap({
        scratch,
        simHome,
        hostPasswdHome,
        roBinds,
        command: [BWRAP_BUN, `${BWRAP_SRC}/src/cli.ts`, "setup", "--on-first", "--quiet"],
        env,
      });
      expect(setupRes.code, `${mode} setup failed: ${setupRes.stderr}`).toBe(0);
      expect(readFileSync(join(simHome, ".local/state/omastoic/config.root"), "utf8").trim()).toBe(canonicalPath(cfgDir));
      expect(existsSync(join(simHome, relConfig, "systemd/user/omastoic.service"))).toBe(true);
      expect(readFileSync(join(simHome, "systemctl.log"), "utf8")).toContain("enable --now omastoic.service");

      const offRes = runInBwrap({
        scratch,
        simHome,
        hostPasswdHome,
        roBinds,
        command: [BWRAP_BUN, `${BWRAP_SRC}/src/cli.ts`, "off"],
        env,
      });
      expect(offRes.code, `${mode} off failed: ${offRes.stderr}`).toBe(0);
      expect(readFileSync(join(simHome, "systemctl.log"), "utf8")).toContain("disable --now omastoic.service");

      const onRes = runInBwrap({
        scratch,
        simHome,
        hostPasswdHome,
        roBinds,
        command: [BWRAP_BUN, `${BWRAP_SRC}/src/cli.ts`, "on"],
        env,
      });
      expect(onRes.code, `${mode} on failed: ${onRes.stderr}`).toBe(0);

      const uninstallRes = runInBwrap({
        scratch,
        simHome,
        hostPasswdHome,
        roBinds,
        command: [BWRAP_BUN, `${BWRAP_SRC}/src/cli.ts`, "uninstall"],
        env,
      });
      expect(uninstallRes.code, `${mode} uninstall failed: ${uninstallRes.stderr}`).toBe(0);
      expect(existsSync(join(simHome, relConfig, "systemd/user/omastoic.service"))).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
});

test("SHOULD-FIX 2: unset XDG_RUNTIME_DIR with /run/user bus, /dev/shm temp path, per-file unit symlinks, and physical symlink/.. resolution", () => {
  // 1. Unset XDG_RUNTIME_DIR with a /run/user D-Bus address must skip real systemctl.
  expect(
    shouldSkipSystemctl({
      env: {
        HOME: "/home/user",
        XDG_CONFIG_HOME: "/home/user/.config",
        DBUS_SESSION_BUS_ADDRESS: FAKE_REAL_BUS,
      },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(true);

  // 2. /dev/shm in XDG_CONFIG_HOME or XDG_RUNTIME_DIR must skip real systemctl.
  expect(
    shouldSkipSystemctl({
      env: {
        HOME: "/home/user",
        XDG_CONFIG_HOME: "/dev/shm/omastoic-cfg",
        XDG_RUNTIME_DIR: FAKE_RUNTIME_DIR,
      },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(true);
  expect(
    shouldSkipSystemctl({
      env: {
        HOME: "/home/user",
        XDG_CONFIG_HOME: "/home/user/.config",
        XDG_RUNTIME_DIR: "/dev/shm/omastoic-rt",
      },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(true);

  const scratch = mkdtempSync(join(tmpdir(), "omastoic-sf2-"));
  try {
    const fakePasswdHome = join(scratch, "user-home");
    const realUnitDir = join(fakePasswdHome, ".config/systemd/user");
    mkdirSync(realUnitDir, { recursive: true });

    // 3. Per-file symlinks for omastoic.service, omastoic-prune.service, and omastoic-prune.path must be detected.
    for (const unitName of ["omastoic.service", "omastoic-prune.service", "omastoic-prune.path"]) {
      const cfg = join(fakePasswdHome, `per-file-${unitName}`);
      mkdirSync(join(cfg, "systemd/user"), { recursive: true });
      symlinkSync(join(realUnitDir, unitName), join(cfg, "systemd/user", unitName));
      expect(systemdDirEscapesRealUser(cfg, fakePasswdHome, fakePasswdHome), unitName).toBe(true);
    }

    // 4. Physical symlink/.. resolution: alt-parent/jump -> realHome/.config/systemd/user,
    // so alt-parent/jump/.. physically resolves to realHome/.config/systemd (not alt-parent).
    const linkParent = join(scratch, "alt-parent");
    mkdirSync(linkParent, { recursive: true });
    symlinkSync(realUnitDir, join(linkParent, "jump"));
    expect(canonicalPath(`${join(linkParent, "jump")}/..`)).toBe(canonicalPath(join(fakePasswdHome, ".config/systemd")));

    const cfgViaDotDot = join(fakePasswdHome, "dotdot-cfg");
    mkdirSync(cfgViaDotDot, { recursive: true });
    symlinkSync(`${join(linkParent, "jump")}/..`, join(cfgViaDotDot, "systemd"));
    expect(systemdDirEscapesRealUser(cfgViaDotDot, fakePasswdHome, fakePasswdHome)).toBe(true);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("SHOULD-FIX 1, 3 & NIT: package.json test script, bunfig preload, shared scripts/isolate-env.sh, and workflow unset vars", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  expect(pkg.scripts.test).toBe("bash tests/run");

  expect(existsSync(join(root, "bunfig.toml"))).toBe(true);
  expect(readFileSync(join(root, "bunfig.toml"), "utf8")).toContain("./tests/preload-isolation.ts");
  expect(existsSync(join(root, "tests/preload-isolation.ts"))).toBe(true);

  expect(existsSync(join(root, "scripts/isolate-env.sh"))).toBe(true);
  const helper = readFileSync(join(root, "scripts/isolate-env.sh"), "utf8");
  expect(helper).toContain("DISPLAY");
  expect(helper).toContain("WAYLAND_DISPLAY");
  expect(helper).toContain("DBUS_STARTER_ADDRESS");
  expect(helper).toContain("DBUS_STARTER_BUS_TYPE");
  expect(helper).toContain(`exit ${SYSTEMCTL_GUARD_EXIT}`);

  const runScript = readFileSync(join(root, "tests/run"), "utf8");
  const verifyScript = readFileSync(join(root, "scripts/verify.sh"), "utf8");
  expect(runScript).toContain("scripts/isolate-env.sh");
  expect(verifyScript).toContain("scripts/isolate-env.sh");

  const workflow = readFileSync(join(root, ".github/workflows/test.yml"), "utf8");
  expect(workflow).toContain("DBUS_STARTER_ADDRESS");
  expect(workflow).toContain("DBUS_STARTER_BUS_TYPE");
  expect(workflow).toContain("SYSTEMD_EXEC_PID");
  expect(workflow).toContain("NOTIFY_SOCKET");

  // Active test process itself must be isolated (either by tests/run or bunfig.toml preload).
  expect(process.env.OMASTOIC_TEST_ISOLATED).toBe("1");
  expect(process.env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
  expect(process.env.OMASTOIC_SYSTEMCTL_GUARD_DIR).toBeTruthy();
  expect(Bun.which("systemctl")).toBe(join(process.env.OMASTOIC_SYSTEMCTL_GUARD_DIR!, "systemctl"));

  const runScriptText = readFileSync(join(root, "tests/run"), "utf8");
  expect(runScriptText).toContain("process.execPath");
});

test.skipIf(!HAS_BWRAP)("NEW MUST-1 (bwrap): real HOME + all-split XDG under ~/temp-shell AND pre-setup default real evidence refuse without touching real install", () => {
  const hostPasswdHome = readPasswdHomedir()!;

  // (a) Real HOME + XDG_CONFIG_HOME/XDG_STATE_HOME/XDG_DATA_HOME all under ~/temp-shell against existing real install.
  const scratchA = mkdtempSync(join(tmpdir(), "omastoic-r2-m1a-"));
  try {
    const simHome = join(scratchA, "sim-home");
    const stubBin = join(scratchA, "stubs");
    const guardLog = join(scratchA, "guard.log");
    const runtimeDir = join(scratchA, "runtime");
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    makeStubBin(stubBin, "guard");

    const realInstall = seedRealInstallation(simHome, {
      withConfigRoot: true,
      recordedConfigDir: join(hostPasswdHome, ".config"),
    });
    writeFile(join(simHome, "temp-shell/.config/omarchy/shell.json"), '{"plugins":[]}\n');

    const splitEnv: Record<string, string> = {
      HOME: hostPasswdHome,
      XDG_CONFIG_HOME: join(hostPasswdHome, "temp-shell/.config"),
      XDG_STATE_HOME: join(hostPasswdHome, "temp-shell/.state"),
      XDG_DATA_HOME: join(hostPasswdHome, "temp-shell/.data"),
      XDG_CACHE_HOME: join(hostPasswdHome, "temp-shell/.cache"),
      XDG_RUNTIME_DIR: `${BWRAP_WORK}/runtime`,
      OMASTOIC_SYSTEMCTL_GUARD_LOG: `${BWRAP_WORK}/guard.log`,
      PATH: `${BWRAP_WORK}/stubs:/usr/bin:/bin`,
    };

    for (const cmd of [
      [BWRAP_BUN, `${BWRAP_SRC}/src/cli.ts`, "setup", "--on-first", "--quiet"],
      [BWRAP_BUN, `${BWRAP_SRC}/src/cli.ts`, "uninstall"],
      [BWRAP_BUN, `${BWRAP_SRC}/src/cli.ts`, "off"],
      ["bash", `${BWRAP_SRC}/scripts/prune.sh`],
    ]) {
      writeFile(guardLog, "");
      const res = runInBwrap({ scratch: scratchA, simHome, hostPasswdHome, command: cmd, env: splitEnv });
      expect(res.code, `all-split ${cmd.join(" ")} must refuse: ${res.stdout}\n${res.stderr}`).not.toBe(0);
      expect(res.stderr, `all-split ${cmd.join(" ")} stderr`).toContain("refusing");
      expect(readFileSync(guardLog, "utf8")).toBe("");
      realInstall.assertIntact();
    }
  } finally {
    rmSync(scratchA, { recursive: true, force: true });
  }

  // (b) Real HOME with default ~/.config/omarchy/plugins/... and shell.json (hasState === false)
  // must refuse `XDG_CONFIG_HOME=~/temp-shell/.config omastoic setup --on-first` and NOT write real config.root.
  const scratchB = mkdtempSync(join(tmpdir(), "omastoic-r2-m1b-"));
  try {
    const simHome = join(scratchB, "sim-home");
    const stubBin = join(scratchB, "stubs");
    const guardLog = join(scratchB, "guard.log");
    const runtimeDir = join(scratchB, "runtime");
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    makeStubBin(stubBin, "guard");

    writeFile(join(simHome, ".config/omarchy/plugins/io.github.rastermanden.omastoic/manifest.json"), '{"id":"io.github.rastermanden.omastoic"}\n');
    writeFile(join(simHome, ".config/omarchy/shell.json"), '{"plugins":[{"id":"io.github.rastermanden.omastoic","enabled":true}]}\n');
    writeFile(guardLog, "");

    const res = runInBwrap({
      scratch: scratchB,
      simHome,
      hostPasswdHome,
      command: [BWRAP_BUN, `${BWRAP_SRC}/src/cli.ts`, "setup", "--on-first", "--quiet"],
      env: {
        HOME: hostPasswdHome,
        XDG_CONFIG_HOME: join(hostPasswdHome, "temp-shell/.config"),
        XDG_STATE_HOME: join(hostPasswdHome, ".local/state"),
        XDG_DATA_HOME: join(hostPasswdHome, ".local/share"),
        XDG_CACHE_HOME: join(hostPasswdHome, ".cache"),
        XDG_RUNTIME_DIR: `${BWRAP_WORK}/runtime`,
        OMASTOIC_SYSTEMCTL_GUARD_LOG: `${BWRAP_WORK}/guard.log`,
        PATH: `${BWRAP_WORK}/stubs:/usr/bin:/bin`,
      },
    });
    expect(res.code, `pre-setup split must refuse: ${res.stdout}\n${res.stderr}`).not.toBe(0);
    expect(res.stderr).toContain("refusing");
    expect(readFileSync(guardLog, "utf8")).toBe("");
    expect(existsSync(join(simHome, ".local/state/omastoic/config.root"))).toBe(false);
    expect(existsSync(join(simHome, ".local/state/omastoic"))).toBe(false);
    expect(existsSync(join(simHome, ".local/bin/omastoic"))).toBe(false);
  } finally {
    rmSync(scratchB, { recursive: true, force: true });
  }
});

test.skipIf(!HAS_BWRAP)("NEW MUST-2 (bwrap): Stow-style ~/.config/systemd/user -> ~/dotfiles/systemd-user escape from isolated HOME is refused and dotfiles stay byte-identical", () => {
  const hostPasswdHome = readPasswdHomedir()!;
  const scratch = mkdtempSync(join(tmpdir(), "omastoic-r2-m2-"));
  try {
    const simHome = join(scratch, "sim-home");
    const stubBin = join(scratch, "stubs");
    const guardLog = join(scratch, "guard.log");
    const runtimeDir = join(scratch, "runtime");
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    makeStubBin(stubBin, "guard");

    const dotfilesSystemd = join(simHome, "dotfiles/systemd-user");
    const existingUnit = "[Unit]\nDescription=Stow-managed real service\n";
    writeFile(join(dotfilesSystemd, "omastoic.service"), existingUnit);
    mkdirSync(join(simHome, ".config/systemd"), { recursive: true });
    symlinkSync(join(hostPasswdHome, "dotfiles/systemd-user"), join(simHome, ".config/systemd/user"));

    // Isolated HOME whose .config/systemd/user symlinks to real ~/.config/systemd/user (which chains to ~/dotfiles/systemd-user).
    const isoHome = join(scratch, "iso");
    mkdirSync(join(isoHome, ".config/systemd"), { recursive: true });
    symlinkSync(join(hostPasswdHome, ".config/systemd/user"), join(isoHome, ".config/systemd/user"));
    writeFile(join(isoHome, ".config/omarchy/shell.json"), '{"plugins":[]}\n');

    const env: Record<string, string> = {
      HOME: `${BWRAP_WORK}/iso`,
      XDG_CONFIG_HOME: `${BWRAP_WORK}/iso/.config`,
      XDG_STATE_HOME: `${BWRAP_WORK}/iso/.state`,
      XDG_DATA_HOME: `${BWRAP_WORK}/iso/.data`,
      XDG_CACHE_HOME: `${BWRAP_WORK}/iso/.cache`,
      XDG_RUNTIME_DIR: `${BWRAP_WORK}/runtime`,
      OMASTOIC_NO_SYSTEMCTL: "1",
      OMASTOIC_SYSTEMCTL_GUARD_LOG: `${BWRAP_WORK}/guard.log`,
      PATH: `${BWRAP_WORK}/stubs:/usr/bin:/bin`,
    };

    for (const cmd of [
      [BWRAP_BUN, `${BWRAP_SRC}/src/cli.ts`, "setup", "--on-first", "--quiet"],
      ["bash", `${BWRAP_SRC}/scripts/prune.sh`],
    ]) {
      writeFile(guardLog, "");
      const res = runInBwrap({ scratch, simHome, hostPasswdHome, command: cmd, env });
      expect(res.code, `stow escape ${cmd.join(" ")} must refuse: ${res.stdout}\n${res.stderr}`).not.toBe(0);
      expect(res.stderr).toContain("refusing");
      expect(readFileSync(guardLog, "utf8")).toBe("");
      expect(readFileSync(join(dotfilesSystemd, "omastoic.service"), "utf8")).toBe(existingUnit);
      expect(existsSync(join(dotfilesSystemd, "omastoic-prune.service"))).toBe(false);
      expect(existsSync(join(dotfilesSystemd, "omastoic-prune.path"))).toBe(false);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test.skipIf(!HAS_BWRAP)("NEW MUST-3 (bwrap): bare `bun test` isolates C environ via bunfig preload so Bun.which('systemctl') resolves to the temp shim", () => {
  const hostPasswdHome = readPasswdHomedir()!;
  const scratch = mkdtempSync(join(tmpdir(), "omastoic-r2-m3-"));
  try {
    const simHome = join(scratch, "sim-home");
    mkdirSync(simHome, { recursive: true });
    const res = runInBwrap({
      scratch,
      simHome,
      hostPasswdHome,
      command: [
        "bash",
        "-c",
        `cd ${BWRAP_SRC} && ${BWRAP_BUN} test tests/systemd-isolation.test.ts --test-name-pattern "SHOULD-FIX 1, 3 & NIT"`,
      ],
      env: {
        HOME: hostPasswdHome,
        DBUS_SESSION_BUS_ADDRESS: FAKE_REAL_BUS,
        DISPLAY: ":99",
        WAYLAND_DISPLAY: "wayland-99",
        PATH: "/usr/bin:/bin",
      },
    });
    expect(res.code, `bare bun test failed:\n${res.stdout}\n${res.stderr}`).toBe(0);
    expect(`${res.stdout}\n${res.stderr}`).toContain("1 pass");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test.skipIf(!HAS_BWRAP)("NEW SHOULD-1 (bwrap): read-only `config --list` and `--list --plain` succeed on split XDG_CONFIG_HOME without creating $STATE", () => {
  const hostPasswdHome = readPasswdHomedir()!;
  const scratch = mkdtempSync(join(tmpdir(), "omastoic-r2-s1-"));
  try {
    const simHome = join(scratch, "sim-home");
    const stubBin = join(scratch, "stubs");
    const runtimeDir = join(scratch, "runtime");
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    makeStubBin(stubBin, "guard");
    mkdirSync(join(simHome, ".config"), { recursive: true });

    const env: Record<string, string> = {
      HOME: hostPasswdHome,
      XDG_CONFIG_HOME: `${BWRAP_WORK}/external-config`,
      XDG_STATE_HOME: join(hostPasswdHome, ".local/state"),
      XDG_DATA_HOME: join(hostPasswdHome, ".local/share"),
      XDG_CACHE_HOME: join(hostPasswdHome, ".cache"),
      XDG_RUNTIME_DIR: `${BWRAP_WORK}/runtime`,
      PATH: `${BWRAP_WORK}/stubs:/usr/bin:/bin`,
    };

    for (const args of [["config", "--list"], ["config", "--list", "--plain"]]) {
      const res = runInBwrap({
        scratch,
        simHome,
        hostPasswdHome,
        command: [BWRAP_BUN, `${BWRAP_SRC}/src/cli.ts`, ...args],
        env,
      });
      expect(res.code, `${args.join(" ")} failed: ${res.stderr}`).toBe(0);
      expect(res.stderr).toBe("");
      expect(res.stdout).toContain("Meditations II.5");
      expect(existsSync(join(simHome, ".local/state/omastoic"))).toBe(false);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
