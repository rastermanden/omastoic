import { test, expect } from "bun:test";
import { root } from "./sandbox.ts";

// OMAS-2 finding 9: `bun run art` died because Bun's shell cannot parse fetch-sources.sh.
// Every portrait source is local, so the script needs no network and rebuilds art/ unchanged.
test("bun run art runs the fetch script and the transcode", () => {
  const ran = Bun.spawnSync(["bun", "run", "art"], { cwd: root });
  expect(ran.stderr.toString()).not.toContain("Failed to run");
  expect(ran.exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "status", "--porcelain", "art"], { cwd: root }).stdout.toString()).toBe("");
});
