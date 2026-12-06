import { expect, test } from "bun:test";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { createIsolatedEnv, SYSTEMCTL_GUARD_EXIT, writeSystemctlGuard } from "../scripts/isolated-env.ts";
import { transcodePortrait } from "../src/portrait.ts";
import {
  dbusUnixPath,
  isSystemBinaryPath,
  isTruthyEnv,
  parsePasswdHomedir,
  readPasswdHomedir,
  shouldSkipSystemctl,
  systemdDirEscapesRealUser,
} from "../src/systemctl.ts";
import { root, sandbox } from "./sandbox.ts";

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

type TestPortraitShape = "box" | "cross";

function writeTestPng(path: string, shade: number, shape: TestPortraitShape = "box"): void {
  const w = 16;
  const h = 16;
  const raw = new Uint8Array((1 + w * 3) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 3);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const inside =
        shape === "cross"
          ? (x >= 6 && x < 10 && y >= 2 && y < 14) || (x >= 2 && x < 14 && y >= 6 && y < 10)
          : x >= 4 && x < 12 && y >= 3 && y < 13;
      const bright = inside ? shade : 10;
      raw[row + 1 + x * 3] = bright;
      raw[row + 1 + x * 3 + 1] = bright;
      raw[row + 1 + x * 3 + 2] = bright;
    }
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, w, false);
  view.setUint32(4, h, false);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const sig = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunks = [sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", new Uint8Array(0))];
  const total = chunks.reduce((sum, part) => sum + part.length, 0);
  const png = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    png.set(part, offset);
    offset += part.length;
  }
  writeFileSync(path, png);
}

test("unselected author and quote changes and no-ops do not restart omastoic.service", async () => {
  const s = sandbox();
  const pngA = join(s.home, "a.png");
  const pngB = join(s.home, "b.png");
  writeTestPng(pngA, 220, "box");
  writeTestPng(pngB, 220, "cross");
  try {
    expect(await transcodePortrait(pngA)).not.toBe(await transcodePortrait(pngB));
    expect((await s.cli(["setup", "--on-first", "--quiet"])).code).toBe(0);
    expect((await s.cli(["config", "--authors", "marcus"])).code).toBe(0);
    expect(existsSync(join(s.home, "omastoic.service.active"))).toBe(true);

    // Panel: add, edit, and remove an unselected custom author.
    s.put(join(s.home, "systemctl.log"), "");
    expect(
      (
        await s.cli([
          "panel",
          "apply",
          JSON.stringify({
            addAuthor: {
              slug: "musonius",
              name: "Musonius Rufus",
              dates: "c. AD 30 – 100",
              image: pngA,
              citation: "Lectures VI",
              text: "Unselected author line.",
            },
          }),
        ])
      ).code,
    ).toBe(0);
    expect(s.log()).not.toContain("restart omastoic.service");

    s.put(join(s.home, "systemctl.log"), "");
    expect(
      (
        await s.cli([
          "panel",
          "apply",
          JSON.stringify({
            replaceAuthor: {
              slug: "musonius",
              name: "C. Musonius Rufus",
              image: pngB,
              citation: "Lectures VII",
              text: "Edited unselected author line.",
            },
          }),
        ])
      ).code,
    ).toBe(0);
    expect(s.log()).not.toContain("restart omastoic.service");

    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["panel", "apply", JSON.stringify({ removeAuthor: "musonius" })])).code).toBe(0);
    expect(s.log()).not.toContain("restart omastoic.service");

    // Panel: add and remove a quote for an unselected author.
    s.put(join(s.home, "systemctl.log"), "");
    expect(
      (
        await s.cli([
          "panel",
          "apply",
          JSON.stringify({
            addQuote: { author: "seneca", citation: "Letters 1.1", text: "Unselected quote line." },
          }),
        ])
      ).code,
    ).toBe(0);
    expect(s.log()).not.toContain("restart omastoic.service");

    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["panel", "apply", JSON.stringify({ removeQuote: "c01" })])).code).toBe(0);
    expect(s.log()).not.toContain("restart omastoic.service");

    // CLI config: add/edit/remove unselected author, unselected quote, unselected quote filter, and no-op writes.
    s.put(join(s.home, "systemctl.log"), "");
    expect(
      (
        await s.cli([
          "config",
          "--add-author",
          "musonius",
          "--name",
          "Musonius Rufus",
          "--image",
          pngA,
          "--citation",
          "Lectures VI",
          "--text",
          "CLI unselected author line.",
        ])
      ).code,
    ).toBe(0);
    expect((await s.cli(["config", "--replace-author", "musonius", "--name", "Gaius Musonius Rufus"])).code).toBe(0);
    expect((await s.cli(["config", "--remove-author", "musonius"])).code).toBe(0);
    expect((await s.cli(["config", "--add", "seneca\tLetters 2.1\tCLI unselected quote."])).code).toBe(0);
    expect((await s.cli(["config", "--quotes", "seneca=q19"])).code).toBe(0);
    expect((await s.cli(["config", "--authors", "marcus"])).code).toBe(0);
    expect((await s.cli(["config", "--interval", "60"])).code).toBe(0);
    expect(s.log()).not.toContain("restart omastoic.service");
  } finally {
    s.cleanup();
  }
});

test("changing interval or active rotation restarts an active omastoic.service", async () => {
  const s = sandbox();
  const pngA = join(s.home, "a.png");
  const pngSameBraille = join(s.home, "same-braille.png");
  const pngB = join(s.home, "b.png");
  writeTestPng(pngA, 220, "box");
  writeTestPng(pngSameBraille, 140, "box");
  writeTestPng(pngB, 220, "cross");
  try {
    const portraitA = await transcodePortrait(pngA);
    const portraitSame = await transcodePortrait(pngSameBraille);
    const portraitB = await transcodePortrait(pngB);
    expect(portraitSame).toBe(portraitA);
    expect(portraitB).not.toBe(portraitA);
    expect((await s.cli(["setup", "--on-first", "--quiet"])).code).toBe(0);
    expect((await s.cli(["config", "--authors", "marcus"])).code).toBe(0);

    // Changing interval via CLI restarts active service.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["config", "--interval", "90"])).code).toBe(0);
    expect(s.log()).toContain("restart omastoic.service");

    // Changing interval via panel restarts active service.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["panel", "apply", JSON.stringify({ interval: 120 })])).code).toBe(0);
    expect(s.log()).toContain("restart omastoic.service");

    // Adding a quote for the selected author restarts active service.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["config", "--add", "marcus\tMeditations X.1\tActive quote line."])).code).toBe(0);
    expect(s.log()).toContain("restart omastoic.service");

    // Changing selected authors restarts active service.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["panel", "apply", JSON.stringify({ authors: ["marcus", "seneca"] })])).code).toBe(0);
    expect(s.log()).toContain("restart omastoic.service");

    // Updating portrait of a custom author who is in active rotation restarts active service.
    expect(
      (
        await s.cli([
          "panel",
          "apply",
          JSON.stringify({
            authors: ["marcus", "musonius"],
            addAuthor: {
              slug: "musonius",
              name: "Musonius Rufus",
              image: pngA,
              citation: "Lectures VI",
              text: "Selected custom author line.",
            },
          }),
        ])
      ).code,
    ).toBe(0);
    // Replacing a selected author's image with one that converts to identical braille is a no-op.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["panel", "apply", JSON.stringify({ replaceAuthor: { slug: "musonius", image: pngSameBraille } })])).code).toBe(0);
    expect(s.log()).not.toContain("restart omastoic.service");

    // Replacing it with an image that produces different braille restarts active service.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["panel", "apply", JSON.stringify({ replaceAuthor: { slug: "musonius", image: pngB } })])).code).toBe(0);
    expect(s.log()).toContain("restart omastoic.service");

    // Filtering quotes for a selected author restarts active service.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["config", "--quotes", "marcus=q01"])).code).toBe(0);
    expect(s.log()).toContain("restart omastoic.service");
  } finally {
    s.cleanup();
  }
});

