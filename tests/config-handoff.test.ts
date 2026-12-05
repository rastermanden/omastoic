import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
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
