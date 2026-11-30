#!/usr/bin/env bun
// Compile-check the plugin's QML against the host's kit, without starting a shell.
//
// Quickshell's `qs.*` import prefix resolves to the shell's own root directory,
// which only exists inside the shell process. `qmllint` has no such prefix, so
// this copies each checked file, rewrites `import qs.X` to `import X`, points
// the import path at the host shell (`/usr/share/omarchy/shell`, or
// `$OMARCHY_TEST_ROOT/shell`) and lints the copy. QtQuick comes from the
// system QML import path; Quickshell comes from the system path when installed
// and falls back to minimal .qmltypes stubs on hosts without Quickshell (CI).
//
// Only problems that mean the file itself is wrong fail the check: a syntax
// error, an unresolved type, a bad import, or an unqualified access outside
// the host kit. The kit's `Style`/`Commons.Color` singletons are dynamic
// QtObjects that qmllint cannot see into, so `missing-property` warnings and
// `unqualified` warnings on `Style` or `Commons.Color` are reported, not fatal.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
export const root = join(import.meta.dir, "..");

/** True when missing Qt/QML tooling must fail instead of skipping (always true in CI). */
export function requireQmlChecks(env: NodeJS.ProcessEnv = process.env): boolean {
  const explicit = env.OMASTOIC_REQUIRE_QML;
  if (explicit === "1" || explicit === "true") return true;
  if (explicit === "0" || explicit === "false") return false;
  return Boolean(env.CI && env.CI !== "0" && env.CI !== "false");
}

/** Every QML file the manifest declares, as absolute paths. */
export function entryPoints(): string[] {
  const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  return Object.values(manifest.entryPoints ?? {}).map((entry) => join(root, String(entry))).sort();
}

/** Directory of the audited host shell, or null when this machine has none. */
export function hostShell(): string | null {
  const candidate = join(process.env.OMARCHY_TEST_ROOT ?? "/usr/share/omarchy", "shell");
  try {
    readdirSync(join(candidate, "Ui"));
    readdirSync(join(candidate, "Commons"));
    return candidate;
  } catch {
    return null;
  }
}

export function qmllint(): string | null {
  const onPath = Bun.which("qmllint");
  if (onPath) return onPath;
  return existsSync("/usr/lib/qt6/bin/qmllint") ? "/usr/lib/qt6/bin/qmllint" : null;
}