test("config and panel apply never restart omastoic.service when it is inactive", async () => {
  const s = sandbox();
  try {
    expect((await s.cli(["setup", "--on-first", "--quiet"])).code).toBe(0);
    // Simulate toggle on + unit installed, but omastoic.service is stopped/inactive.
    rmSync(join(s.home, "omastoic.service.active"), { force: true });
    s.put(join(s.home, "systemctl.log"), "");

    expect((await s.cli(["config", "--interval", "90", "--authors", "seneca"])).code).toBe(0);
    expect(
      (
        await s.cli([
          "panel",
          "apply",
          JSON.stringify({
            interval: 120,
            authors: ["epictetus"],
            addQuote: { author: "epictetus", citation: "Enchiridion 1", text: "Inactive daemon quote." },
          }),
        ])
      ).code,
    ).toBe(0);

    expect(s.log()).not.toContain("restart omastoic.service");
    expect(s.log()).not.toContain("start omastoic.service");
    expect(existsSync(join(s.home, "omastoic.service.active"))).toBe(false);
  } finally {
    s.cleanup();
  }
});

test("setup on shell load avoids redundant enable/start/restart when already active and unchanged", async () => {
  const s = sandbox();
  const copy = join(s.home, "plugin-copy");
  for (const path of ["src", "data", "art", "bin", "scripts", "completions", "manifest.json"]) {
    cpSync(join(root, path), join(copy, path), { recursive: true });
  }
  const setup = (args: string[]) => s.exec([process.execPath, join(copy, "src/cli.ts"), ...args]);
  try {
    // Initial setup activates and starts the service.
    expect((await setup(["setup", "--on-first", "--quiet"])).code).toBe(0);
    expect(existsSync(join(s.home, "omastoic.service.active"))).toBe(true);
    expect(existsSync(join(s.home, "omastoic.service.enabled"))).toBe(true);

    // Unchanged shell reloads (both --on-first and plain setup) must not enable, start, restart, or daemon-reload any unit.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await setup(["setup", "--on-first", "--quiet"])).code).toBe(0);
    expect((await setup(["setup", "--quiet"])).code).toBe(0);
    expect(s.log()).not.toContain("enable ");
    expect(s.log()).not.toContain("start ");
    expect(s.log()).not.toContain("restart ");
    expect(s.log()).not.toContain("daemon-reload");

    // Updating a non-unit owned artifact (shell completion) does not trigger daemon-reload.
    const bashCompletion = join(s.data, "bash-completion/completions/omastoic");
    const prevCompletion = readFileSync(bashCompletion, "utf8");
    s.put(join(copy, "completions/omastoic.bash"), `${readFileSync(join(copy, "completions/omastoic.bash"), "utf8")}\n# completion tweak\n`);
    s.put(join(s.home, "systemctl.log"), "");
    expect((await setup(["setup", "--quiet"])).code).toBe(0);
    expect(readFileSync(bashCompletion, "utf8")).not.toBe(prevCompletion);
    expect(s.log()).not.toContain("daemon-reload");
    expect(s.log()).not.toContain("enable ");
    expect(s.log()).not.toContain("restart ");

    // Upgrading omastoic-prune.path while active runs daemon-reload and restarts the path unit.
    const prunePath = join(s.config, "systemd/user/omastoic-prune.path");
    const legacyPrunePath = `[Unit]\nDescription=Watch for omastoic plugin removal\n\n[Path]\nPathChanged=${join(s.config, "omarchy/plugins")}\nUnit=omastoic-prune.service\n\n[Install]\nWantedBy=default.target\n`;
    s.put(prunePath, legacyPrunePath);
    rmSync(join(s.state, "owned/prune-path"), { force: true });
    s.put(join(s.home, "systemctl.log"), "");
    expect((await setup(["setup", "--quiet"])).code).toBe(0);
    expect(s.log()).toContain("daemon-reload");
    expect(s.log()).toContain("restart omastoic-prune.path");
    expect(s.log()).not.toContain("enable --now omastoic-prune.path");

    // When omastoic-prune.path is enabled but inactive, setup starts it without redundant enable or restart.
    rmSync(join(s.home, "omastoic-prune.path.active"), { force: true });
    s.put(join(s.home, "systemctl.log"), "");
    expect((await setup(["setup", "--quiet"])).code).toBe(0);
    expect(s.log()).toContain("start omastoic-prune.path");
    expect(s.log()).not.toContain("enable ");
    expect(s.log()).not.toContain("restart ");
    expect(existsSync(join(s.home, "omastoic-prune.path.active"))).toBe(true);

    // When omastoic-prune.path is active but disabled, setup enables it without redundant start or restart.
    rmSync(join(s.home, "omastoic-prune.path.enabled"), { force: true });
    s.put(join(s.home, "systemctl.log"), "");
    expect((await setup(["setup", "--quiet"])).code).toBe(0);
    expect(s.log()).toContain("enable omastoic-prune.path");
    expect(s.log()).not.toContain("start ");
    expect(s.log()).not.toContain("restart ");
    expect(existsSync(join(s.home, "omastoic-prune.path.enabled"))).toBe(true);

    // When enabled but currently inactive, setup starts it without redundant enable or restart.
    rmSync(join(s.home, "omastoic.service.active"), { force: true });
    s.put(join(s.home, "systemctl.log"), "");
    expect((await setup(["setup", "--on-first", "--quiet"])).code).toBe(0);
    expect(s.log()).toContain("start omastoic.service");
    expect(s.log()).not.toContain("restart omastoic.service");
    expect(s.log()).not.toContain("enable omastoic.service");
    expect(existsSync(join(s.home, "omastoic.service.active"))).toBe(true);

    // When plugin code/data changes while active, setup restarts omastoic.service without redundant enable.
    s.put(join(copy, "data/quotes.tsv"), `${readFileSync(join(copy, "data/quotes.tsv"), "utf8")}\n# reload test\n`);
    s.put(join(s.home, "systemctl.log"), "");
    expect((await setup(["setup", "--on-first", "--quiet"])).code).toBe(0);
    expect(s.log()).toContain("restart omastoic.service");
    expect(s.log()).not.toContain("enable omastoic.service");

    // When plugin code/data changes while inactive, setup starts (not restarts) omastoic.service.
    rmSync(join(s.home, "omastoic.service.active"), { force: true });
    s.put(join(copy, "data/quotes.tsv"), `${readFileSync(join(copy, "data/quotes.tsv"), "utf8")}\n# reload test 2\n`);
    s.put(join(s.home, "systemctl.log"), "");
    expect((await setup(["setup", "--on-first", "--quiet"])).code).toBe(0);
    expect(s.log()).toContain("start omastoic.service");
    expect(s.log()).not.toContain("restart omastoic.service");

    // When disabled/off and already inactive+disabled, setup does not call disable/start/restart on omastoic.service.
    expect((await setup(["off"])).code).toBe(0);
    s.put(join(s.home, "systemctl.log"), "");
    expect((await setup(["setup", "--on-first", "--quiet"])).code).toBe(0);
    expect(s.log()).not.toContain("disable --now omastoic.service");
    expect(s.log()).not.toContain("start omastoic.service");
    expect(s.log()).not.toContain("restart omastoic.service");
  } finally {
    s.cleanup();
  }
});

