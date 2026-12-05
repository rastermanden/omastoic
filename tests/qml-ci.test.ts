import { test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  entryPoints,
  failuresIn,
  hostShell,
  lintableSource,
  qmllint,
  requireQmlChecks,
  root,
  writeQuickshellStubs,
} from "../scripts/check-qml.ts";
import { createIsolatedEnv } from "../scripts/isolated-env.ts";

function systemQtQmlDir(): string | null {
  const dirs: string[] = [];
  for (const key of ["QML_IMPORT_PATH", "QML2_IMPORT_PATH"] as const) {
    const value = process.env[key];
    if (value) dirs.push(...value.split(":").filter(Boolean));
  }
  if (process.env.QT_ROOT_DIR) dirs.push(join(process.env.QT_ROOT_DIR, "qml"));
  for (const bin of ["qtpaths6", "qtpaths", "/usr/lib/qt6/bin/qtpaths"]) {
    const resolved = bin.startsWith("/") ? (existsSync(bin) ? bin : null) : Bun.which(bin);
    if (!resolved) continue;
    const out = Bun.spawnSync([resolved, "--query", "QT_INSTALL_QML"], { stdout: "pipe", stderr: "ignore" });
    if (out.exitCode === 0) {
      const qmlDir = out.stdout.toString().trim();
      if (qmlDir) dirs.push(qmlDir);
      break;
    }
  }
  dirs.push("/usr/lib/qt6/qml", "/usr/lib/x86_64-linux-gnu/qt6/qml", "/usr/lib/aarch64-linux-gnu/qt6/qml");
  return dirs.find((dir) => existsSync(join(dir, "QtQuick"))) ?? null;
}

test("requireQmlChecks fails closed in CI and honors OMASTOIC_REQUIRE_QML overrides", () => {
  expect(requireQmlChecks({ CI: "true" })).toBe(true);
  expect(requireQmlChecks({ CI: "1" })).toBe(true);
  expect(requireQmlChecks({ OMASTOIC_REQUIRE_QML: "1" })).toBe(true);
  expect(requireQmlChecks({ OMASTOIC_REQUIRE_QML: "true" })).toBe(true);
  expect(requireQmlChecks({})).toBe(false);
  expect(requireQmlChecks({ CI: "false" })).toBe(false);
  expect(requireQmlChecks({ CI: "0" })).toBe(false);
  expect(requireQmlChecks({ CI: "true", OMASTOIC_REQUIRE_QML: "0" })).toBe(false);
  expect(requireQmlChecks({ CI: "true", OMASTOIC_REQUIRE_QML: "false" })).toBe(false);
});

