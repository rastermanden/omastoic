#!/usr/bin/env bun
// Load the panel in a real Quickshell process, against the host's kit, with a
// fake `bin/omastoic` that answers `panel state` and logs `panel apply`.
//
// This is an opt-in smoke test, not part of `bun test`: it needs a Wayland
// session and a Quickshell binary, and it maps (invisible) windows. It proves
// what qmllint cannot: that Quickshell instantiates the panel, runs the CLI,
// renders the reported state, and sends exactly the JSON the CLI expects.
//
//   bun scripts/qml-smoke.ts

import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { entryPoints, hostShell, root } from "./check-qml.ts";
import { createIsolatedEnv } from "./isolated-env.ts";

const author = (slug: string, name: string, dates: string, selected: boolean) => ({ slug, name, dates, custom: false, selected });
const sample = (slug: string, name: string, dates: string) => ({
  slug, name, dates, custom: false, id: `${slug}-1`, citation: "Meditations IX.1", text: "A line.", portrait: "", fullPortrait: "",
});

export const STATE_JSON = {
  settings: { interval: 90, authors: ["marcus", "seneca"] },
  summary: "Marcus Aurelius, Seneca · every 90s",
  allAuthors: false,
  backend: "ttfx",
  intervalApplied: true,
  authors: [
    author("marcus", "Marcus Aurelius", "AD 121 – 180", true),
    author("seneca", "Seneca", "c. 4 BC – AD 65", true),
    author("zeno", "Zeno of Citium", "c. 334 – 262 BC", false),
  ],
  samples: [
    sample("marcus", "Marcus Aurelius", "AD 121 – 180"),
    sample("seneca", "Seneca", "c. 4 BC – AD 65"),
    sample("zeno", "Zeno of Citium", "c. 334 – 262 BC"),
  ],
  customQuotes: 1,
  custom: [{ id: "c1", author: "marcus", name: "Marcus Aurelius", citation: "Letters 1", text: "Mine." }],
  customQuotesError: "",
  configPath: "/dev/null",
  quotesPath: "/dev/null",
};

/** The fake CLI: answers state, logs the apply payload, echoes newer state. */
function fakeCli(stateJson: string, echo: string, dir: string): string {
  return `#!/bin/bash
set -eu
log="${join(dir, "apply.log")}"
case "\${1:-}:\${2:-}" in
  panel:state)
    # A successful run may still warn on stderr; the panel must not show it.
    echo "omastoic: ignoring unreadable /dev/null" >&2
    cat <<'JSON'
${stateJson}
JSON
    ;;
  panel:apply)
    printf '%s\\n' "\${3:-}" >> "$log"
    cat <<'JSON'
${echo}
JSON
    ;;
  *) echo "fake omastoic: $*" >&2; exit 1 ;;
esac
`;
}

/** A throwaway Quickshell config: our panel, the host kit, a fake CLI. */
export function fixture(): string {
  const host = hostShell();
  if (!host) throw new Error("no Omarchy shell to load the panel against");
  const dir = mkdtempSync(join(tmpdir(), "omastoic-panel-"));
  const panel = entryPoints().find((path) => path.endsWith("Panel.qml"));
  if (!panel) throw new Error("the manifest declares no Panel.qml entry point");
  // Keep the entry point's path inside the fixture: the panel finds its CLI at
  // <plugin>/bin/omastoic relative to where the host put the manifest's
  // __sourceDir.
  const relative = panel.slice(root.length + 1);
  mkdirSync(join(dir, relative, ".."), { recursive: true });
  cpSync(panel, join(dir, relative));
  for (const module of ["Commons", "Ui"]) symlinkSync(join(host, module), join(dir, module));
  mkdirSync(join(dir, "bin"));
  const applied = { ...STATE_JSON, settings: { interval: 90, authors: ["marcus", "seneca", "zeno"] }, summary: "Marcus Aurelius, Seneca, Zeno of Citium · every 90s" };
  const cli = fakeCli(JSON.stringify(STATE_JSON, null, 2), JSON.stringify(applied, null, 2), dir);
  writeFileSync(join(dir, "bin/omastoic"), cli);
  chmodSync(join(dir, "bin/omastoic"), 0o755);
  writeFileSync(join(dir, "shell.qml"), HARNESS);
  return dir;
}

// Loads the panel, waits for the state, picks a third author (the panel
// applies on its own, with no Save), then reports.
const HARNESS = `import QtQuick
import Quickshell
import "ui"

ShellRoot {
  Item {
    Panel {
      id: panel
      onNoticeChanged: console.log("notice:", panel.notice)
      onErrorChanged: console.log("error:", panel.error)
    }
    Timer {
      interval: 500; running: true; repeat: false
      onTriggered: panel.open("")
    }
    Timer {
      interval: 1800; running: true; repeat: false
      onTriggered: {
        console.log("loaded:", panel.interval, panel.selectedAuthors.join(","), panel.custom.length, "error=" + panel.error)
        panel.toggleAuthor("zeno")
        console.log("picked:", panel.selectedAuthors.join(","))
      }
    }
    Timer {
      interval: 3600; running: true; repeat: false
      onTriggered: console.log("applied:", panel.interval, panel.selectedAuthors.join(","), "error=" + panel.error, "notice=" + panel.notice)
    }
  }
}
`;

/** Run the harness and return its log plus the payload the panel sent. */
export function smoke(timeoutMs = 8000): { skipped?: string; log: string; payload: string } {
  if (!Bun.which("quickshell")) return { skipped: "quickshell is not installed", log: "", payload: "" };
  if (!process.env.WAYLAND_DISPLAY) return { skipped: "no Wayland session", log: "", payload: "" };
  const dir = fixture();
  const isolated = createIsolatedEnv({ prefix: "omastoic-smoke-", preserveWayland: true, noSystemctl: true });
  try {
    const run = Bun.spawnSync(["timeout", String(Math.ceil(timeoutMs / 1000)), "quickshell", "-p", join(dir, "shell.qml")], {
      env: isolated.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const log = `${run.stdout.toString()}${run.stderr.toString()}`;
    let payload = "";
    try {
      payload = readFileSync(join(dir, "apply.log"), "utf8").trim();
    } catch { /* the panel never saved */ }
    return { log, payload };
  } finally {
    isolated.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const result = smoke();
  if (result.skipped) {
    console.log(`qml smoke: skipped — ${result.skipped}`);
  } else {
    console.log(result.log.trim());
    for (const needle of [
      "loaded: 90 marcus,seneca 1 error=\n",
      "picked: marcus,seneca,zeno",
      "applied: 90 marcus,seneca,zeno error=",
    ]) {
      if (!result.log.includes(needle)) {
        console.error(`qml smoke: missing ${JSON.stringify(needle)}`);
        process.exit(1);
      }
    }
    const payload = JSON.parse(result.payload || "null");
    const header = readFileSync(join(root, "manifest.json"), "utf8");
    if (payload?.interval !== 90 || payload?.authors?.join(",") !== "marcus,seneca,zeno") {
      console.error("qml smoke: unexpected apply payload");
      process.exit(1);
    }
    console.log(`qml smoke: the panel runs, renders and applies (${JSON.parse(header).id})`);
  }
}
