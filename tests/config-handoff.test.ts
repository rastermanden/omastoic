import { test, expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandbox } from "./sandbox.ts";
import { pty, SHOWS } from "./pty.ts";

test("a key typed after the author picker reaches the quote picker", async () => {
  const s = sandbox();
  try {
    // Only Marcus, one quote toggled off: the second screen must see the keys.
    const run = await pty(s, ["config"], [
      { marker: SHOWS.authors, keys: "n1\r" },
      { marker: SHOWS.quotes, keys: " \r" },
      { marker: SHOWS.interval, keys: "\x1560\r" },
      { marker: SHOWS.confirm, keys: "n" },
    ]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("Authors on the screensaver");
    expect(run.stdout).toContain("Quotes from Marcus Aurelius");
    const saved = JSON.parse(readFileSync(join(s.config, "omastoic/config.json"), "utf8"));
    expect(saved.authors).toEqual(["marcus"]);
    expect(saved.interval).toBe(60);
    expect(saved.quotes.marcus).not.toContain("q01");
    expect(saved.quotes.marcus).toHaveLength(26);
  } finally { s.cleanup(); }
}, 20000);

// OMAS-2 finding 1: the picker waits on a person, so it must not hold the
// transaction lock that `omastoic off` (the menu toggle) needs.
test("omastoic off is not blocked while the config picker is open", async () => {
  const s = sandbox();
  try {
    const open = pty(s, ["config"], [{ marker: SHOWS.authors, keys: "" }]);
    await Bun.sleep(1500);
    const started = Date.now();
    const off = await s.cli(["off"]);
    const seconds = (Date.now() - started) / 1000;
    expect(off.stderr).not.toContain("transaction lock");
    expect(off.code).toBe(0);
    expect(seconds).toBeLessThan(2);
    await open;
  } finally { s.cleanup(); }
}, 30000);

// Issue #188: the installation boundary guards every write. The picker runs
// unlocked, so a setup from another config home can claim the state while it
// is open; its answers must then be refused, as a fresh call would be.
test("config answers are refused when another config home claimed the state while the picker was open", async () => {
  const s = sandbox();
  try {
    const gate = join(s.home, "picker-open");
    const run = pty(s, ["config"], [
      { marker: SHOWS.authors, keys: "n1\r", gate },
      { marker: SHOWS.quotes, keys: "\r" },
      { marker: SHOWS.interval, keys: "\x1530\r" },
      { marker: SHOWS.confirm, keys: "n" },
    ]);
    for (let i = 0; i < 200 && !existsSync(gate); i++) await Bun.sleep(50);
    expect(existsSync(gate)).toBe(true);
    // What setup records when it runs from another XDG_CONFIG_HOME on this state.
    const other = join(s.home, "other-config");
    mkdirSync(other, { recursive: true });
    mkdirSync(s.state, { recursive: true });
    writeFileSync(join(s.state, "config.root"), `${other}\n`);
    rmSync(gate);
    const done = await run;
    expect(done.stdout + done.stderr).toContain("omastoic: refusing to modify state owned by a different XDG_CONFIG_HOME");
    expect(done.code).toBe(1);
    expect(existsSync(join(s.config, "omastoic/config.json"))).toBe(false);
  } finally { s.cleanup(); }
}, 30000);
