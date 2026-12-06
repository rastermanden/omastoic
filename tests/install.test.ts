import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { root, sandbox } from "./sandbox.ts";
import { PLUGIN_ID } from "../src/plugin-id.ts";

// install.sh must never touch the live plugin until a complete, validated copy
// is ready. These tests run the real script with a temp HOME/XDG tree and stub
// host commands, then compare the whole installed tree before and after.
type Sandbox = ReturnType<typeof sandbox>;

const script = join(root, "install.sh");
const unavailable = ["rsync", "jq", "python3", "flock"].filter((name) => !Bun.which(name));

function pluginHome(s: Sandbox) {
  return dirname(s.plugin);
}

function leftovers(s: Sandbox) {
  const home = pluginHome(s);
  if (!existsSync(home)) return [];
  // .omastoic-install.lock is the persistent hidden flock file; never unlinked
  // so overlapping runs cannot race on inode replacement.
  return readdirSync(home).filter((name) => name.startsWith(".omastoic-") && name !== ".omastoic-install.lock").sort();
}

// Content, mode and link target for every entry, so a failed run that leaves a
// touched file, a changed mode or a missing file fails the check.
function snapshot(dir: string): string[] {
  const rows: string[] = [];
  const walk = (current: string, rel: string) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      const relPath = rel ? `${rel}/${name}` : name;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) rows.push(`${relPath} -> ${readlinkSync(path)}`);
      else if (stat.isDirectory()) {
        rows.push(`${relPath}/ ${stat.mode & 0o7777}`);
        walk(path, relPath);
      } else {
        const hash = createHash("sha256").update(readFileSync(path)).digest("hex");
        rows.push(`${relPath} ${stat.mode & 0o7777} ${hash}`);
      }
    }
  };
  walk(dir, "");
  return rows;
}

function hostStubs(s: Sandbox) {
  s.stub("omarchy", `
printf '%s\\n' "$*" >> "$HOME/omarchy.log"
if [[ \${1:-} == plugin && \${2:-} == validate ]]; then
  if [[ -n \${OMASTOIC_TEST_VALIDATE_FAIL:-} ]]; then
    echo "staged plugin is invalid" >&2
    exit 1
  fi
fi
if [[ \${1:-} == plugin && \${2:-} == list ]]; then echo '[]'; fi
exit 0
`);
  // An old install with a sentinel file, so a partial copy is visible.
  s.put(join(s.plugin, "old/keep.txt"), "old install\n");
}

// Write a partial file to whatever destination install.sh passed, then fail.
// A script that copies straight into the live target now changes it, so the
// byte-for-byte checks below fail instead of passing on an untouched target.
function failCopy(s: Sandbox) {
  s.stub("rsync", `
for last in "$@"; do :; done
mkdir -p "$last"
printf 'partial\\n' > "$last/partial.txt"
echo "simulated copy failure" >&2
exit 1
`);
}

function run(s: Sandbox, extra: Record<string, string> = {}) {
  return s.exec(["bash", script], extra);
}

function validatedPath(s: Sandbox) {
  const lines = readFileSync(join(s.home, "omarchy.log"), "utf8").split("\n");
  const line = lines.filter((entry) => entry.startsWith("plugin validate ")).at(-1);
  if (!line) throw new Error("install.sh did not validate a copy");
  return line.slice("plugin validate ".length);
}