test("check-qml fails closed when CI is set and the host shell is missing", () => {
  const emptyHost = mkdtempSync(join(tmpdir(), "omastoic-empty-host-"));
  const isolated = createIsolatedEnv({ prefix: "omastoic-check-qml-env-", noSystemctl: true });
  try {
    const baseEnv = { ...isolated.env, OMARCHY_TEST_ROOT: emptyHost };
    delete baseEnv.OMASTOIC_REQUIRE_QML;

    const ciRun = Bun.spawnSync([process.execPath, join(root, "scripts/check-qml.ts")], {
      cwd: root,
      env: { ...baseEnv, CI: "true" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(ciRun.exitCode).toBe(1);
    expect(ciRun.stderr.toString()).toContain("required check skipped");

    const localEnv = { ...baseEnv };
    delete localEnv.CI;
    const localRun = Bun.spawnSync([process.execPath, join(root, "scripts/check-qml.ts")], {
      cwd: root,
      env: localEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(localRun.exitCode).toBe(0);
    expect(localRun.stdout.toString()).toContain("qml: skipped");
  } finally {
    isolated.cleanup();
    rmSync(emptyHost, { recursive: true, force: true });
  }
});

test("QML compile test fails closed under CI=true instead of skipping green", () => {
  const emptyHost = mkdtempSync(join(tmpdir(), "omastoic-empty-host-test-"));
  const isolated = createIsolatedEnv({ prefix: "omastoic-qml-ci-env-", noSystemctl: true });
  try {
    const env = { ...isolated.env, CI: "true", OMARCHY_TEST_ROOT: emptyHost };
    delete env.OMASTOIC_REQUIRE_QML;
    const run = Bun.spawnSync(
      [process.execPath, "test", join(root, "tests/qml.test.ts"), "--test-name-pattern", "compile against the host kit"],
      { cwd: root, env, stdout: "pipe", stderr: "pipe" },
    );
    const combined = `${run.stdout.toString()}\n${run.stderr.toString()}`;
    expect(run.exitCode, combined).not.toBe(0);
    expect(combined, combined).toContain("cannot be skipped when QML checks are required");
  } finally {
    isolated.cleanup();
    rmSync(emptyHost, { recursive: true, force: true });
  }
});

test("Quickshell qmltypes stubs let qmllint verify entry points without system Quickshell and still catch bugs", () => {
  const lint = qmllint();
  const host = hostShell();
  const qtQml = systemQtQmlDir();
  if (!lint || !host || !qtQml) {
    if (requireQmlChecks()) {
      throw new Error("Quickshell stub lint test cannot be skipped when QML checks are required");
    }
    return;
  }

  const scratch = mkdtempSync(join(tmpdir(), "omastoic-qs-stubs-"));
  try {
    const bareQtQml = join(scratch, "qt-qml");
    mkdirSync(bareQtQml);
    for (const name of readdirSync(qtQml)) {
      if (name === "Quickshell") continue;
      symlinkSync(join(qtQml, name), join(bareQtQml, name));
    }

    const stubs = join(scratch, "stubs");
    writeQuickshellStubs(stubs);

    const copies = entryPoints().map((file, i) => {
      const target = join(scratch, `${i}_${file.split("/").pop()}`);
      writeFileSync(target, lintableSource(readFileSync(file, "utf8")));
      return target;
    });

    const okRun = Bun.spawnSync([lint, "--bare", "-I", bareQtQml, "-I", host, "-I", stubs, "--json", "-", ...copies], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(okRun.exitCode, okRun.stderr.toString()).toBe(0);
    const parsed = JSON.parse(okRun.stdout.toString()) as {
      files?: { filename?: string; warnings?: { id?: string; line?: number; column?: number; length?: number; message?: string; type?: string }[] }[];
    };
    const formattedLines: string[] = [];
    for (const file of parsed.files ?? []) {
      const sourceLines = file.filename && existsSync(file.filename) ? readFileSync(file.filename, "utf8").split("\n") : [];
      for (const w of file.warnings ?? []) {
        const level = w.type === "error" || w.type === "critical" ? "Error" : w.type === "info" ? "Info" : "Warning";
        formattedLines.push(`${level}: ${file.filename}:${w.line ?? 0}:${w.column ?? 0}: ${w.message ?? ""} [${w.id ?? ""}]`);
        const src = w.line && w.line > 0 ? sourceLines[w.line - 1] : undefined;
        if (src !== undefined && w.column && w.length && w.column - 1 + w.length <= src.length) {
          const prefix = src.slice(0, w.column - 1).replace(/[^\t]/g, " ");
          formattedLines.push(src);
          formattedLines.push(`${prefix}${"^".repeat(w.length)}`);
        }
      }
    }
    expect(failuresIn(formattedLines.join("\n"))).toEqual([]);

    const broken = join(scratch, "Broken.qml");
    writeFileSync(
      broken,
      [
        "import QtQuick",
        "import Quickshell",
        "Item {",
        "  property int bad: mysteryValue",
        "}",
        "",
      ].join("\n"),
    );
    const badRun = Bun.spawnSync([lint, "--bare", "-I", bareQtQml, "-I", host, "-I", stubs, "--json", "-", broken], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const badJson = JSON.parse(badRun.stdout.toString()) as {
      files?: { warnings?: { id?: string }[] }[];
    };
    const badIds = (badJson.files ?? []).flatMap((f) => (f.warnings ?? []).map((w) => w.id));
    expect(badIds).toContain("unqualified");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("CI workflow installs Qt QML tools, checks out the host shell kit, and requires QML checks", () => {
  const workflow = readFileSync(join(root, ".github/workflows/test.yml"), "utf8");
  expect(workflow).toContain("shell/Commons");
  expect(workflow).toContain("shell/Ui");
  expect(workflow).toContain("jurplel/install-qt-action@");
  expect(workflow).toContain('version: "6.12.0"');
  expect(workflow).toContain('OMASTOIC_REQUIRE_QML: "1"');
});