test("shouldSkipSystemctl unit rules cover real binaries, stubs, test envs, isolated HOME, and opt-out", () => {
  expect(isTruthyEnv(undefined)).toBe(false);
  expect(isTruthyEnv("")).toBe(false);
  expect(isTruthyEnv("0")).toBe(false);
  expect(isTruthyEnv("false")).toBe(false);
  expect(isTruthyEnv("no")).toBe(false);
  expect(isTruthyEnv("1")).toBe(true);
  expect(isTruthyEnv("true")).toBe(true);

  expect(isSystemBinaryPath("/usr/bin/systemctl")).toBe(true);
  expect(isSystemBinaryPath("/bin/systemctl")).toBe(true);
  expect(isSystemBinaryPath("/run/current-system/sw/bin/systemctl")).toBe(true);
  expect(isSystemBinaryPath("/tmp/omastoic-test-123/bin/systemctl")).toBe(false);

  expect(parsePasswdHomedir("root:x:0:0:root:/root:/bin/bash\nuser:x:1000:1000:User:/home/user:/bin/bash\n", 1000)).toBe("/home/user");
  expect(parsePasswdHomedir("root:x:0:0:root:/root:/bin/bash\n", 1000)).toBeNull();
  expect(readPasswdHomedir()).toBeTruthy();

  // Normal user session with real systemctl: allowed.
  expect(
    shouldSkipSystemctl({
      env: { HOME: "/home/user" },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(false);
  expect(
    shouldSkipSystemctl({
      env: { HOME: "/home/user/" },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(false);

  // Real systemctl under isolated HOME: skipped even without NODE_ENV/BUN_ENV.
  expect(
    shouldSkipSystemctl({
      env: { HOME: "/tmp/isolated-home" },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(true);

  // Real systemctl under NODE_ENV=test or BUN_ENV=test: skipped even with matching HOME.
  expect(
    shouldSkipSystemctl({
      env: { HOME: "/home/user", NODE_ENV: "test" },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(true);
  expect(
    shouldSkipSystemctl({
      env: { HOME: "/home/user", BUN_ENV: "test" },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(true);

  // Sandbox stub under isolated HOME + NODE_ENV=test: allowed so sandbox tests keep logging.
  expect(
    shouldSkipSystemctl({
      env: { HOME: "/tmp/omastoic-test-abc", NODE_ENV: "test", BUN_ENV: "test" },
      systemctlPath: "/tmp/omastoic-test-abc/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(false);

  // Explicit OMASTOIC_NO_SYSTEMCTL=1 skips even a stub.
  expect(
    shouldSkipSystemctl({
      env: { HOME: "/tmp/omastoic-test-abc", OMASTOIC_NO_SYSTEMCTL: "1" },
      systemctlPath: "/tmp/omastoic-test-abc/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(true);

  // Symlink in temp bin pointing at real /usr/bin/systemctl is still recognized as real and skipped.
  const s = sandbox();
  try {
    if (existsSync("/usr/bin/systemctl")) {
      const link = join(s.home, "real-systemctl-link");
      symlinkSync("/usr/bin/systemctl", link);
      expect(
        shouldSkipSystemctl({
          env: { HOME: s.home },
          systemctlPath: link,
          passwdHome: "/home/user",
        }),
      ).toBe(true);
    }
  } finally {
    s.cleanup();
  }
});

test("OMASTOIC_NO_SYSTEMCTL skips stubbed systemctl in CLI and prune.sh", async () => {
  const s = sandbox();
  try {
    expect((await s.cli(["setup", "--on-first", "--quiet"], { OMASTOIC_NO_SYSTEMCTL: "1" })).code).toBe(0);
    expect((await s.cli(["config", "--interval", "90"], { OMASTOIC_NO_SYSTEMCTL: "1" })).code).toBe(0);
    s.put(join(s.config, "omarchy/shell.json"), '{"plugins":[]}');
    expect((await s.prune({ OMASTOIC_NO_SYSTEMCTL: "1" })).code).toBe(0);
    expect(s.log()).toBe("");
  } finally {
    s.cleanup();
  }
}, 20000);

const hostUid = process.getuid?.();
const hasBwrapForSystemctl =
  hostUid != null &&
  Boolean(Bun.which("bwrap")) &&
  Bun.spawnSync(
    ["bwrap", "--ro-bind", "/", "/", "--tmpfs", "/tmp", "--tmpfs", `/run/user/${hostUid}`, "--clearenv", "--setenv", "PATH", "/usr/bin:/bin", "/bin/true"],
    { stdout: "ignore", stderr: "ignore" },
  ).exitCode === 0;
const hasRealSystemctl = existsSync("/usr/bin/systemctl") || existsSync("/bin/systemctl");

test.skipIf(!hasBwrapForSystemctl || !hasRealSystemctl)("isolated HOME never invokes real host systemctl in CLI or prune.sh (bwrap)", () => {
  const isolated = sandbox();
  const branding = join(isolated.config, "omarchy/branding/screensaver.txt");
  isolated.put(branding, "host art\n");
  rmSync(join(isolated.bin, "systemctl"), { force: true });
  const isoMount = "/tmp/omastoic-isolated-home";
  const srcMount = "/tmp/omastoic-src";
  const bunMount = "/tmp/omastoic-bun";
  const bwrapExec = (cmd: string[]) => {
    const envEntries: Record<string, string> = {
      HOME: isoMount,
      XDG_CONFIG_HOME: `${isoMount}/.config`,
      XDG_STATE_HOME: `${isoMount}/.state`,
      XDG_DATA_HOME: `${isoMount}/.data`,
      XDG_CACHE_HOME: `${isoMount}/.cache`,
      XDG_RUNTIME_DIR: `${isoMount}/runtime`,
      SYSTEMD_UNIT_PATH: `${isoMount}/.config/systemd/user`,
      HYPRLAND_INSTANCE_SIGNATURE: "test",
      OMARCHY_PATH: `${isoMount}/host`,
      PATH: `${isoMount}/bin:/usr/bin:/bin`,
      NODE_ENV: "",
      BUN_ENV: "",
      OMASTOIC_NO_SYSTEMCTL: "",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent/omastoic-test-bus",
    };
    const args = [
      "--ro-bind", "/", "/",
      "--dev", "/dev",
      "--proc", "/proc",
      "--tmpfs", "/tmp",
      "--tmpfs", "/dev/shm",
      "--tmpfs", `/run/user/${hostUid}`,
      "--bind", isolated.home, isoMount,
      "--ro-bind", root, srcMount,
      "--ro-bind", realpathSync(process.execPath), bunMount,
      "--clearenv",
    ];
    for (const [k, v] of Object.entries(envEntries)) args.push("--setenv", k, v);
    args.push(...cmd);
    const proc = Bun.spawnSync(["bwrap", ...args], { stdout: "pipe", stderr: "pipe" });
    return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
  };
  try {
    const setupResult = bwrapExec([bunMount, `${srcMount}/src/cli.ts`, "setup", "--on-first", "--quiet"]);
    expect(setupResult.code, setupResult.stderr).toBe(0);
    expect(setupResult.stderr).toBe("");

    const statusResult = bwrapExec([bunMount, `${srcMount}/src/cli.ts`, "status"]);
    expect(statusResult.code, statusResult.stderr).toBe(0);
    expect(statusResult.stderr).toBe("");

    const configResult = bwrapExec([bunMount, `${srcMount}/src/cli.ts`, "config", "--interval", "90"]);
    expect(configResult.code, configResult.stderr).toBe(0);
    expect(configResult.stderr).toBe("");

    const panelResult = bwrapExec([bunMount, `${srcMount}/src/cli.ts`, "panel", "apply", JSON.stringify({ authors: ["marcus"] })]);
    expect(panelResult.code, panelResult.stderr).toBe(0);
    expect(panelResult.stderr).toBe("");

    // Disable via prune.sh with real systemctl on PATH inside bwrap and isolated HOME.
    isolated.put(join(isolated.config, "omarchy/shell.json"), '{"plugins":[]}');
    const pruneDisable = bwrapExec(["bash", `${srcMount}/scripts/prune.sh`]);
    expect(pruneDisable.code, pruneDisable.stderr).toBe(0);
    expect(pruneDisable.stderr).toBe("");
    expect(readFileSync(branding, "utf8")).toBe("host art\n");

    // Full removal via prune.sh (exercises disable omastoic-prune.path and daemon-reload).
    rmSync(isolated.plugin, { recursive: true });
    const pruneRemove = bwrapExec(["bash", `${srcMount}/scripts/prune.sh`]);
    expect(pruneRemove.code, pruneRemove.stderr).toBe(0);
    expect(pruneRemove.stderr).toBe("");
  } finally {
    isolated.cleanup();
  }
}, 20000);

test("config --list skips daemonRotationDigest while mutating config still computes it", async () => {
  const s = sandbox();
  const pngA = join(s.home, "a.png");
  writeTestPng(pngA, 220, "box");
  try {
    expect(
      (
        await s.cli([
          "config",
          "--add-author",
          "musonius",
          "--name",
          "Musonius Rufus",
          "--image",
          pngA,
          "--citation",
          "Lectures VI",
          "--text",
          "List digest test line.",
        ])
      ).code,
    ).toBe(0);
    expect((await s.cli(["config", "--authors", "musonius"])).code).toBe(0);

    // Corrupt the custom portrait with a control character so loadPortrait() warns whenever daemonRotationDigest() runs.
    s.put(join(s.config, "omastoic/art/musonius.txt"), "\x07broken\n");

    const listed = await s.cli(["config", "--list"]);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("List digest test line.");
    expect(listed.stderr).toBe("");

    const listedPlain = await s.cli(["config", "--list", "--plain"]);
    expect(listedPlain.code).toBe(0);
    expect(listedPlain.stderr).toBe("");

    // Mutating config still runs daemonRotationDigest() and surfaces the unreadable portrait warning.
    const mutated = await s.cli(["config", "--interval", "60"]);
    expect(mutated.code).toBe(0);
    expect(mutated.stderr).toContain("ignoring unreadable portrait for musonius");
  } finally {
    s.cleanup();
  }
});

test("prune.sh trims whitespace in OMASTOIC_NO_SYSTEMCTL, NODE_ENV, BUN_ENV, and HOME", async () => {
  const s = sandbox();
  try {
    expect((await s.cli(["setup", "--on-first", "--quiet"])).code).toBe(0);
    s.put(join(s.config, "omarchy/shell.json"), '{"plugins":[]}');

    // Padded falsy OMASTOIC_NO_SYSTEMCTL must not skip the sandbox stubbed systemctl.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.prune({ OMASTOIC_NO_SYSTEMCTL: " false " })).code).toBe(0);
    expect(s.log()).toContain("disable --now omastoic.service");

    // Re-setup and verify padded truthy OMASTOIC_NO_SYSTEMCTL skips the stubbed systemctl.
    expect((await s.cli(["setup", "--on-first", "--quiet"])).code).toBe(0);
    s.put(join(s.config, "omarchy/shell.json"), '{"plugins":[]}');
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.prune({ OMASTOIC_NO_SYSTEMCTL: "\t1 " })).code).toBe(0);
    expect(s.log()).toBe("");

    // Exercise prune.sh's exact helper functions for padded NODE_ENV, BUN_ENV, HOME, and OMASTOIC_NO_SYSTEMCTL.
    const pruneText = readFileSync(join(root, "scripts/prune.sh"), "utf8");
    const start = pruneText.indexOf("trim_env()");
    const end = pruneText.indexOf("run_systemctl()");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const helpers = pruneText.slice(start, end);

    const checkScript = `set -euo pipefail
${helpers}
passwd_home() { printf '%s' "$TEST_PW_HOME"; }
command() {
  if [[ \${1:-} == "-v" && \${2:-} == "systemctl" ]]; then
    printf '%s\\n' "/usr/bin/systemctl"
    return 0
  fi
  builtin command "$@"
}
assert_true() { if ! "$@"; then echo "expected true: $*" >&2; exit 1; fi; }
assert_false() { if "$@"; then echo "expected false: $*" >&2; exit 1; fi; }

assert_false is_truthy_env "   "
assert_false is_truthy_env " false "
assert_false is_truthy_env $'\\t0\\t'
assert_false is_truthy_env " NO "
assert_true is_truthy_env " 1 "
assert_true is_truthy_env " true "
assert_true is_truthy_env " * "

TEST_PW_HOME="${s.home}"
HOME="${s.home}"
XDG_CONFIG_HOME="${s.home}/.config"
XDG_STATE_HOME="${s.home}/.local/state"
XDG_DATA_HOME="${s.home}/.local/share"
FAKE_RT="/run/user/999999/omastoic-nonexistent"
XDG_RUNTIME_DIR="$FAKE_RT"
DBUS_SESSION_BUS_ADDRESS="unix:path=$FAKE_RT/bus"
OMASTOIC_NO_SYSTEMCTL=" false "
NODE_ENV=""
BUN_ENV=""
assert_false should_skip_systemctl

NODE_ENV=" test "
assert_true should_skip_systemctl

NODE_ENV=""
BUN_ENV=$'\\tTEST '
assert_true should_skip_systemctl

BUN_ENV=""
HOME="   "
assert_true should_skip_systemctl

HOME=" ${s.home} "
assert_false should_skip_systemctl

# Temp XDG_CONFIG_HOME outside passwdHome (including /dev/shm) skips real systemctl even when HOME matches.
XDG_CONFIG_HOME="/tmp/omastoic-other-config-$$"
assert_true should_skip_systemctl
XDG_CONFIG_HOME="/dev/shm/omastoic-other-config-$$"
assert_true should_skip_systemctl

# Temp XDG_RUNTIME_DIR (including /dev/shm) skips real systemctl even when HOME and XDG_CONFIG_HOME match.
XDG_CONFIG_HOME="${s.home}/.config"
XDG_RUNTIME_DIR="/tmp/omastoic-other-runtime-$$"
assert_true should_skip_systemctl
XDG_RUNTIME_DIR="/dev/shm/omastoic-other-runtime-$$"
assert_true should_skip_systemctl

# Split DBUS_SESSION_BUS_ADDRESS pointing into /run/user outside XDG_RUNTIME_DIR skips real systemctl.
XDG_RUNTIME_DIR="/var/run/custom-runtime-$$"
DBUS_SESSION_BUS_ADDRESS="unix:path=$FAKE_RT/bus"
assert_true should_skip_systemctl

# Unset XDG_RUNTIME_DIR with /run/user D-Bus address also skips real systemctl.
XDG_RUNTIME_DIR=""
DBUS_SESSION_BUS_ADDRESS="unix:path=$FAKE_RT/bus"
assert_true should_skip_systemctl

# Symlinked systemd directory pointing into passwdHome/.config/systemd skips real systemctl.
XDG_RUNTIME_DIR="$FAKE_RT"
DBUS_SESSION_BUS_ADDRESS="unix:path=$FAKE_RT/bus"
mkdir -p "${s.home}/.config/systemd/user" "${s.home}/temp-shell-cfg"
ln -s "${s.home}/.config/systemd" "${s.home}/temp-shell-cfg/systemd"
XDG_CONFIG_HOME="${s.home}/temp-shell-cfg"
assert_true should_skip_systemctl

# Per-file symlinks for omastoic-prune.path and omastoic-prune.service skip real systemctl.
mkdir -p "${s.home}/per-file-cfg/systemd/user"
ln -s "${s.home}/.config/systemd/user/omastoic-prune.path" "${s.home}/per-file-cfg/systemd/user/omastoic-prune.path"
XDG_CONFIG_HOME="${s.home}/per-file-cfg"
assert_true should_skip_systemctl

# Dangling symlink into missing passwdHome/.config/systemd/user also skips real systemctl.
rm -rf "${s.home}/.config/systemd"
mkdir -p "${s.home}/temp-dangling-cfg/systemd"
ln -s "${s.home}/.config/systemd/user" "${s.home}/temp-dangling-cfg/systemd/user"
XDG_CONFIG_HOME="${s.home}/temp-dangling-cfg"
assert_true should_skip_systemctl

# dbus-run-session with socket in /tmp while XDG_RUNTIME_DIR is /run/user/... stays allowed.
XDG_CONFIG_HOME="${s.home}/.config"
DBUS_SESSION_BUS_ADDRESS="unix:path=/tmp/dbus-session-test-$$"
assert_false should_skip_systemctl

# Non-default XDG_CONFIG_HOME alongside an existing default install skips real systemctl.
DBUS_SESSION_BUS_ADDRESS="unix:path=$FAKE_RT/bus"
mkdir -p "${s.home}/custom-xdg/systemd/user"
XDG_CONFIG_HOME="${s.home}/custom-xdg"
assert_true should_skip_systemctl

# Non-temp custom XDG_CONFIG_HOME on a clean user home without competing default install stays allowed.
FRESH_HOME="${s.home}/fresh-custom-user"
mkdir -p "$FRESH_HOME/custom-xdg/systemd/user"
TEST_PW_HOME="$FRESH_HOME"
HOME="$FRESH_HOME"
XDG_CONFIG_HOME="$FRESH_HOME/custom-xdg"
XDG_STATE_HOME="$FRESH_HOME/.local/state"
XDG_DATA_HOME="$FRESH_HOME/.local/share"
assert_false should_skip_systemctl

TEST_PW_HOME="${s.home}"
HOME="${s.home}"
XDG_CONFIG_HOME="${s.home}/.config"
XDG_STATE_HOME="${s.home}/.local/state"
XDG_DATA_HOME="${s.home}/.local/share"
OMASTOIC_NO_SYSTEMCTL=" true "
assert_true should_skip_systemctl
`;
    const check = await s.exec(["bash", "-c", checkScript]);
    expect(check.code, check.stderr).toBe(0);
  } finally {
    s.cleanup();
  }
});

test("native backend ignores interval changes for daemon restarts while still restarting on rotation changes", async () => {
  const s = sandbox();
  s.stub("omarchy-launch-screensaver", "# /usr/lib/omarchy-screensaver/omarchy-screensaver\nexit 0");
  try {
    expect((await s.cli(["setup", "--on-first", "--quiet"])).code).toBe(0);
    expect(existsSync(join(s.home, "omastoic.service.active"))).toBe(true);

    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["config", "--interval", "90"])).code).toBe(0);
    expect((await s.cli(["panel", "apply", JSON.stringify({ interval: 120 })])).code).toBe(0);
    expect(s.log()).not.toContain("restart omastoic.service");

    // Active rotation changes on native backend still restart the active daemon.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["config", "--authors", "marcus"])).code).toBe(0);
    expect(s.log()).toContain("restart omastoic.service");
  } finally {
    s.cleanup();
  }
});

test("case-only display-name edits on a selected author do not restart omastoic.service", async () => {
  const s = sandbox();
  const pngA = join(s.home, "a.png");
  writeTestPng(pngA, 220, "box");
  try {
    expect((await s.cli(["setup", "--on-first", "--quiet"])).code).toBe(0);
    expect(
      (
        await s.cli([
          "config",
          "--add-author",
          "musonius",
          "--name",
          "Musonius Rufus",
          "--image",
          pngA,
          "--citation",
          "Lectures VI",
          "--text",
          "Case test line.",
        ])
      ).code,
    ).toBe(0);
    expect((await s.cli(["config", "--authors", "musonius"])).code).toBe(0);

    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["config", "--replace-author", "musonius", "--name", "MUSONIUS RUFUS"])).code).toBe(0);
    expect(s.log()).not.toContain("restart omastoic.service");

    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["config", "--replace-author", "musonius", "--name", "C. Musonius Rufus"])).code).toBe(0);
    expect(s.log()).toContain("restart omastoic.service");
  } finally {
    s.cleanup();
  }
});

test("repeated prune.sh runs while disabled skip redundant disable calls once omastoic.service is stopped", async () => {
  const s = sandbox();
  try {
    expect((await s.cli(["setup", "--on-first", "--quiet"])).code).toBe(0);
    s.put(join(s.config, "omarchy/shell.json"), '{"plugins":[]}');

    // First run after host disable stops and disables the active service.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.prune()).code).toBe(0);
    expect(s.log()).toContain("disable --now omastoic.service");

    // Second run while still disabled must not invoke disable again once positively inactive+disabled.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.prune()).code).toBe(0);
    expect(s.log()).not.toContain("disable --now omastoic.service");
  } finally {
    s.cleanup();
  }
}, 15000);

test("prune.sh fails closed on systemctl errors and non-inactive states instead of skipping disable", async () => {
  const s = sandbox();
  try {
    expect((await s.cli(["setup", "--on-first", "--quiet"])).code).toBe(0);
    s.put(join(s.config, "omarchy/shell.json"), '{"plugins":[]}');

    // When systemctl fails (e.g. user bus unavailable), prune.sh must still attempt disable,
    // exit non-zero, and keep written.sha and the owned unit record intact.
    s.put(join(s.home, "systemctl.log"), "");
    const failed = await s.prune({ SYSTEMCTL_FAIL: "--user" });
    expect(failed.code).toBe(1);
    expect(s.log()).toContain("disable --now omastoic.service");
    expect(existsSync(join(s.state, "written.sha"))).toBe(true);
    expect(existsSync(join(s.state, "owned/unit"))).toBe(true);

    // When is-active reports activating (e.g. Restart=on-failure) and is-enabled reports linked,
    // prune.sh must still call disable --now omastoic.service.
    s.stub(
      "systemctl",
      `echo "$*" >> "$HOME/systemctl.log"
if [[ " $* " == *" is-active "* ]]; then echo "activating"; exit 3; fi
if [[ " $* " == *" is-enabled "* ]]; then echo "linked"; exit 1; fi
exit 0`,
    );
    s.put(join(s.home, "systemctl.log"), "");
    const activating = await s.prune();
    expect(activating.code).toBe(0);
    expect(s.log()).toContain("disable --now omastoic.service");
  } finally {
    s.cleanup();
  }
}, 15000);

test("setup retries pending daemon-reload and omastoic-prune.path restart after a mid-upgrade systemctl failure", async () => {
  const s = sandbox();
  const prunePath = join(s.config, "systemd/user/omastoic-prune.path");
  const legacyPrunePath = `[Unit]\nDescription=Watch for omastoic plugin removal\n\n[Path]\nPathChanged=${join(s.config, "omarchy/plugins")}\nUnit=omastoic-prune.service\n\n[Install]\nWantedBy=default.target\n`;
  try {
    expect((await s.cli(["setup", "--on-first", "--quiet"])).code).toBe(0);

    // 1. Fail daemon-reload after owned.write() has already written the upgraded prune-path unit.
    s.put(prunePath, legacyPrunePath);
    rmSync(join(s.state, "owned/prune-path"), { force: true });
    const failedReload = await s.cli(["setup", "--quiet"], { SYSTEMCTL_FAIL: "daemon-reload" });
    expect(failedReload.code).toBe(1);

    // Retry must still run daemon-reload even though owned.write() now sees identical bytes on disk.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["setup", "--quiet"])).code).toBe(0);
    expect(s.log()).toContain("daemon-reload");

    // Once retry succeeded, a subsequent unchanged setup performs no mutating systemctl calls.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["setup", "--quiet"])).code).toBe(0);
    expect(s.log()).not.toContain("daemon-reload");
    expect(s.log()).not.toContain("enable ");
    expect(s.log()).not.toContain("start ");
    expect(s.log()).not.toContain("restart ");

    // 2. Fail restart omastoic-prune.path after daemon-reload succeeds; if the unit remains active,
    // retry must still restart omastoic-prune.path without repeating daemon-reload.
    s.put(prunePath, legacyPrunePath);
    rmSync(join(s.state, "owned/prune-path"), { force: true });
    const failedRestart = await s.cli(["setup", "--quiet"], { SYSTEMCTL_FAIL: "restart omastoic-prune.path" });
    expect(failedRestart.code).toBe(1);
    // Simulate omastoic-prune.path remaining active and enabled across the failed attempt.
    s.put(join(s.home, "omastoic-prune.path.active"), "");
    s.put(join(s.home, "omastoic-prune.path.enabled"), "");
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["setup", "--quiet"])).code).toBe(0);
    expect(s.log()).not.toContain("daemon-reload");
    expect(s.log()).toContain("restart omastoic-prune.path");

    // Subsequent unchanged setup makes zero mutating calls again.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["setup", "--quiet"])).code).toBe(0);
    expect(s.log()).not.toContain("restart ");
  } finally {
    s.cleanup();
  }
});

test("a failed setup restart switches the Stoics off and the next healthy setup switches them back on (OMAS-2 finding 6)", async () => {
  const s = sandbox();
  const pending = join(s.state, "pending-reenable");
  try {
    expect((await s.cli(["setup", "--on-first", "--quiet"])).code).toBe(0);
    const toggle = s.toggle;
    expect(existsSync(toggle)).toBe(true);
    s.put(join(s.home, "omastoic.service.active"), "");
    s.put(join(s.home, "omastoic.service.enabled"), "");
    // A changed install fingerprint (an update) forces a restart, which fails.
    s.put(join(s.state, "installed"), "older version\n");
    const failed = await s.cli(["setup", "--quiet"], { SYSTEMCTL_FAIL: "restart omastoic.service" });
    expect(failed.code).toBe(1);
    expect(existsSync(toggle)).toBe(false);
    expect(existsSync(pending)).toBe(true);
    expect((await s.cli(["setup", "--quiet"])).code).toBe(0);
    expect(existsSync(toggle)).toBe(true);
    // Checked before off(). A later off would delete a record this setup left behind.
    expect(existsSync(pending)).toBe(false);
    expect((await s.cli(["off"])).code).toBe(0);
    expect((await s.cli(["setup", "--quiet"])).code).toBe(0);
    expect(existsSync(toggle)).toBe(false);
  } finally {
    s.cleanup();
  }
}, 30000);

test("an off right after a failed setup stays off through the next setup", async () => {
  const s = sandbox();
  const pending = join(s.state, "pending-reenable");
  try {
    expect((await s.cli(["setup", "--on-first", "--quiet"])).code).toBe(0);
    const toggle = s.toggle;
    expect(existsSync(toggle)).toBe(true);
    s.put(join(s.home, "omastoic.service.active"), "");
    s.put(join(s.home, "omastoic.service.enabled"), "");
    // A changed install fingerprint (an update) forces a restart, which fails.
    s.put(join(s.state, "installed"), "older version\n");
    const failed = await s.cli(["setup", "--quiet"], { SYSTEMCTL_FAIL: "restart omastoic.service" });
    expect(failed.code).toBe(1);
    expect(existsSync(toggle)).toBe(false);
    // off() has to run while pending-reenable still exists.
    expect(existsSync(pending)).toBe(true);
    expect((await s.cli(["off"])).code).toBe(0);
    expect((await s.cli(["setup", "--quiet"])).code).toBe(0);
    expect(existsSync(toggle)).toBe(false);
  } finally {
    s.cleanup();
  }
}, 30000);

test("uninstall runs daemon-reload once after removing unit files and retries pending reload on failure", async () => {
  const s = sandbox();
  try {
    expect((await s.cli(["setup", "--quiet"])).code).toBe(0);
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["uninstall"])).code).toBe(0);
    const lines = s.log().trim().split("\n").filter(Boolean);
    expect(lines).toEqual([
      "--user disable --now omastoic.service",
      "--user disable --now omastoic-prune.path",
      "--user daemon-reload",
    ]);

    // Repeating uninstall after units are already gone makes no daemon-reload call.
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["uninstall"])).code).toBe(0);
    expect(s.log()).not.toContain("daemon-reload");

    // If daemon-reload fails after unit files are removed, retry still runs daemon-reload once.
    s.put(join(s.plugin, "manifest.json"), JSON.stringify({ id: "io.github.rastermanden.omastoic" }));
    expect((await s.cli(["setup", "--quiet"])).code).toBe(0);
    s.put(join(s.home, "systemctl.log"), "");
    const failed = await s.cli(["uninstall"], { SYSTEMCTL_FAIL: "daemon-reload" });
    expect(failed.code).toBe(1);
    s.put(join(s.home, "systemctl.log"), "");
    expect((await s.cli(["uninstall"])).code).toBe(0);
    const retryReloads = s.log().trim().split("\n").filter((line) => line.includes("daemon-reload"));
    expect(retryReloads).toEqual(["--user daemon-reload"]);
  } finally {
    s.cleanup();
  }
});

test("shouldSkipSystemctl guards temp XDG dirs, split D-Bus, and symlinked systemd dirs without weakening normal sessions", () => {
  const fakeRuntime = "/run/user/999999/omastoic-nonexistent";
  const fakeBus = `unix:path=${fakeRuntime}/bus`;

  expect(dbusUnixPath(fakeBus)).toBe(`${fakeRuntime}/bus`);
  expect(dbusUnixPath(`unix:abstract=/tmp/foo;${fakeBus},guid=abc`)).toBe(`${fakeRuntime}/bus`);
  expect(dbusUnixPath(undefined)).toBeNull();

  // Normal production user session: real systemctl stays allowed.
  expect(
    shouldSkipSystemctl({
      env: {
        HOME: "/home/user",
        XDG_CONFIG_HOME: "/home/user/.config",
        XDG_RUNTIME_DIR: fakeRuntime,
        DBUS_SESSION_BUS_ADDRESS: fakeBus,
      },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(false);

  // Custom non-temp XDG_CONFIG_HOME with no symlinked systemd dir: stays allowed.
  expect(
    shouldSkipSystemctl({
      env: {
        HOME: "/home/user",
        XDG_CONFIG_HOME: "/home/user/.xdg/config",
        XDG_RUNTIME_DIR: fakeRuntime,
        DBUS_SESSION_BUS_ADDRESS: fakeBus,
      },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(false);

  // Temp XDG_CONFIG_HOME with matching HOME: skipped.
  expect(
    shouldSkipSystemctl({
      env: {
        HOME: "/home/user",
        XDG_CONFIG_HOME: "/tmp/omastoic-temp-shell/.config",
        XDG_RUNTIME_DIR: fakeRuntime,
      },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(true);

  // Temp XDG_RUNTIME_DIR with matching HOME: skipped.
  expect(
    shouldSkipSystemctl({
      env: {
        HOME: "/home/user",
        XDG_CONFIG_HOME: "/home/user/.config",
        XDG_RUNTIME_DIR: "/tmp/omastoic-temp-runtime",
      },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(true);

  // Split DBUS_SESSION_BUS_ADDRESS pointing into /run/user while XDG_RUNTIME_DIR is isolated: skipped.
  expect(
    shouldSkipSystemctl({
      env: {
        HOME: "/home/user",
        XDG_CONFIG_HOME: "/home/user/.config",
        XDG_RUNTIME_DIR: "/var/run/isolated-runtime",
        DBUS_SESSION_BUS_ADDRESS: fakeBus,
      },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(true);

  // Legitimate dbus-run-session under /tmp while XDG_RUNTIME_DIR is /run/user/...: stays allowed.
  expect(
    shouldSkipSystemctl({
      env: {
        HOME: "/home/user",
        XDG_CONFIG_HOME: "/home/user/.config",
        XDG_RUNTIME_DIR: fakeRuntime,
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/dbus-user-session",
      },
      systemctlPath: "/usr/bin/systemctl",
      passwdHome: "/home/user",
    }),
  ).toBe(false);

  // Symlinked systemd directory (existing, dangling, multi-hop, and symlinked ancestor) escaping into passwdHome/.config/systemd.
  const scratch = mkdtempSync(join(tmpdir(), "omastoic-symlink-guard-"));
  try {
    const realRoot = join(scratch, "var-home");
    const homeAlias = join(scratch, "home-alias");
    mkdirSync(realRoot, { recursive: true });
    symlinkSync(realRoot, homeAlias);

    const fakePasswdHome = join(homeAlias, "user-home");
    const realSystemd = join(fakePasswdHome, ".config/systemd");
    const tempShellConfig = join(fakePasswdHome, "temp-shell-config");
    mkdirSync(join(realSystemd, "user"), { recursive: true });
    mkdirSync(tempShellConfig, { recursive: true });
    symlinkSync(realSystemd, join(tempShellConfig, "systemd"));

    expect(systemdDirEscapesRealUser(tempShellConfig, fakePasswdHome, fakePasswdHome)).toBe(true);
    expect(
      shouldSkipSystemctl({
        env: {
          HOME: fakePasswdHome,
          XDG_CONFIG_HOME: tempShellConfig,
          XDG_RUNTIME_DIR: fakeRuntime,
          DBUS_SESSION_BUS_ADDRESS: fakeBus,
        },
        systemctlPath: "/usr/bin/systemctl",
        passwdHome: fakePasswdHome,
      }),
    ).toBe(true);

    // Multi-hop dangling symlink pointing at passwdHome/.config/systemd/user through a symlinked home ancestor.
    const hopDir = join(scratch, "hop");
    const tempShellDangling = join(fakePasswdHome, "temp-shell-dangling");
    mkdirSync(hopDir, { recursive: true });
    mkdirSync(join(tempShellDangling, "systemd"), { recursive: true });
    rmSync(realSystemd, { recursive: true, force: true });
    symlinkSync(join(realSystemd, "user"), join(hopDir, "target-link"));
    symlinkSync(join(hopDir, "target-link"), join(tempShellDangling, "systemd/user"));
    expect(systemdDirEscapesRealUser(tempShellDangling, fakePasswdHome, fakePasswdHome)).toBe(true);

    // Isolated HOME pointing directly at real user's .config is also treated as an escape.
    expect(systemdDirEscapesRealUser(join(fakePasswdHome, ".config"), fakePasswdHome, join(scratch, "other-home"))).toBe(false);
    mkdirSync(join(realSystemd, "user"), { recursive: true });
    expect(systemdDirEscapesRealUser(join(fakePasswdHome, ".config"), fakePasswdHome, join(scratch, "other-home"))).toBe(true);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("systemctl guard shim refuses omastoic.service actions and isolates temp XDG, runtime, D-Bus, and Wayland", async () => {
  const hostMockRuntime = mkdtempSync(join(tmpdir(), "omastoic-host-rt-"));
  try {
    writeFileSync(join(hostMockRuntime, "wayland-99"), "");
    writeFileSync(join(hostMockRuntime, "bus"), "");
    mkdirSync(join(hostMockRuntime, "systemd"), { recursive: true });
    writeFileSync(join(hostMockRuntime, "systemd/private"), "");

    const isolated = createIsolatedEnv({
      prefix: "omastoic-guard-proof-",
      preserveWayland: true,
      baseEnv: {
        ...process.env,
        XDG_RUNTIME_DIR: hostMockRuntime,
        WAYLAND_DISPLAY: "wayland-99",
        DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(hostMockRuntime, "bus")}`,
      },
    });
    const guardLog = join(isolated.root, "guard.log");
    try {
      expect(isolated.guardPath).toBeTruthy();
      expect(isolated.env.HOME).toBe(isolated.home);
      expect(isolated.env.XDG_CONFIG_HOME).toBe(isolated.config);
      expect(isolated.env.XDG_RUNTIME_DIR).toBe(isolated.runtime);
      expect(isolated.env.SYSTEMD_UNIT_PATH).toBe(isolated.systemdUserDir);
      expect(isolated.env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
      // Only the Wayland socket is bridged; D-Bus and systemd sockets stay absent.
      expect(lstatSync(join(isolated.runtime, "wayland-99")).isSymbolicLink()).toBe(true);
      expect(existsSync(join(isolated.runtime, "bus"))).toBe(false);
      expect(existsSync(join(isolated.runtime, "systemd"))).toBe(false);

      // Every mutating systemctl --user call against omastoic.service is refused by the guard shim.
      for (const action of [
        ["--user", "start", "omastoic.service"],
        ["--user", "stop", "omastoic.service"],
        ["--user", "restart", "omastoic.service"],
        ["--user", "enable", "--now", "omastoic.service"],
        ["--user", "disable", "--now", "omastoic.service"],
      ]) {
        const res = Bun.spawnSync(["systemctl", ...action], {
          env: { ...isolated.env, OMASTOIC_SYSTEMCTL_GUARD_LOG: guardLog },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(res.exitCode).toBe(SYSTEMCTL_GUARD_EXIT);
        expect(res.stderr.toString()).toContain("refusing systemctl");
        expect(res.stderr.toString()).toContain("omastoic.service");
      }

      const logged = readFileSync(guardLog, "utf8").trim().split("\n");
      expect(logged).toEqual([
        "--user start omastoic.service",
        "--user stop omastoic.service",
        "--user restart omastoic.service",
        "--user enable --now omastoic.service",
        "--user disable --now omastoic.service",
      ]);

      // CLI setup with the guard shim on PATH (and OMASTOIC_NO_SYSTEMCTL unset) refuses instead of reaching real systemctl.
      const s = sandbox();
      try {
        rmSync(join(s.bin, "systemctl"), { force: true });
        const guardedCli = await s.cli(["setup", "--on-first", "--quiet"], {
          PATH: `${isolated.bin}:${s.env.PATH}`,
          OMASTOIC_NO_SYSTEMCTL: "",
          OMASTOIC_SYSTEMCTL_GUARD_LOG: guardLog,
        });
        expect(guardedCli.code).toBe(1);
        expect(guardedCli.stderr).toContain("refusing systemctl");
        expect(existsSync(join(s.home, "omastoic.service.active"))).toBe(false);
        expect(existsSync(join(s.home, "omastoic.service.enabled"))).toBe(false);
      } finally {
        s.cleanup();
      }
    } finally {
      isolated.cleanup();
    }
  } finally {
    rmSync(hostMockRuntime, { recursive: true, force: true });
  }
});

test("prune.sh refuses to disable or delete a real omastoic.service, launcher, or state reached through a symlinked systemd folder", async () => {
  const s = sandbox();
  try {
    // Seed a simulated "real user" home with an installed omastoic.service, launcher, prune.sh, and ownership ledger.
    const realHome = join(s.home, "real-user");
    const realConfig = join(realHome, ".config");
    const realState = join(realHome, ".local/state/omastoic");
    const realUnitDir = join(realConfig, "systemd/user");
    const realUnit = join(realUnitDir, "omastoic.service");
    const realLauncher = join(realHome, ".local/bin/omastoic");
    const realLauncherTarget = join(realHome, "plugin-target/bin/omastoic");
    const realPruneLib = join(realHome, ".local/lib/omastoic/prune.sh");
    const unitContent = "[Unit]\nDescription=Real user service\n";
    const pruneStubContent = "#!/usr/bin/env bash\nexit 0\n";
    s.put(realUnit, unitContent);
    s.put(realLauncherTarget, "#!/usr/bin/env bash\nexit 0\n");
    mkdirSync(join(realHome, ".local/bin"), { recursive: true });
    symlinkSync(realLauncherTarget, realLauncher);
    s.put(realPruneLib, pruneStubContent);
    s.put(join(realHome, "omastoic.service.active"), "");
    s.put(join(realHome, "omastoic.service.enabled"), "");

    const unitHash = new Bun.CryptoHasher("sha256").update(unitContent).digest("hex");
    const pruneHash = new Bun.CryptoHasher("sha256").update(pruneStubContent).digest("hex");
    s.put(join(realState, "owned/unit"), `${unitHash}\n`);
    s.put(join(realState, "owned/prune-script"), `${pruneHash}\n`);
    s.put(join(realState, "launcher.target"), `${realLauncherTarget}\n`);
    s.put(join(realState, "installed"), "ok\n");

    // Place temp-shell config INSIDE realHome so is_temp_path does NOT mask systemd_dir_escapes_real_user.
    const tempShellConfig = join(realHome, "temp-shell/.config");
    mkdirSync(tempShellConfig, { recursive: true });
    symlinkSync(join(realConfig, "systemd"), join(tempShellConfig, "systemd"));
    s.put(join(tempShellConfig, "omarchy/shell.json"), '{"plugins":[]}');

    // Patch only passwd_home() in a copy of prune.sh to return our simulated realHome
    // (never touching the host user's actual home or real systemd).
    const pruneCopy = join(s.home, "prune-under-test.sh");
    const originalPrune = readFileSync(join(root, "scripts/prune.sh"), "utf8");
    const patchedPrune = originalPrune.replace(
      /passwd_home\(\) \{[\s\S]*?\n\}/,
      `passwd_home() { printf '%s' ${JSON.stringify(realHome)}; }`,
    );
    expect(patchedPrune).not.toBe(originalPrune);
    writeFileSync(pruneCopy, patchedPrune);

    const assertRealUserIntact = () => {
      expect(existsSync(realUnit)).toBe(true);
      expect(readFileSync(realUnit, "utf8")).toBe(unitContent);
      expect(lstatSync(realLauncher).isSymbolicLink()).toBe(true);
      expect(existsSync(realPruneLib)).toBe(true);
      expect(existsSync(join(realState, "owned/unit"))).toBe(true);
      expect(existsSync(join(realState, "installed"))).toBe(true);
      expect(existsSync(join(realHome, "omastoic.service.active"))).toBe(true);
      expect(existsSync(join(realHome, "omastoic.service.enabled"))).toBe(true);
    };

    // 1. Even with a recording systemctl stub on PATH, prune.sh refuses non-zero and preserves unit, launcher, prune.sh, and state.
    const realLog = join(realHome, "systemctl.log");
    s.put(realLog, "");
    const res = await s.exec(["bash", pruneCopy], {
      HOME: realHome,
      XDG_CONFIG_HOME: tempShellConfig,
      XDG_STATE_HOME: join(realHome, ".local/state"),
      XDG_DATA_HOME: join(realHome, ".local/share"),
      OMASTOIC_NO_SYSTEMCTL: "",
    });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("refusing");
    expect(readFileSync(realLog, "utf8")).toBe("");
    assertRealUserIntact();

    // 2. Isolated HOME with unset XDG_CONFIG_HOME and symlinked $HOME/.config/systemd -> realHome/.config/systemd
    // must also refuse to delete real unit files or state.
    const isolatedHome = join(s.home, "isolated-home-unset-xdg");
    mkdirSync(join(isolatedHome, ".config"), { recursive: true });
    symlinkSync(join(realConfig, "systemd"), join(isolatedHome, ".config/systemd"));
    s.put(join(isolatedHome, ".config/omarchy/shell.json"), '{"plugins":[]}');
    const unsetXdgRes = await s.exec(["bash", pruneCopy], {
      HOME: isolatedHome,
      XDG_CONFIG_HOME: "",
      XDG_STATE_HOME: join(realHome, ".local/state"),
      XDG_DATA_HOME: join(realHome, ".local/share"),
      OMASTOIC_NO_SYSTEMCTL: "",
    });
    expect(unsetXdgRes.code).not.toBe(0);
    expect(unsetXdgRes.stderr).toContain("refusing");
    assertRealUserIntact();

    // 3. With the refusing systemctl shim first on PATH and a guaranteed non-existent runtime path
    // (never passing live /run/user/<current uid> or exposing /usr/bin/systemctl outside bwrap),
    // prune.sh refuses before reaching the shim and leaves all real files intact.
    const guardBin = join(s.home, "guard-shim-bin");
    const guardLog = join(s.home, "guard-shim.log");
    writeSystemctlGuard(guardBin);
    s.put(guardLog, "");
    const guardedRes = await s.exec(["bash", pruneCopy], {
      PATH: `${guardBin}:${s.env.PATH}`,
      HOME: realHome,
      XDG_CONFIG_HOME: tempShellConfig,
      XDG_STATE_HOME: join(realHome, ".local/state"),
      XDG_DATA_HOME: join(realHome, ".local/share"),
      XDG_RUNTIME_DIR: "/run/user/999999/omastoic-nonexistent",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/999999/omastoic-nonexistent/bus",
      NODE_ENV: "",
      BUN_ENV: "",
      OMASTOIC_NO_SYSTEMCTL: "",
      OMASTOIC_SYSTEMCTL_GUARD_LOG: guardLog,
    });
    expect(guardedRes.code).not.toBe(0);
    expect(guardedRes.stderr).toContain("refusing");
    expect(readFileSync(guardLog, "utf8")).toBe("");
    assertRealUserIntact();
  } finally {
    s.cleanup();
  }
}, 20000);

test("sandbox and test/harness runners strip host D-Bus and display vars and isolate XDG runtime and systemd units", () => {
  const saved: Record<string, string | undefined> = {
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    DBUS_STARTER_ADDRESS: process.env.DBUS_STARTER_ADDRESS,
    DISPLAY: process.env.DISPLAY,
    WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
  };
  process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/99999/bus";
  process.env.DBUS_STARTER_ADDRESS = "unix:path=/run/user/99999/bus";
  process.env.DISPLAY = ":99";
  process.env.WAYLAND_DISPLAY = "/run/user/99999/wayland-0";
  const s = sandbox();
  const iso = createIsolatedEnv({ prefix: "omastoic-strip-check-" });
  try {
    expect(s.env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    expect(s.env.DBUS_STARTER_ADDRESS).toBeUndefined();
    expect(s.env.DISPLAY).toBeUndefined();
    expect(s.env.WAYLAND_DISPLAY).toBeUndefined();
    expect(s.env.XDG_CONFIG_HOME).toBe(s.config);
    expect(existsSync(s.env.XDG_RUNTIME_DIR)).toBe(true);
    expect(s.env.SYSTEMD_UNIT_PATH).toBe(join(s.config, "systemd/user"));

    expect(iso.env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    expect(iso.env.DBUS_STARTER_ADDRESS).toBeUndefined();
    expect(iso.env.DISPLAY).toBeUndefined();
    expect(iso.env.WAYLAND_DISPLAY).toBeUndefined();
  } finally {
    iso.cleanup();
    s.cleanup();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  const runScript = readFileSync(join(root, "tests/run"), "utf8");
  expect(runScript).toContain("scripts/isolate-env.sh");
  const isolateHelper = readFileSync(join(root, "scripts/isolate-env.sh"), "utf8");
  expect(isolateHelper).toContain("XDG_CONFIG_HOME");
  expect(isolateHelper).toContain("XDG_RUNTIME_DIR");
  expect(isolateHelper).toContain("unset DBUS_SESSION_BUS_ADDRESS");
  expect(isolateHelper).toContain("refusing systemctl");

  const smokeScript = readFileSync(join(root, "scripts/qml-smoke.ts"), "utf8");
  expect(smokeScript).toContain("createIsolatedEnv");
  expect(smokeScript).toContain("preserveWayland: true");
  expect(smokeScript).toContain("noSystemctl: true");
});