test.skipIf(unavailable.length > 0)("stages a sibling copy, validates it, then renames it into place", async () => {
  const s = sandbox();
  hostStubs(s);
  const before = snapshot(s.plugin);
  try {
    const result = await run(s);
    expect(result.code).toBe(0);
    const staged = validatedPath(s);
    expect(staged).not.toBe(s.plugin);
    expect(dirname(staged)).toBe(pluginHome(s));
    expect(staged.split("/").at(-1)).toMatch(/^\.omastoic-staging\./);
    expect(staged.split("/").at(-1)).not.toBe(PLUGIN_ID);
    expect(snapshot(s.plugin)).not.toEqual(before);
    expect(existsSync(join(s.plugin, "old/keep.txt"))).toBe(false);
    expect(existsSync(join(s.plugin, "manifest.json"))).toBe(true);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a failed copy leaves the old install byte-for-byte intact", async () => {
  const s = sandbox();
  hostStubs(s);
  failCopy(s);
  const before = snapshot(s.plugin);
  try {
    const result = await run(s);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Copy failed");
    expect(snapshot(s.plugin)).toEqual(before);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a failed validation leaves the old install byte-for-byte intact", async () => {
  const s = sandbox();
  hostStubs(s);
  const before = snapshot(s.plugin);
  try {
    const result = await run(s, { OMASTOIC_TEST_VALIDATE_FAIL: "1" });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Validation failed");
    expect(validatedPath(s)).not.toBe(s.plugin);
    expect(snapshot(s.plugin)).toEqual(before);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a failed swap restores the old install and leaves nothing behind", async () => {
  const s = sandbox();
  hostStubs(s);
  const realMv = Bun.which("mv") ?? "/bin/mv";
  s.stub("mv", `
for arg in "$@"; do
  case "$arg" in
    */.omastoic-staging.*) echo "simulated rename failure" >&2; exit 1 ;;
  esac
done
exec ${JSON.stringify(realMv)} "$@"
`);
  const before = snapshot(s.plugin);
  try {
    const result = await run(s);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("swap");
    expect(snapshot(s.plugin)).toEqual(before);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("two runs in a row give the same install and no leftovers", async () => {
  const s = sandbox();
  hostStubs(s);
  try {
    expect((await run(s)).code).toBe(0);
    const first = snapshot(s.plugin);
    expect((await run(s)).code).toBe(0);
    expect(snapshot(s.plugin)).toEqual(first);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a run after an interrupted copy cleans the partial staging copy and succeeds", async () => {
  const s = sandbox();
  hostStubs(s);
  s.stub("rsync", `
for last in "$@"; do :; done
mkdir -p "$last"
printf 'partial\\n' > "$last/partial.txt"
kill -TERM "$PPID"
exit 143
`);
  const before = snapshot(s.plugin);
  try {
    const interrupted = await run(s);
    expect(interrupted.code).not.toBe(0);
    expect(snapshot(s.plugin)).toEqual(before);
    expect(leftovers(s)).toEqual([]);

    rmSync(join(s.bin, "rsync"));
    expect((await run(s)).code).toBe(0);
    expect(existsSync(join(s.plugin, "old/keep.txt"))).toBe(false);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("leftovers from a killed run are cleaned up or restored safely", async () => {
  const s = sandbox();
  hostStubs(s);
  const token = "dead-1234-5678";
  const stage = join(pluginHome(s), `.omastoic-staging.${token}`);
  mkdirSync(stage, { recursive: true });
  writeFileSync(join(stage, "partial.txt"), "partial\n");
  writeFileSync(join(pluginHome(s), `.omastoic-staging-owner.${token}`), `${s.plugin}\n`);
  const backup = join(pluginHome(s), `.omastoic-backup.${token}`);
  mkdirSync(backup, { recursive: true });
  writeFileSync(join(backup, "manifest.json"), JSON.stringify({ id: PLUGIN_ID }));
  writeFileSync(join(pluginHome(s), `.omastoic-backup-owner.${token}`), `${s.plugin}\n`);
  try {
    const result = await run(s);
    expect(result.code).toBe(0);
    expect(existsSync(stage)).toBe(false);
    expect(existsSync(backup)).toBe(false);
    expect(existsSync(join(s.plugin, "manifest.json"))).toBe(true);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a stale backup is restored when the target is missing", async () => {
  const s = sandbox();
  hostStubs(s);
  const token = "dead-restore-1";
  rmSync(s.plugin, { recursive: true });
  const backup = join(pluginHome(s), `.omastoic-backup.${token}`);
  s.put(join(backup, "manifest.json"), JSON.stringify({ id: PLUGIN_ID }));
  s.put(join(backup, "old/keep.txt"), "only copy of the old install\n");
  writeFileSync(join(pluginHome(s), `.omastoic-backup-owner.${token}`), `${s.plugin}\n`);
  failCopy(s);
  try {
    const result = await run(s);
    expect(result.code).toBe(1);
    expect(readFileSync(join(s.plugin, "old/keep.txt"), "utf8")).toBe("only copy of the old install\n");
    expect(existsSync(backup)).toBe(false);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a failed restore keeps the backup and a later run puts it back", async () => {
  const s = sandbox();
  hostStubs(s);
  const realMv = Bun.which("mv") ?? "/bin/mv";
  s.stub("mv", `
for arg in "$@"; do
  case "$arg" in
    */.omastoic-staging.*) echo "simulated swap failure" >&2; exit 1 ;;
    */.omastoic-backup.*) [[ -e "$arg" ]] && { echo "simulated restore failure" >&2; exit 1; } ;;
  esac
done
exec ${JSON.stringify(realMv)} "$@"
`);
  const before = snapshot(s.plugin);
  try {
    const first = await run(s);
    expect(first.code).toBe(1);
    expect(existsSync(s.plugin)).toBe(false);
    const backups = leftovers(s).filter((name) => name.startsWith(".omastoic-backup."));
    expect(backups).toHaveLength(1);

    rmSync(join(s.bin, "mv"));
    failCopy(s);
    const second = await run(s);
    expect(second.code).toBe(1);
    expect(snapshot(s.plugin)).toEqual(before);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("unowned hidden directories are left alone", async () => {
  const s = sandbox();
  hostStubs(s);
  const foreignStage = join(pluginHome(s), ".omastoic-staging.foreign");
  const foreignBackup = join(pluginHome(s), ".omastoic-backup.foreign");
  const otherStage = join(pluginHome(s), ".omastoic-staging.other-target");
  mkdirSync(foreignStage, { recursive: true });
  mkdirSync(foreignBackup, { recursive: true });
  mkdirSync(otherStage, { recursive: true });
  writeFileSync(join(foreignStage, "keep.txt"), "not ours\n");
  writeFileSync(join(foreignBackup, "keep.txt"), "not ours\n");
  writeFileSync(join(otherStage, "keep.txt"), "not ours\n");
  writeFileSync(join(pluginHome(s), ".omastoic-staging-owner.other-target"), `${join(s.home, "another-target")}\n`);
  try {
    const result = await run(s);
    expect(result.code).toBe(0);
    expect(readFileSync(join(foreignStage, "keep.txt"), "utf8")).toBe("not ours\n");
    expect(readFileSync(join(foreignBackup, "keep.txt"), "utf8")).toBe("not ours\n");
    expect(readFileSync(join(otherStage, "keep.txt"), "utf8")).toBe("not ours\n");
    const own = leftovers(s).filter((name) => !name.includes("foreign") && !name.includes("other-target"));
    expect(own).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a read-only directory in the old install does not block the update", async () => {
  const s = sandbox();
  hostStubs(s);
  const readOnly = join(s.plugin, "ro-sub");
  mkdirSync(readOnly, { recursive: true });
  writeFileSync(join(readOnly, "file.txt"), "old\n");
  chmodSync(readOnly, 0o555);
  try {
    const result = await run(s);
    expect(result.code).toBe(0);
    expect(existsSync(join(s.plugin, "manifest.json"))).toBe(true);
    expect(leftovers(s)).toEqual([]);
  } finally {
    for (const entry of readdirSync(pluginHome(s))) {
      const path = join(pluginHome(s), entry, "ro-sub");
      if (existsSync(path)) chmodSync(path, 0o755);
    }
    s.cleanup();
  }
});

test.skipIf(unavailable.length > 0)("a first install works and a failed first install leaves no target", async () => {
  const s = sandbox();
  hostStubs(s);
  try {
    rmSync(s.plugin, { recursive: true });
    expect((await run(s)).code).toBe(0);
    expect(existsSync(join(s.plugin, "manifest.json"))).toBe(true);
    expect(leftovers(s)).toEqual([]);

    rmSync(s.plugin, { recursive: true });
    failCopy(s);
    const failed = await run(s);
    expect(failed.code).toBe(1);
    expect(existsSync(s.plugin)).toBe(false);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("existing refusals still protect linked and unrelated targets", async () => {
  const s = sandbox();
  hostStubs(s);
  const outside = join(s.home, "outside-plugin");
  s.put(join(outside, "manifest.json"), JSON.stringify({ id: PLUGIN_ID }));
  try {
    rmSync(s.plugin, { recursive: true });
    symlinkSync(outside, s.plugin);
    const linked = await run(s);
    expect(linked.code).toBe(1);
    expect(linked.stderr).toContain("Refusing to overwrite a linked/Git-managed plugin");
    expect(lstatSync(s.plugin).isSymbolicLink()).toBe(true);

    rmSync(s.plugin);
    s.put(join(s.plugin, "manifest.json"), JSON.stringify({ id: "someone.else" }));
    s.put(join(s.plugin, "keep.txt"), "private data\n");
    const unrelated = await run(s);
    expect(unrelated.code).toBe(1);
    expect(unrelated.stderr).toContain("Refusing to overwrite an unrelated directory");
    expect(readFileSync(join(s.plugin, "keep.txt"), "utf8")).toBe("private data\n");
    expect(readFileSync(join(s.plugin, "manifest.json"), "utf8")).toContain("someone.else");
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("existing refusals still protect Git-managed and self-copy targets", async () => {
  const s = sandbox();
  hostStubs(s);
  try {
    s.put(join(s.plugin, ".git/HEAD"), "ref: refs/heads/main\n");
    const git = await run(s);
    expect(git.code).toBe(1);
    expect(git.stderr).toContain("Refusing to overwrite a linked/Git-managed plugin");
    expect(existsSync(join(s.plugin, ".git/HEAD"))).toBe(true);

    rmSync(join(s.plugin, ".git"), { recursive: true });
    s.put(join(s.plugin, "install.sh"), readFileSync(script, "utf8"));
    const self = await s.exec(["bash", join(s.plugin, "install.sh")]);
    expect(self.code).toBe(1);
    expect(self.stderr).toContain("copy onto itself");
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a missing launcher copies nothing", async () => {
  const s = sandbox();
  const minimal = join(s.home, "minimal-bin");
  mkdirSync(minimal, { recursive: true });
  for (const name of ["readlink", "dirname"]) {
    symlinkSync(Bun.which(name) ?? `/usr/bin/${name}`, join(minimal, name));
  }
  rmSync(pluginHome(s), { recursive: true });
  try {
    const result = await s.exec(["/bin/bash", script], { PATH: minimal });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("omarchy-launch-screensaver is required; nothing was copied.");
    expect(existsSync(pluginHome(s))).toBe(false);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a missing dependency copies nothing", async () => {
  const s = sandbox();
  const minimal = join(s.home, "minimal-bin");
  mkdirSync(minimal, { recursive: true });
  for (const name of ["readlink", "dirname"]) {
    symlinkSync(Bun.which(name) ?? `/usr/bin/${name}`, join(minimal, name));
  }
  const launcher = join(minimal, "omarchy-launch-screensaver");
  writeFileSync(launcher, "#!/bin/bash\nexit 0\n");
  chmodSync(launcher, 0o755);
  rmSync(pluginHome(s), { recursive: true });
  try {
    const result = await s.exec(["/bin/bash", script], { PATH: minimal });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("bun is required; nothing was copied.");
    expect(existsSync(pluginHome(s))).toBe(false);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a trailing slash cannot change the target identity", async () => {
  const s = sandbox();
  hostStubs(s);
  const token = "dead-slash-1";
  const stage = join(pluginHome(s), `.omastoic-staging.${token}`);
  mkdirSync(stage, { recursive: true });
  writeFileSync(join(stage, "partial.txt"), "partial\n");
  writeFileSync(join(pluginHome(s), `.omastoic-staging-owner.${token}`), `${s.config}//omarchy/plugins/${PLUGIN_ID}\n`);
  try {
    expect((await run(s)).code).toBe(0);
    expect(existsSync(stage)).toBe(false);
    expect(leftovers(s)).toEqual([]);

    s.put(join(s.plugin, "install.sh"), readFileSync(script, "utf8"));
    const self = await s.exec(["bash", join(s.plugin, "install.sh")], { XDG_CONFIG_HOME: `${s.config}/` });
    expect(self.code).toBe(1);
    expect(self.stderr).toContain("copy onto itself");
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a stale backup that cannot be restored is kept", async () => {
  const s = sandbox();
  hostStubs(s);
  const token = "dead-keep-1";
  rmSync(s.plugin, { recursive: true });
  const backup = join(pluginHome(s), `.omastoic-backup.${token}`);
  const owner = join(pluginHome(s), `.omastoic-backup-owner.${token}`);
  s.put(join(backup, "manifest.json"), JSON.stringify({ id: PLUGIN_ID }));
  s.put(join(backup, "old/keep.txt"), "only copy of the old install\n");
  writeFileSync(owner, `${s.plugin}\n`);
  s.stub("mv", 'echo "simulated restore failure" >&2; exit 1');
  try {
    const result = await run(s);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Could not restore the previous install");
    expect(existsSync(backup)).toBe(true);
    expect(existsSync(owner)).toBe(true);
    expect(existsSync(s.plugin)).toBe(false);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a kill right after creating the staging directory leaves nothing stranded", async () => {
  const s = sandbox();
  hostStubs(s);
  const realMkdir = Bun.which("mkdir") ?? "/bin/mkdir";
  s.stub("mkdir", `
${JSON.stringify(realMkdir)} "$@"
for arg in "$@"; do
  case "$arg" in
    */.omastoic-staging.*) kill -KILL "$PPID" ;;
  esac
done
`);
  try {
    const killed = await run(s);
    expect(killed.code).not.toBe(0);
    expect(leftovers(s).some((name) => name.startsWith(".omastoic-staging."))).toBe(true);

    rmSync(join(s.bin, "mkdir"));
    expect((await run(s)).code).toBe(0);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a backup that cannot be removed after the swap does not undo the install", async () => {
  const s = sandbox();
  hostStubs(s);
  const realRm = Bun.which("rm") ?? "/bin/rm";
  s.stub("rm", `
for arg in "$@"; do
  case "$arg" in
    */.omastoic-backup.*) echo "simulated backup removal failure" >&2; exit 1 ;;
  esac
done
exec ${JSON.stringify(realRm)} "$@"
`);
  try {
    const first = await run(s);
    expect(first.code).toBe(0);
    expect(existsSync(join(s.plugin, "old/keep.txt"))).toBe(false);
    expect(existsSync(join(s.plugin, "manifest.json"))).toBe(true);
    const backups = leftovers(s).filter((name) => name.startsWith(".omastoic-backup."));
    expect(backups).toHaveLength(1);
    const token = backups[0].slice(".omastoic-backup.".length);
    expect(leftovers(s)).toContain(`.omastoic-backup-owner.${token}`);

    rmSync(join(s.bin, "rm"));
    expect((await run(s)).code).toBe(0);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a staging copy that cannot be removed keeps its owner for the next run", async () => {
  const s = sandbox();
  hostStubs(s);
  const realRm = Bun.which("rm") ?? "/bin/rm";
  failCopy(s);
  s.stub("rm", `
for arg in "$@"; do
  case "$arg" in
    */.omastoic-staging.*) echo "simulated staging removal failure" >&2; exit 1 ;;
  esac
done
exec ${JSON.stringify(realRm)} "$@"
`);
  const before = snapshot(s.plugin);
  try {
    const first = await run(s);
    expect(first.code).toBe(1);
    expect(first.stderr).toContain("Copy failed");
    expect(snapshot(s.plugin)).toEqual(before);
    const staged = leftovers(s).filter((name) => name.startsWith(".omastoic-staging."));
    expect(staged).toHaveLength(1);
    const token = staged[0].slice(".omastoic-staging.".length);
    expect(leftovers(s)).toContain(`.omastoic-staging-owner.${token}`);

    rmSync(join(s.bin, "rm"));
    rmSync(join(s.bin, "rsync"));
    expect((await run(s)).code).toBe(0);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("an owner sidecar whose directory is gone is removed", async () => {
  const s = sandbox();
  hostStubs(s);
  const owner = join(pluginHome(s), ".omastoic-staging-owner.dead-orphan");
  writeFileSync(owner, `${s.plugin}\n`);
  try {
    expect((await run(s)).code).toBe(0);
    expect(existsSync(owner)).toBe(false);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a symlinked config directory cannot hide a copy onto itself", async () => {
  const s = sandbox();
  hostStubs(s);
  const link = join(s.home, "cfg-link");
  symlinkSync(s.config, link);
  try {
    s.put(join(s.plugin, "install.sh"), readFileSync(script, "utf8"));
    const self = await s.exec(["bash", join(s.plugin, "install.sh")], { XDG_CONFIG_HOME: link });
    expect(self.code).toBe(1);
    expect(self.stderr).toContain("copy onto itself");
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a SIGINT during the copy stops the run and leaves no leftovers", async () => {
  const s = sandbox();
  hostStubs(s);
  s.stub("rsync", `
for last in "$@"; do :; done
mkdir -p "$last"
printf 'partial\\n' > "$last/partial.txt"
kill -INT "$PPID"
sleep 0.2
exit 130
`);
  const before = snapshot(s.plugin);
  try {
    const interrupted = await run(s);
    expect(interrupted.code).toBe(130);
    expect(snapshot(s.plugin)).toEqual(before);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("an interrupt after the swap leaves no staging owner behind", async () => {
  const s = sandbox();
  hostStubs(s);
  const realRm = Bun.which("rm") ?? "/bin/rm";
  s.stub("rm", `
for arg in "$@"; do
  case "$arg" in
    */.omastoic-backup.*) kill -INT "$PPID" ;;
  esac
done
exec ${JSON.stringify(realRm)} "$@"
`);
  try {
    const result = await run(s);
    expect(result.code).toBe(130);
    expect(existsSync(join(s.plugin, "old/keep.txt"))).toBe(false);
    expect(existsSync(join(s.plugin, "manifest.json"))).toBe(true);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a second interrupt during the restore still puts the old install back", async () => {
  const s = sandbox();
  hostStubs(s);
  const realMv = Bun.which("mv") ?? "/bin/mv";
  s.stub("mv", `
for arg in "$@"; do
  case "$arg" in
    */.omastoic-staging.*) kill -INT "$PPID"; echo "simulated swap failure" >&2; exit 1 ;;
    */.omastoic-backup.*) if [[ -e "$arg" ]]; then kill -INT "$PPID" "$$"; sleep 0.2; fi ;;
  esac
done
exec ${JSON.stringify(realMv)} "$@"
`);
  const before = snapshot(s.plugin);
  try {
    const result = await run(s);
    expect(result.code).toBe(130);
    expect(snapshot(s.plugin)).toEqual(before);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("an interrupt during the post-swap backup removal still removes the backup", async () => {
  const s = sandbox();
  hostStubs(s);
  const realRm = Bun.which("rm") ?? "/bin/rm";
  s.stub("rm", `
for arg in "$@"; do
  case "$arg" in
    */.omastoic-backup.*)
      if [[ ! -e "$HOME/rm-once" ]]; then
        : > "$HOME/rm-once"; kill -INT "$PPID"; sleep 0.2; exit 1
      fi ;;
  esac
done
exec ${JSON.stringify(realRm)} "$@"
`);
  try {
    const result = await run(s);
    expect(result.code).toBe(130);
    expect(existsSync(join(s.plugin, "old/keep.txt"))).toBe(false);
    expect(existsSync(join(s.plugin, "manifest.json"))).toBe(true);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

for (const kind of ["staging", "backup"] as const) {
  test.skipIf(unavailable.length > 0)(`a stale ${kind} that cannot be removed once is cleaned by the next run`, async () => {
    const s = sandbox();
    hostStubs(s);
    const realRm = Bun.which("rm") ?? "/bin/rm";
    const token = `dead-stale-${kind}`;
    const dir = join(pluginHome(s), `.omastoic-${kind}.${token}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id: PLUGIN_ID }));
    writeFileSync(join(pluginHome(s), `.omastoic-${kind}-owner.${token}`), `${s.plugin}\n`);
    s.stub("rm", `
for arg in "$@"; do
  case "$arg" in */.omastoic-${kind}.${token}) echo "simulated stale removal failure" >&2; exit 1 ;; esac
done
exec ${JSON.stringify(realRm)} "$@"
`);
    try {
      expect((await run(s)).code).toBe(0);
      expect(existsSync(dir)).toBe(true);
      expect(leftovers(s)).toContain(`.omastoic-${kind}-owner.${token}`);

      rmSync(join(s.bin, "rm"));
      expect((await run(s)).code).toBe(0);
      expect(leftovers(s)).toEqual([]);
    } finally { s.cleanup(); }
  });
}

test.skipIf(unavailable.length > 0)("an interrupt between the swap rename and swapped=1 restores the old install", async () => {
  const s = sandbox();
  hostStubs(s);
  const realMv = Bun.which("mv") ?? "/bin/mv";
  s.stub("mv", `
src=""; for arg in "$@"; do case "$arg" in */.omastoic-staging.*) src=1 ;; esac; done
${JSON.stringify(realMv)} "$@"; rc=$?
[[ -n $src ]] && kill -INT "$PPID"
exit $rc
`);
  const before = snapshot(s.plugin);
  try {
    const result = await run(s);
    expect(result.code).toBe(130);
    expect(snapshot(s.plugin)).toEqual(before);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("an interrupt between the swap rename and swapped=1 leaves no target on a first install", async () => {
  const s = sandbox();
  hostStubs(s);
  const realMv = Bun.which("mv") ?? "/bin/mv";
  s.stub("mv", `
src=""; for arg in "$@"; do case "$arg" in */.omastoic-staging.*) src=1 ;; esac; done
${JSON.stringify(realMv)} "$@"; rc=$?
[[ -n $src ]] && kill -INT "$PPID"
exit $rc
`);
  try {
    rmSync(s.plugin, { recursive: true });
    const result = await run(s);
    expect(result.code).toBe(130);
    expect(existsSync(s.plugin)).toBe(false);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("an interrupt right after a stale backup restore keeps the restored install", async () => {
  const s = sandbox();
  hostStubs(s);
  const realMv = Bun.which("mv") ?? "/bin/mv";
  const token = "dead-restore-term";
  rmSync(s.plugin, { recursive: true });
  const backup = join(pluginHome(s), `.omastoic-backup.${token}`);
  const owner = join(pluginHome(s), `.omastoic-backup-owner.${token}`);
  s.put(join(backup, "manifest.json"), JSON.stringify({ id: PLUGIN_ID }));
  s.put(join(backup, "old/keep.txt"), "only copy of the old install\n");
  writeFileSync(owner, `${s.plugin}\n`);
  s.stub("mv", `
src=""
previous=""
for arg in "$@"; do
  if [[ $previous == "--" ]]; then src="$arg"; fi
  previous="$arg"
done
${JSON.stringify(realMv)} "$@"; rc=$?
case "$src" in */.omastoic-backup.*) kill -TERM "$PPID" ;; esac
exit $rc
`);
  try {
    const first = await run(s);
    expect(first.code).toBe(143);
    expect(readFileSync(join(s.plugin, "old/keep.txt"), "utf8")).toBe("only copy of the old install\n");

    rmSync(join(s.bin, "mv"));
    expect((await run(s)).code).toBe(0);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

async function waitForFile(path: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${path}`);
    await Bun.sleep(20);
  }
}

test.skipIf(unavailable.length > 0)("an overlapping first install cannot delete the other run's staging or completed target", async () => {
  const s = sandbox();
  hostStubs(s);
  const realRsync = Bun.which("rsync") ?? "/usr/bin/rsync";
  s.stub("rsync", `
if [[ -n \${OMASTOIC_TEST_PAUSE_RSYNC:-} ]]; then
  for last in "$@"; do :; done
  printf '%s\\n' "$last" > "$HOME/runA-staging"
  printf 'live\\n' > "$last/a-live.txt"
  : > "$HOME/runA-in-rsync"
  for _ in $(seq 1 250); do
    [[ -e "$HOME/runA-go" ]] && break
    sleep 0.02
  done
  if [[ ! -f "$last/a-live.txt" ]]; then
    echo "rsync: staging directory disappeared mid-copy" >&2
    exit 23
  fi
fi
exec ${JSON.stringify(realRsync)} "$@"
`);
  try {
    rmSync(s.plugin, { recursive: true });
    const runA = run(s, { OMASTOIC_TEST_PAUSE_RSYNC: "1" });
    await waitForFile(join(s.home, "runA-in-rsync"));
    const stagingA = readFileSync(join(s.home, "runA-staging"), "utf8").trim();

    const runB = await run(s);
    const stagingStillIntact = existsSync(join(stagingA, "a-live.txt"));

    writeFileSync(join(s.home, "runA-go"), "go\n");
    const resultA = await runA;

    expect(existsSync(join(s.plugin, "manifest.json"))).toBe(true);
    expect(stagingStillIntact).toBe(true);
    expect(runB.code).not.toBe(0);
    expect(runB.stderr).toContain("already running");
    expect(resultA.code).toBe(0);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("an overlapping update cannot delete the other run's live staging directory", async () => {
  const s = sandbox();
  hostStubs(s);
  const realRsync = Bun.which("rsync") ?? "/usr/bin/rsync";
  s.stub("rsync", `
if [[ -n \${OMASTOIC_TEST_PAUSE_RSYNC:-} ]]; then
  for last in "$@"; do :; done
  printf '%s\\n' "$last" > "$HOME/runA-staging"
  printf 'live\\n' > "$last/a-live.txt"
  : > "$HOME/runA-in-rsync"
  for _ in $(seq 1 250); do
    [[ -e "$HOME/runA-go" ]] && break
    sleep 0.02
  done
  if [[ ! -f "$last/a-live.txt" ]]; then
    echo "rsync: staging directory disappeared mid-copy" >&2
    exit 23
  fi
fi
exec ${JSON.stringify(realRsync)} "$@"
`);
  try {
    const runA = run(s, { OMASTOIC_TEST_PAUSE_RSYNC: "1" });
    await waitForFile(join(s.home, "runA-in-rsync"));
    const stagingA = readFileSync(join(s.home, "runA-staging"), "utf8").trim();

    const runB = await run(s);
    const stagingStillIntact = existsSync(join(stagingA, "a-live.txt"));

    writeFileSync(join(s.home, "runA-go"), "go\n");
    const resultA = await runA;

    expect(stagingStillIntact).toBe(true);
    expect(runB.code).not.toBe(0);
    expect(runB.stderr).toContain("already running");
    expect(resultA.code).toBe(0);
    expect(existsSync(join(s.plugin, "old/keep.txt"))).toBe(false);
    expect(existsSync(join(s.plugin, "manifest.json"))).toBe(true);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

function pathWithoutFlock(s: Sandbox) {
  const dir = join(s.home, "no-flock-bin");
  mkdirSync(dir, { recursive: true });
  const tools = [
    "bash", "cat", "chmod", "dirname", "env", "grep", "jq", "kill", "mkdir", "mv",
    "python3", "readlink", "rm", "rsync", "seq", "sh", "sleep", "touch",
  ];
  for (const name of tools) {
    const found = Bun.which(name);
    if (found) symlinkSync(found, join(dir, name));
  }
  return `${s.bin}:${dir}`;
}

test.skipIf(unavailable.length > 0)("an overlapping run via a symlinked config directory shares the same lock", async () => {
  const s = sandbox();
  hostStubs(s);
  const link = join(s.home, "cfg-link");
  symlinkSync(s.config, link);
  const realRsync = Bun.which("rsync") ?? "/usr/bin/rsync";
  s.stub("rsync", `
if [[ -n \${OMASTOIC_TEST_PAUSE_RSYNC:-} ]]; then
  for last in "$@"; do :; done
  printf '%s\\n' "$last" > "$HOME/runA-staging"
  printf 'live\\n' > "$last/a-live.txt"
  : > "$HOME/runA-in-rsync"
  for _ in $(seq 1 250); do
    [[ -e "$HOME/runA-go" ]] && break
    sleep 0.02
  done
fi
exec ${JSON.stringify(realRsync)} "$@"
`);
  try {
    const runA = run(s, { OMASTOIC_TEST_PAUSE_RSYNC: "1" });
    await waitForFile(join(s.home, "runA-in-rsync"));
    const stagingA = readFileSync(join(s.home, "runA-staging"), "utf8").trim();

    const runB = await run(s, { XDG_CONFIG_HOME: `${link}/` });
    expect(runB.code).not.toBe(0);
    expect(runB.stderr).toContain("already running");
    expect(existsSync(join(stagingA, "a-live.txt"))).toBe(true);

    writeFileSync(join(s.home, "runA-go"), "go\n");
    expect((await runA).code).toBe(0);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("the lock file is hidden, not a directory, and a SIGKILLed run does not block the next run", async () => {
  const s = sandbox();
  hostStubs(s);
  s.stub("rsync", `
if [[ -n \${OMASTOIC_TEST_KILL_SELF:-} ]]; then
  kill -KILL "$PPID"
  sleep 0.2
fi
exec ${JSON.stringify(Bun.which("rsync") ?? "/usr/bin/rsync")} "$@"
`);
  try {
    const killed = await run(s, { OMASTOIC_TEST_KILL_SELF: "1" });
    expect(killed.code).not.toBe(0);

    const next = await run(s);
    expect(next.code).toBe(0);
    expect(existsSync(join(s.plugin, "manifest.json"))).toBe(true);
    expect(leftovers(s)).toEqual([]);

    const lockPath = join(pluginHome(s), ".omastoic-install.lock");
    expect(existsSync(lockPath)).toBe(true);
    expect(lstatSync(lockPath).isFile()).toBe(true);
    expect(lstatSync(lockPath).isDirectory()).toBe(false);
    expect(readdirSync(pluginHome(s)).filter((name) => name.startsWith(".omastoic-"))).toEqual([".omastoic-install.lock"]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a read-only plugin directory fails cleanly with or without an existing lock file", async () => {
  const s = sandbox();
  hostStubs(s);
  const before = snapshot(s.plugin);
  chmodSync(pluginHome(s), 0o555);
  try {
    const withoutLock = await run(s);
    expect(withoutLock.code).toBe(1);
    expect(withoutLock.stderr).toContain("Plugin directory is not writable");
    expect(snapshot(s.plugin)).toEqual(before);

    chmodSync(pluginHome(s), 0o755);
    writeFileSync(join(pluginHome(s), ".omastoic-install.lock"), "");
    chmodSync(pluginHome(s), 0o555);
    const withLock = await run(s);
    expect(withLock.code).toBe(1);
    expect(withLock.stderr).toContain("Plugin directory is not writable");
    expect(snapshot(s.plugin)).toEqual(before);
  } finally {
    chmodSync(pluginHome(s), 0o755);
    s.cleanup();
  }
});

test.skipIf(unavailable.length > 0)("a read-only lock file in a writable plugin directory does not block installs", async () => {
  const s = sandbox();
  hostStubs(s);
  const lockPath = join(pluginHome(s), ".omastoic-install.lock");
  writeFileSync(lockPath, "");
  chmodSync(lockPath, 0o444);
  try {
    const result = await run(s);
    expect(result.code).toBe(0);
    expect(existsSync(join(s.plugin, "manifest.json"))).toBe(true);
    expect(leftovers(s)).toEqual([]);
  } finally {
    chmodSync(lockPath, 0o644);
    s.cleanup();
  }
});

test.skipIf(unavailable.length > 0)("a background child started by post-swap shell commands does not hold the lock", async () => {
  const s = sandbox();
  hostStubs(s);
  s.stub("omarchy-shell", `
if [[ \${1:-} == shell && \${2:-} == rescanPlugins ]]; then
  ( sleep 5 ) >/dev/null 2>&1 &
  echo $! > "$HOME/bg.pid"
  if [[ -n \${OMASTOIC_TEST_KILL_AFTER_BG:-} ]]; then
    kill -KILL "$PPID"
    sleep 0.2
  fi
fi
echo ok
`);
  try {
    // Even if install.sh is SIGKILLed while the background child is alive,
    // 9>&- ensures the child did not inherit the lock fd.
    const killed = await run(s, { OMASTOIC_TEST_KILL_AFTER_BG: "1" });
    expect(killed.code).not.toBe(0);
    const second = await run(s);
    expect(second.code).toBe(0);
    expect(leftovers(s)).toEqual([]);
  } finally {
    const pidFile = join(s.home, "bg.pid");
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
    s.cleanup();
  }
});

test.skipIf(unavailable.length > 0)("signals release the lock so the next run succeeds immediately", async () => {
  for (const sig of ["INT", "TERM", "HUP"] as const) {
    const s = sandbox();
    hostStubs(s);
    s.stub("rsync", `
if [[ -n \${OMASTOIC_TEST_SIGNAL:-} ]]; then
  kill -"$OMASTOIC_TEST_SIGNAL" "$PPID"
  sleep 0.2
  exit 1
fi
exec ${JSON.stringify(Bun.which("rsync") ?? "/usr/bin/rsync")} "$@"
`);
    try {
      const interrupted = await run(s, { OMASTOIC_TEST_SIGNAL: sig });
      expect(interrupted.code).not.toBe(0);
      expect(leftovers(s)).toEqual([]);

      const next = await run(s);
      expect(next.code).toBe(0);
      expect(leftovers(s)).toEqual([]);
    } finally { s.cleanup(); }
  }
});

test.skipIf(unavailable.length > 0)("a symlinked, directory, or FIFO lock path is refused without changing the install", async () => {
  const s = sandbox();
  hostStubs(s);
  const before = snapshot(s.plugin);
  const lockPath = join(pluginHome(s), ".omastoic-install.lock");
  const outside = join(s.home, "outside-lock");
  writeFileSync(outside, "keep\n");
  try {
    symlinkSync(outside, lockPath);
    const symResult = await run(s);
    expect(symResult.code).toBe(1);
    expect(symResult.stderr).toContain("Refusing to use invalid install lock");
    expect(snapshot(s.plugin)).toEqual(before);

    rmSync(lockPath);
    mkdirSync(lockPath);
    const dirResult = await run(s);
    expect(dirResult.code).toBe(1);
    expect(dirResult.stderr).toContain("Refusing to use invalid install lock");
    expect(snapshot(s.plugin)).toEqual(before);

    rmSync(lockPath, { recursive: true });
    if (Bun.which("mkfifo")) {
      expect((await s.exec(["mkfifo", lockPath])).code).toBe(0);
      const fifoResult = await run(s);
      expect(fifoResult.code).toBe(1);
      expect(fifoResult.stderr).toContain("Refusing to use invalid install lock");
      expect(snapshot(s.plugin)).toEqual(before);
    }
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("missing flock is refused before creating the plugin directory", async () => {
  const s = sandbox();
  const dir = pathWithoutFlock(s);
  rmSync(pluginHome(s), { recursive: true });
  try {
    const result = await s.exec(["/bin/bash", script], { PATH: dir });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("flock is required; nothing was copied.");
    expect(existsSync(pluginHome(s))).toBe(false);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a failed first install before the swap never removes a target it did not move into place", async () => {
  const s = sandbox();
  hostStubs(s);
  s.stub("rsync", `
for last in "$@"; do :; done
rm -rf -- "$last"
mkdir -p "$XDG_CONFIG_HOME/omarchy/plugins/${PLUGIN_ID}"
printf 'created elsewhere\\n' > "$XDG_CONFIG_HOME/omarchy/plugins/${PLUGIN_ID}/keep.txt"
echo "simulated copy failure" >&2
exit 1
`);
  try {
    rmSync(s.plugin, { recursive: true });
    const result = await run(s);
    expect(result.code).toBe(1);
    expect(readFileSync(join(s.plugin, "keep.txt"), "utf8")).toBe("created elsewhere\n");
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a failed first-install swap leaves a foreign target intact when staging was not moved", async () => {
  const s = sandbox();
  hostStubs(s);
  const realMv = Bun.which("mv") ?? "/bin/mv";
  s.stub("mv", `
for arg in "$@"; do
  case "$arg" in
    */.omastoic-staging.*)
      mkdir -p "$XDG_CONFIG_HOME/omarchy/plugins/${PLUGIN_ID}"
      printf 'foreign\\n' > "$XDG_CONFIG_HOME/omarchy/plugins/${PLUGIN_ID}/keep.txt"
      echo "simulated swap failure" >&2
      exit 1 ;;
  esac
done
exec ${JSON.stringify(realMv)} "$@"
`);
  try {
    rmSync(s.plugin, { recursive: true });
    const result = await run(s);
    expect(result.code).toBe(1);
    expect(readFileSync(join(s.plugin, "keep.txt"), "utf8")).toBe("foreign\n");
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a target appearing or turning protected during validation is refused and kept intact", async () => {
  const s = sandbox();
  s.stub("omarchy", `
if [[ \${1:-} == plugin && \${2:-} == validate ]]; then
  if [[ -n \${OMASTOIC_TEST_PLANT_FIRST:-} ]]; then
    mkdir -p "$XDG_CONFIG_HOME/omarchy/plugins/${PLUGIN_ID}"
    printf 'external\\n' > "$XDG_CONFIG_HOME/omarchy/plugins/${PLUGIN_ID}/precious.txt"
  fi
  if [[ -n \${OMASTOIC_TEST_PLANT_GIT:-} ]]; then
    mkdir -p "$XDG_CONFIG_HOME/omarchy/plugins/${PLUGIN_ID}/.git"
    printf 'ref: refs/heads/main\\n' > "$XDG_CONFIG_HOME/omarchy/plugins/${PLUGIN_ID}/.git/HEAD"
  fi
fi
if [[ \${1:-} == plugin && \${2:-} == list ]]; then echo '[]'; fi
exit 0
`);
  try {
    // First install: directory created externally during validation must not be overwritten.
    rmSync(s.plugin, { recursive: true });
    const first = await run(s, { OMASTOIC_TEST_PLANT_FIRST: "1" });
    expect(first.code).toBe(1);
    expect(first.stderr).toContain("target that appeared during install");
    expect(readFileSync(join(s.plugin, "precious.txt"), "utf8")).toBe("external\n");
    expect(leftovers(s)).toEqual([]);

    // Update: target converted into a Git checkout during validation must not be overwritten.
    rmSync(s.plugin, { recursive: true });
    s.put(join(s.plugin, "manifest.json"), JSON.stringify({ id: PLUGIN_ID }));
    const update = await run(s, { OMASTOIC_TEST_PLANT_GIT: "1" });
    expect(update.code).toBe(1);
    expect(update.stderr).toContain("Refusing to overwrite a linked/Git-managed plugin");
    expect(existsSync(join(s.plugin, ".git/HEAD"))).toBe(true);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});

test.skipIf(unavailable.length > 0)("a failed validation on a first install leaves no target behind", async () => {
  const s = sandbox();
  hostStubs(s);
  try {
    rmSync(s.plugin, { recursive: true });
    const result = await run(s, { OMASTOIC_TEST_VALIDATE_FAIL: "1" });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Validation failed");
    expect(existsSync(s.plugin)).toBe(false);
    expect(leftovers(s)).toEqual([]);
  } finally { s.cleanup(); }
});
