import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";

const testApi = (subagentsModule as any).__test__;

describe("audit read scope", () => {
  it("applies only to audit agents: target dirs from PI_AUDIT_TARGET_DIR, prompt file from the task", () => {
    const env = { PI_AUDIT_TARGET_DIR: ["/srv/a", "/srv/b"].join(delimiter) };
    assert.equal(testApi.resolveAuditReadGuard("worker", "Read /x/prompts/p.md", env), null);
    assert.deepEqual(testApi.resolveAuditReadGuard("audit-research", "Follow /opt/audit/prompts/check-01.md now", env), {
      dirs: ["/srv/a", "/srv/b"],
      files: ["/opt/audit/prompts/check-01.md"],
    });
    assert.deepEqual(testApi.resolveAuditReadGuard("audit-general", "no prompt here", {}), { dirs: [], files: [] });
  });

  it("replays the stored scope on resume and drops files that no longer exist", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-scope-")));
    try {
      const prompt = join(dir, "prompts", "p.md");
      mkdirSync(join(dir, "prompts"));
      writeFileSync(prompt, "x");
      const stored = { agent: "audit-research", readGuard: { dirs: ["/srv/launch"], files: [prompt, join(dir, "gone.md")] } };
      // The parent's environment changed since launch: the stored scope wins.
      assert.deepEqual(testApi.resolveResumeReadGuard(stored, { PI_AUDIT_TARGET_DIR: "/srv/now" }), {
        dirs: ["/srv/launch"],
        files: [prompt],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the current target dirs for loadouts written before scopes were stored", () => {
    assert.deepEqual(testApi.resolveResumeReadGuard({ agent: "audit-general" }, { PI_AUDIT_TARGET_DIR: "/srv/now" }), {
      dirs: ["/srv/now"],
      files: [],
    });
    assert.equal(testApi.resolveResumeReadGuard({ agent: "worker" }, { PI_AUDIT_TARGET_DIR: "/srv/now" }), null);
    assert.equal(testApi.resolveResumeReadGuard({ agent: "worker", readGuard: null }, {}), null);
  });

  it("writes the env vars only when there is a scope, and READ_FILES only when there are files", () => {
    const parts: string[] = [];
    testApi.appendReadGuardEnv(parts, null);
    assert.deepEqual(parts, []);
    testApi.appendReadGuardEnv(parts, { dirs: ["/srv/a"], files: [] });
    assert.deepEqual(parts, ["PI_SUBAGENT_READ_GUARD=1", "PI_SUBAGENT_READ_DIRS='/srv/a'"]);
    testApi.appendReadGuardEnv(parts, { dirs: [], files: ["/p/prompts/x.md"] });
    assert.ok(parts.includes("PI_SUBAGENT_READ_FILES='/p/prompts/x.md'"));
  });
});

describe("audit read scope end to end (simulated Herdr, simulated child)", () => {
  const ENV_KEYS = [
    "HERDR_ENV", "HERDR_PANE_ID", "HERDR_SOCKET_PATH", "HERDR_BIN_PATH", "PI_SUBAGENT_MUX",
    "PI_SUBAGENT_SURFACE", "PI_CODING_AGENT_DIR", "PI_SUBAGENT_SHELL_READY_DELAY_MS", "PI_AUDIT_TARGET_DIR",
  ];

  it("keeps the launch scope, prompt file included, when an audit subagent is resumed", async () => {
    const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    const previousCwd = process.cwd();
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-audit-e2e-")));
    const handlers = new Map<string, (...args: any[]) => void>();
    const registeredTools: any[] = [];
    const sent: any[] = [];
    const api: any = {
      on: (event: string, handler: any) => handlers.set(event, handler),
      registerTool: (tool: any) => registeredTools.push(tool),
      registerCommand() {}, registerMessageRenderer() {}, registerShortcut() {},
      sendUserMessage() {}, getAllTools: () => [],
      sendMessage: (message: any) => sent.push(message),
    };
    const waitForResult = async () => {
      for (let i = 0; i < 100 && !sent.some((m) => m.customType === "subagent_result"); i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(sent.some((m) => m.customType === "subagent_result"), "expected a subagent_result");
    };

    try {
      const herdr = join(dir, "herdr");
      writeFileSync(herdr, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('herdr 0.9.5');
else if (args[1] === 'split') console.log(JSON.stringify({result:{pane:{pane_id:'w1:p2'}}}));
else if (args[1] === 'list') console.log('{"result":{"panes":[]}}');
else if (args[1] === 'read') console.log('ready');
else console.log('{}');
`, { mode: 0o755 });
      const project = join(dir, "project");
      const target = join(dir, "audited");
      const prompt = join(dir, "kit", "prompts", "check-01.md");
      const globalDir = join(dir, "global");
      for (const d of [join(project, ".pi", "agents"), target, join(dir, "kit", "prompts"), join(globalDir, "agents")]) {
        mkdirSync(d, { recursive: true });
      }
      writeFileSync(prompt, "Check the configuration.\n");
      writeFileSync(
        join(project, ".pi", "agents", "audit-research.md"),
        "---\nname: audit-research\ntools: read, grep, find, ls\nauto-exit: true\n---\nYou audit.\n",
      );
      Object.assign(process.env, {
        HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: join(dir, "herdr.sock"),
        HERDR_BIN_PATH: herdr, PI_SUBAGENT_MUX: "herdr", PI_SUBAGENT_SURFACE: "herdr:w1:p1",
        PI_CODING_AGENT_DIR: globalDir, PI_SUBAGENT_SHELL_READY_DELAY_MS: "0", PI_AUDIT_TARGET_DIR: target,
      });
      process.chdir(project);

      (subagentsModule as any).default(api);
      handlers.get("session_start")?.({}, { ui: undefined });
      const spawn = registeredTools.find((t) => t.name === "subagent");
      const message = registeredTools.find((t) => t.name === "subagent_message");
      const sessionsDir = join(dir, "parent-sessions");
      mkdirSync(sessionsDir, { recursive: true });
      const ctx = {
        cwd: project,
        sessionManager: {
          getSessionFile: () => join(sessionsDir, "parent.jsonl"),
          getSessionDir: () => sessionsDir,
          getSessionId: () => "parent",
        },
      };

      const launched = await spawn.execute(
        "c1", { agent: "audit-research", task: `Follow ${prompt} on the target.`, name: "audit" }, undefined, undefined, ctx,
      );
      assert.equal(launched.details.status, "started", launched.content[0].text);
      const launchScript = readFileSync(launched.details.launchScriptFile, "utf8");
      assert.ok(launchScript.includes("PI_SUBAGENT_READ_GUARD=1"), launchScript);
      assert.ok(launchScript.includes(`PI_SUBAGENT_READ_DIRS='${target}'`), launchScript);
      assert.ok(launchScript.includes(`PI_SUBAGENT_READ_FILES='${prompt}'`), launchScript);
      const loadout = JSON.parse(readFileSync(`${launched.details.sessionFile}.loadout.json`, "utf8"));
      assert.deepEqual(loadout.readGuard, { dirs: [target], files: [prompt] });

      // The simulated child writes its session, then exits.
      writeFileSync(launched.details.sessionFile, [
        { type: "session", id: "child-1", version: 3 },
        { type: "message", id: "a1", parentId: null, message: { role: "assistant", content: [{ type: "text", text: "Audited." }] } },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n");
      writeFileSync(`${launched.details.sessionFile}.exitcode`, "0\n");
      await waitForResult();

      // The parent's target changes before the resume: the subagent keeps its launch scope.
      process.env.PI_AUDIT_TARGET_DIR = join(dir, "elsewhere");
      const resumed = await message.execute("c2", { name: "audit", message: "Go on." }, undefined, undefined, ctx);
      assert.equal(resumed.details.status, "started", resumed.content[0].text);
      const resumeScript = readFileSync(resumed.details.launchScriptFile, "utf8");
      assert.ok(resumeScript.includes("PI_SUBAGENT_READ_GUARD=1"), resumeScript);
      assert.ok(resumeScript.includes(`PI_SUBAGENT_READ_DIRS='${target}'`), resumeScript);
      assert.ok(resumeScript.includes(`PI_SUBAGENT_READ_FILES='${prompt}'`), resumeScript);
      writeFileSync(`${launched.details.sessionFile}.exitcode`, "0\n");
    } finally {
      handlers.get("session_shutdown")?.({}, {});
      process.chdir(previousCwd);
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
