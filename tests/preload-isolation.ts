import { readFileSync } from "node:fs";
import { createIsolatedEnv } from "../scripts/isolated-env.ts";

// Re-exec bare `bun test` invocations in a fresh process so the real C environ
// (HOME, XDG_*, XDG_RUNTIME_DIR, refusing systemctl shim on PATH, and stripped
// host D-Bus/display vars) is active before Bun resolves PATH or spawns children.
// When `tests/run` or an outer harness already set OMASTOIC_TEST_ISOLATED=1,
// this is a no-op and does not double-wrap.
if (process.env.OMASTOIC_TEST_ISOLATED !== "1") {
  let cmdArgs: string[];
  try {
    const raw = readFileSync("/proc/self/cmdline", "utf8").split("\0");
    if (raw[raw.length - 1] === "") raw.pop();
    cmdArgs = raw.slice(1);
  } catch (error) {
    throw new Error(
      `omastoic test isolation: cannot read /proc/self/cmdline to re-exec isolated bun test: ${(error as Error).message}`,
    );
  }
  if (!cmdArgs.includes("test")) {
    throw new Error(
      `omastoic test isolation: refusing unisolated test run (unexpected cmdline: ${JSON.stringify(cmdArgs)})`,
    );
  }
  const isolated = createIsolatedEnv({ prefix: "omastoic-buntest-" });
  let exitCode = 1;
  try {
    const child = Bun.spawnSync([process.execPath, ...cmdArgs], {
      env: isolated.env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    exitCode = child.exitCode ?? 1;
  } finally {
    isolated.cleanup();
  }
  process.exit(exitCode);
}
