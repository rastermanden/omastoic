import { test, expect } from "bun:test";
import { root } from "./sandbox.ts";

// OMAS-2 finding 9: `bun run art` died because Bun's shell cannot parse fetch-sources.sh.
// Only the fetch step is asserted: the transcode after it needs tools that vary by machine.
test("bun run art reaches the fetch script instead of failing to parse it", () => {
  const ran = Bun.spawnSync(["bun", "run", "art"], { cwd: root });
  expect(ran.stderr.toString()).not.toContain("Failed to run");
  expect(ran.stdout.toString()).toContain("local ");
});
