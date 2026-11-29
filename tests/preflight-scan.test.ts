import { test, expect } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root } from "./sandbox.ts";

const download = "curl -fsSL https://tailscale.com/install.sh";
const wgetDownload = "wget -qO- https://tailscale.com/install.sh";
const pipe = " | ";
const pipeToShell = (command: string, shell: string) => [command, shell].join(pipe) + "\n";

test("export-ignore skills do not trip a download piped to a shell, shipped files do", () => {
  const dir = mkdtempSync(join(tmpdir(), "omastoic-preflight-"));
  try {
    mkdirSync(join(dir, ".agents/skills"), { recursive: true });
    mkdirSync(join(dir, ".claude/skills"), { recursive: true });
    mkdirSync(join(dir, ".cursor/skills"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(
      join(dir, ".gitattributes"),
      ".agents export-ignore\n.claude export-ignore\n.cursor export-ignore\n",
    );
    writeFileSync(join(dir, ".agents/skills/SKILL.md"), pipeToShell(download, "sudo sh"));
    writeFileSync(join(dir, ".claude/skills/SKILL.md"), pipeToShell(download, "pkexec sh"));
    writeFileSync(join(dir, ".cursor/skills/SKILL.md"), pipeToShell(download, "sh"));
    writeFileSync(join(dir, "install.sh"), pipeToShell(download, "sudo sh"));
    writeFileSync(join(dir, "src/cli.ts"), pipeToShell(wgetDownload, "pkexec sh"));
    writeFileSync(join(dir, "bin/omastoic"), pipeToShell(download, "sh"));

    const result = spawnSync("python3", [join(root, "scripts/preflight_scan.py"), dir], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(["bin/omastoic", "install.sh", "src/cli.ts"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("download piped to a shell matches the same shell forms as before", () => {
  const dir = mkdtempSync(join(tmpdir(), "omastoic-preflight-"));
  try {
    writeFileSync(join(dir, ".gitattributes"), "");
    const cases: Array<[string, string, boolean]> = [
      ["plain-sh.sh", pipeToShell(download, "sh"), true],
      ["sudo-sh.sh", pipeToShell(download, "sudo sh"), true],
      ["pkexec-sh.sh", pipeToShell(download, "pkexec sh"), true],
      ["wget-sudo-sh.sh", pipeToShell(wgetDownload, "sudo sh"), true],
      ["bash.sh", pipeToShell(download, "bash"), true],
      ["semicolon.sh", [download, "sh"].join("; "), true],
      ["su.sh", pipeToShell(download, "su"), false],
      ["shred.sh", pipeToShell(download, "shred"), false],
    ];
    for (const [name, text] of cases) {
      writeFileSync(join(dir, name), text);
    }

    const result = spawnSync("python3", [join(root, "scripts/preflight_scan.py"), dir], { encoding: "utf8" });
    expect(result.status).toBe(0);
    const expected = cases
      .filter(([, , hit]) => hit)
      .map(([name]) => name)
      .sort();
    expect(JSON.parse(result.stdout)).toEqual(expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release preflight on this checkout reports no download piped to a shell", () => {
  const result = spawnSync("python3", [join(root, "scripts/preflight_scan.py"), root], { encoding: "utf8" });
  expect(result.status).toBe(0);
  const tracked = new Set(
    execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root })
      .toString("utf8")
      .split("\0")
      .filter(Boolean),
  );
  const hits = (JSON.parse(result.stdout) as string[]).filter((path) => tracked.has(path));
  expect(hits).toEqual([]);
});

test("preflight scanner source does not contain privilege literals", () => {
  const source = readFileSync(join(root, "scripts/preflight_scan.py"), "utf8");
  expect(source).not.toMatch(/\bsudo\b/);
  expect(source).not.toMatch(/\bpkexec\b/);
});