/** True when the real Quickshell QML module is available on the system import path. */
export function hasSystemQuickshell(): boolean {
  const dirs: string[] = [];
  for (const key of ["QML_IMPORT_PATH", "QML2_IMPORT_PATH"] as const) {
    const value = process.env[key];
    if (value) dirs.push(...value.split(":").filter(Boolean));
  }
  for (const bin of ["qtpaths6", "/usr/lib/qt6/bin/qtpaths"]) {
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
  return dirs.some((dir) => existsSync(join(dir, "Quickshell", "qmldir")));
}

/** Minimal Quickshell type metadata for linting on hosts without Quickshell installed. */
export function writeQuickshellStubs(dir: string): void {
  const write = (rel: string, content: string) => {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  };

  write("Quickshell/qmldir", "module Quickshell\ntypeinfo quickshell.qmltypes\ndepends QtQuick\n");
  write(
    "Quickshell/quickshell.qmltypes",
    `import QtQuick.tooling 1.2
Module {
  Component {
    name: "Quickshell"
    accessSemantics: "reference"
    prototype: "QObject"
    exports: ["Quickshell/Quickshell 1.0"]
    isCreatable: false
    isSingleton: true
    exportMetaObjectRevisions: [256]
    Method {
      name: "execDetached"
      Parameter { name: "command"; type: "QVariant" }
    }
    Method {
      name: "env"
      type: "QString"
      Parameter { name: "name"; type: "QString" }
    }
  }
  Component {
    name: "ExclusionMode"
    accessSemantics: "none"
    exports: ["Quickshell/ExclusionMode 1.0"]
    isCreatable: false
    exportMetaObjectRevisions: [256]
    Enum {
      name: "Enum"
      values: ["Normal", "Ignore", "Auto"]
    }
  }
}
`,
  );

  write("Quickshell/Io/qmldir", "module Quickshell.Io\ntypeinfo quickshell-io.qmltypes\ndepends QtQuick\n");
  write(
    "Quickshell/Io/quickshell-io.qmltypes",
    `import QtQuick.tooling 1.2
Module {
  Component {
    name: "Process"
    accessSemantics: "reference"
    prototype: "QObject"
    exports: ["Quickshell.Io/Process 1.0"]
    exportMetaObjectRevisions: [256]
    Property { name: "command"; type: "QVariant" }
    Property { name: "running"; type: "bool"; notify: "runningChanged" }
    Property { name: "stdinEnabled"; type: "bool" }
    Property { name: "stdout"; type: "QObject"; isPointer: true }
    Property { name: "stderr"; type: "QObject"; isPointer: true }
    Signal { name: "runningChanged" }
    Signal { name: "exited"; Parameter { name: "exitCode"; type: "int" } }
    Method { name: "write"; Parameter { name: "data"; type: "QString" } }
  }
  Component {
    name: "StdioCollector"
    accessSemantics: "reference"
    prototype: "QObject"
    exports: ["Quickshell.Io/StdioCollector 1.0"]
    exportMetaObjectRevisions: [256]
    Property { name: "waitForEnd"; type: "bool" }
    Property { name: "text"; type: "QString" }
    Signal { name: "streamFinished" }
  }
  Component {
    name: "FileView"
    accessSemantics: "reference"
    prototype: "QObject"
    exports: ["Quickshell.Io/FileView 1.0"]
    exportMetaObjectRevisions: [256]
    Property { name: "path"; type: "QString" }
    Property { name: "watchChanges"; type: "bool" }
    Property { name: "printErrors"; type: "bool" }
    Signal { name: "fileChanged" }
  }
}
`,
  );

  write(
    "Quickshell/Wayland/qmldir",
    "module Quickshell.Wayland\ntypeinfo quickshell-wayland.qmltypes\ndepends QtQuick\ndepends Quickshell\n",
  );
  write(
    "Quickshell/Wayland/quickshell-wayland.qmltypes",
    `import QtQuick.tooling 1.2
Module {
  Component {
    name: "PanelAnchors"
    accessSemantics: "value"
    Property { name: "top"; type: "bool" }
    Property { name: "bottom"; type: "bool" }
    Property { name: "left"; type: "bool" }
    Property { name: "right"; type: "bool" }
  }
  Component {
    name: "PanelWindow"
    accessSemantics: "reference"
    defaultProperty: "data"
    prototype: "QQuickItem"
    exports: ["Quickshell.Wayland/PanelWindow 1.0"]
    exportMetaObjectRevisions: [256]
    Property { name: "color"; type: "QColor" }
    Property { name: "exclusionMode"; type: "ExclusionMode::Enum" }
    Property { name: "anchors"; type: "PanelAnchors" }
  }
  Component {
    name: "WlrLayer"
    accessSemantics: "none"
    exports: ["Quickshell.Wayland/WlrLayer 1.0"]
    isCreatable: false
    exportMetaObjectRevisions: [256]
    Enum {
      name: "Enum"
      values: ["Background", "Bottom", "Top", "Overlay"]
    }
  }
  Component {
    name: "WlrKeyboardFocus"
    accessSemantics: "none"
    exports: ["Quickshell.Wayland/WlrKeyboardFocus 1.0"]
    isCreatable: false
    exportMetaObjectRevisions: [256]
    Enum {
      name: "Enum"
      values: ["None", "Exclusive", "OnDemand"]
    }
  }
  Component {
    name: "WlrLayershell"
    accessSemantics: "reference"
    prototype: "QObject"
    exports: ["Quickshell.Wayland/WlrLayershell 1.0"]
    isCreatable: false
    exportMetaObjectRevisions: [256]
    attachedType: "WlrLayershell"
    Property { name: "namespace"; type: "QString" }
    Property { name: "layer"; type: "WlrLayer::Enum" }
    Property { name: "keyboardFocus"; type: "WlrKeyboardFocus::Enum" }
  }
}
`,
  );
}

/** `import qs.Ui` / `import qs.Commons as Commons` → a plain directory import. */
export function lintableSource(text: string): string {
  return text
    .replace(/^import qs\.(\w+)\s+as\s+\w+$/gm, "import $1")
    .replace(/^import qs\.(\w+)$/gm, "import $1");
}

/** Warning categories that describe the kit, not the file being checked. */
const KIT_NOISE = new Set(["missing-property", "duplicate-import", "uncreatable-type", "unused-imports", "deprecated"]);

/** True only when an [unqualified] warning points at the host kit's Style or Commons.Color singleton. */
function isKitUnqualified(sourceLine: string | undefined, start: number, length: number): boolean {
  if (!sourceLine || /^(?:Warning|Error|Info):/.test(sourceLine)) return false;
  if (start < 0 || length <= 0 || start + length > sourceLine.length) return false;
  if (start > 0 && /[\w$.]/.test(sourceLine[start - 1])) return false;
  const token = sourceLine.slice(start, start + length);
  const tail = sourceLine.slice(start);
  if (token === "Style") return /^Style(?![\w$])/.test(tail);
  if (token === "Commons" || token === "Commons.Color") return /^Commons\.Color(?![\w$])/.test(tail);
  return false;
}

/** The warning categories a wrong file produces: unresolved types, syntax, imports, and non-kit unqualified access. */
export function failuresIn(output: string): string[] {
  const failures: string[] = [];
  const lines = output.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const category = /^(?:Warning|Error):.*\[([A-Za-z0-9_.-]+)\]\s*$/.exec(trimmed);
    if (!category) {
      if (trimmed.startsWith("Error:")) failures.push(trimmed);
      continue;
    }
    if (KIT_NOISE.has(category[1])) continue;
    if (category[1] === "unqualified") {
      const caretLine = lines[i + 2];
      const caret = caretLine ? /^([ \t]*)(\^+)\s*$/.exec(caretLine) : null;
      if (caret && isKitUnqualified(lines[i + 1], caret[1].length, caret[2].length)) continue;
    }
    failures.push(trimmed);
  }
  return failures;
}

