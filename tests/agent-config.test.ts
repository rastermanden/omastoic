import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root } from "./sandbox.ts";

// The skills live on the `agent-skills` branch, not on main, because
// `omarchy plugin add` clones every tracked file. scripts/dev-skills.sh copies
// them into git-ignored `.agents/skills` and `.claude/skills`. The pointer
// files are thin. This test fails when a skill file is tracked, a symlink
// appears in the agent trees, or a pointer file goes missing.

function findSymlinks(target: string): string[] {
  const found: string[] = [];
  const walk = (path: string) => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      found.push(path);
      return;
    }
    if (!stat.isDirectory()) return;
    for (const entry of readdirSync(path)) {
      walk(join(path, entry));
    }
  };
  walk(target);
  return found;
}

test("main tracks no skill files, so omarchy plugin add does not clone them", () => {
  const tracked = spawnSync("git", ["ls-files", ".agents/skills", ".claude"], { cwd: root, encoding: "utf8" });
  expect(tracked.status).toBe(0);
  expect(tracked.stdout).toBe("");
  for (const dir of [".agents", ".claude", ".cursor", ".gemini"]) {
    if (existsSync(join(root, dir))) expect(findSymlinks(join(root, dir))).toEqual([]);
  }
});

test("scripts/dev-skills.sh copies the agent-skills branch into both skill directories", () => {
  const dir = mkdtempSync(join(tmpdir(), "omastoic-skills-"));
  try {
    const git = (cwd: string, ...args: string[]) =>
      spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
    const remote = join(dir, "remote");
    mkdirSync(join(remote, "skills/demo"), { recursive: true });
    writeFileSync(join(remote, "skills/demo/SKILL.md"), "demo\n");
    git(remote, "init", "-q", "-b", "agent-skills");
    git(remote, "add", "-A");
    expect(git(remote, "commit", "-qm", "skills").status).toBe(0);
    const checkout = join(dir, "checkout");
    mkdirSync(join(checkout, "scripts"), { recursive: true });
    copyFileSync(join(root, "scripts/dev-skills.sh"), join(checkout, "scripts/dev-skills.sh"));
    git(checkout, "init", "-q");
    const run = spawnSync("bash", [join(checkout, "scripts/dev-skills.sh")], {
      encoding: "utf8",
      env: { ...process.env, OMASTOIC_SKILLS_REMOTE: remote },
    });
    expect(run.status).toBe(0);
    for (const target of [".agents/skills", ".claude/skills"]) {
      expect(readFileSync(join(checkout, target, "demo/SKILL.md"), "utf8")).toBe("demo\n");
      expect(lstatSync(join(checkout, target)).isSymbolicLink()).toBe(false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AGENTS.md names the workflow and VISION.md", () => {
  const agents = readFileSync(join(root, "AGENTS.md"), "utf8");
  expect(agents).toContain(".agents/skills/projekt-workflow/SKILL.md");
  expect(agents).toContain("VISION.md");
});

for (const pointer of [
  "CLAUDE.md",
  "GEMINI.md",
  ".github/copilot-instructions.md",
  ".agents/rules/omastoic.md",
  ".cursor/rules/vision.mdc",
]) {
  test(`${pointer} is a thin pointer to AGENTS.md`, () => {
    expect(readFileSync(join(root, pointer), "utf8")).toContain("AGENTS.md");
  });
}

test(".gemini/settings.json names AGENTS.md and GEMINI.md", () => {
  const settings = JSON.parse(readFileSync(join(root, ".gemini/settings.json"), "utf8"));
  expect(settings.context.fileName).toEqual(["AGENTS.md", "GEMINI.md"]);
});

test("agent files stay out of git archive and install.sh", () => {
  const gitattributes = readFileSync(join(root, ".gitattributes"), "utf8");
  const install = readFileSync(join(root, "install.sh"), "utf8");
  for (const path of [
    ".agents",
    ".claude",
    ".cursor",
    ".gemini",
    "AGENTS.md",
    "CLAUDE.md",
    "GEMINI.md",
    ".github/copilot-instructions.md",
  ]) {
    expect(gitattributes).toContain(`${path} export-ignore`);
    expect(install).toContain(`--exclude ${path}`);
  }
});
