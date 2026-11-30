import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_TIMEOUT_S,
  MAX_TIMEOUT_S,
  clampTimeout,
  runInSandbox,
  sandboxScriptPath,
} from "../pi-extension/subagents/tools/sandbox-run.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";

function withFakeScript(body: string, fn: (dir: string, script: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "pi-sandbox-run-"));
  const script = join(dir, "sandbox-run.sh");
  writeFileSync(script, body);
  chmodSync(script, 0o755);
  return fn(dir, script).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("sandbox_run tool", () => {
  it("resolves the trusted script from the agent dir unless overridden", () => {
    assert.equal(sandboxScriptPath({ PI_CODING_AGENT_DIR: "/agentdir" }), "/agentdir/sandbox/sandbox-run.sh");
    assert.equal(sandboxScriptPath({ PI_SANDBOX_RUN_SCRIPT: "/x/run.sh", PI_CODING_AGENT_DIR: "/a" }), "/x/run.sh");
  });

  it("clamps the timeout", () => {
    assert.equal(clampTimeout(undefined), DEFAULT_TIMEOUT_S);
    assert.equal(clampTimeout(0), 1);
    assert.equal(clampTimeout(10_000), MAX_TIMEOUT_S);
    assert.equal(clampTimeout(30.7), 30);
  });

  it("passes the agent's own name, the timeout and the command as separate arguments", async () => {
    await withFakeScript(
      `#!/bin/bash\nprintf '%s\\n' "$@" > "$(dirname "$0")/args"\necho out; echo err >&2; exit 7\n`,
      async (dir, script) => {
        const command = `echo "a b" && cat '$HOME' ; rm -rf /`;
        const r = await runInSandbox(command, 30, { PI_SUBAGENT_NAME: "r1-hunt-01", PI_SANDBOX_RUN_SCRIPT: script, PATH: process.env.PATH });
        assert.deepEqual(readFileSync(join(dir, "args"), "utf8").split("\n").slice(0, 5), ["exec", "r1-hunt-01", "30", "--", command]);
        assert.equal(r.exitCode, 7);
        assert.equal(r.stdout.trim(), "out");
        assert.equal(r.stderr.trim(), "err");
      },
    );
  });

  it("refuses without a valid sandbox identity or script, and runs nothing", async () => {
    await assert.rejects(runInSandbox("true", 5, { PI_SUBAGENT_NAME: "Bad Name", PI_SANDBOX_RUN_SCRIPT: "/bin/true" }), /no valid sandbox identity/);
    await assert.rejects(runInSandbox("true", 5, { PI_SANDBOX_RUN_SCRIPT: "/bin/true" }), /no valid sandbox identity/);
    await assert.rejects(runInSandbox("true", 5, { PI_SUBAGENT_NAME: "r1-a", PI_SANDBOX_RUN_SCRIPT: "/nonexistent/run.sh" }), /not configured/);
    await assert.rejects(runInSandbox("true", 5, { PI_SUBAGENT_NAME: "r1-a", PI_SANDBOX_RUN_SCRIPT: "./relative.sh" }), /not configured/);
  });

  it("is loaded into a child that lists it in tools", () => {
    const testApi = (subagentsModule as any).__test__;
    const path = testApi.getToolExtensionPath("sandbox_run");
    assert.ok(path?.endsWith("tools/sandbox-run.ts"), path);
  });
});