export function copyForLint(source: string, target: string): void {
  writeFileSync(target, lintableSource(readFileSync(source, "utf8")));
}

interface QmlLintWarning {
  line?: number;
  column?: number;
  length?: number;
  id?: string;
  message?: string;
  type?: string;
}

interface QmlLintReport {
  files?: { filename?: string; warnings?: QmlLintWarning[] }[];
}

function formatJsonReport(report: QmlLintReport, sources: Map<string, string[]>): string {
  const linesOut: string[] = [];
  for (const file of report.files ?? []) {
    const filename = file.filename ?? "";
    const sourceLines = sources.get(filename) ?? sources.get(basename(filename)) ?? [];
    for (const warning of file.warnings ?? []) {
      const level = warning.type === "error" || warning.type === "critical"
        ? "Error"
        : warning.type === "info"
          ? "Info"
          : "Warning";
      const line = warning.line ?? 0;
      const column = warning.column ?? 0;
      const length = warning.length ?? 0;
      const message = String(warning.message ?? "").replace(/\s*\n\s*/g, " ").trim();
      const id = warning.id ? ` [${warning.id}]` : "";
      linesOut.push(`${level}: ${filename}:${line}:${column}: ${message}${id}`);
      const sourceLine = line > 0 ? sourceLines[line - 1] : undefined;
      if (sourceLine !== undefined && column > 0 && length > 0 && column - 1 + length <= sourceLine.length) {
        const prefix = sourceLine.slice(0, column - 1).replace(/[^\t]/g, " ");
        linesOut.push(sourceLine);
        linesOut.push(`${prefix}${"^".repeat(length)}`);
      }
    }
  }
  return linesOut.join("\n");
}

/** Lint the given QML files (or every QML entry point the manifest declares). Returns the output and any real failures. */
export function check(paths?: string[]): { skipped?: string; code: number; output: string; failures: string[] } {
  const host = hostShell();
  if (!host) return { skipped: "no Omarchy shell to check against", code: 0, output: "", failures: [] };
  const lint = qmllint();
  if (!lint) return { skipped: "qmllint is not installed", code: 0, output: "", failures: [] };

  const files = (paths ?? entryPoints()).filter((path) => existsSync(path));
  if (!files.length) return { skipped: "the manifest declares no QML entry points", code: 0, output: "", failures: [] };

  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "omastoic-qml-")));
  try {
    const copies = files.map((path, index) => {
      const name = path.startsWith(`${root}/`)
        ? path.slice(root.length + 1).replaceAll("/", "_")
        : `${index}_${basename(path)}`;
      return join(scratch, name);
    });
    const sources = new Map<string, string[]>();
    for (const [index, path] of files.entries()) {
      copyForLint(path, copies[index]);
      const lines = readFileSync(copies[index], "utf8").replace(/\r\n/g, "\n").split("\n");
      sources.set(copies[index], lines);
      sources.set(basename(copies[index]), lines);
    }
    // Use `--json -` so Qt 6.12's text printer cannot silently drop earlier
    // warnings in long QML files, then format into standard qmllint lines.
    const importArgs = ["-I", host];
    if (!hasSystemQuickshell()) {
      const stubs = join(scratch, "quickshell-stubs");
      writeQuickshellStubs(stubs);
      importArgs.push("-I", stubs);
    }
    const linted = Bun.spawnSync([lint, ...importArgs, "--json", "-", ...copies], { stdout: "pipe", stderr: "pipe" });
    const stdout = linted.stdout.toString().trim();
    const stderr = linted.stderr.toString().trim();
    let output = [stdout, stderr].filter(Boolean).join("\n");
    if (stdout.startsWith("{")) {
      try {
        const formatted = formatJsonReport(JSON.parse(stdout) as QmlLintReport, sources);
        output = [formatted, stderr].filter(Boolean).join("\n");
      } catch {
        // Keep raw output when qmllint did not emit valid JSON.
      }
    }
    return { code: linted.exitCode ?? 1, output, failures: failuresIn(output) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const result = check();
  if (result.skipped) {
    if (requireQmlChecks()) {
      console.error(`qml: required check skipped — ${result.skipped}`);
      process.exit(1);
    }
    console.log(`qml: skipped — ${result.skipped}`);
  } else {
    if (result.output) console.log(result.output);
    if (result.code !== 0 || result.failures.length) {
      console.error(`qml: ${result.failures.length || 1} problem(s) in the QML entry points`);
      process.exit(1);
    }
    console.log("qml: the manifest's QML entry points compile against the host kit");
  }
}
