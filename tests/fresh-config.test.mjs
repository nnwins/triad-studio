import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Whichever side creates ~/.triad-studio/config.json first, a fresh install must
// start with the same codex-lead roles.
function firstRead(module) {
  const home = mkdtempSync(join(tmpdir(), "triad-fresh-"));
  try {
    const url = pathToFileURL(resolve(module)).href;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", `(await import(${JSON.stringify(url)})).readConfig();`],
      { env: { ...process.env, HOME: home }, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(readFileSync(join(home, ".triad-studio", "config.json"), "utf8"));
  } finally { rmSync(home, { recursive: true, force: true }); }
}

test("runtime and server write the same codex-lead config on a fresh install", () => {
  const runtime = firstRead("runtime/scripts/tri-body-telemetry.mjs");
  const server = firstRead("dist-server/collectors.js");
  assert.equal(runtime.roles.preset, "codex-lead");
  assert.equal(runtime.roles.planner.provider, "codex");
  assert.equal(runtime.roles.executor.provider, "agy");
  assert.deepEqual(runtime, server);
});
