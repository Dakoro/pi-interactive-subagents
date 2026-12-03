// RPC transport, end to end: the real pi (devDependency) runs as
// `pi --mode rpc` against a local OpenAI-compatible mock model.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { resetHerdrAvailabilityCache } from "../pi-extension/subagents/herdr.ts";
import { loadoutSidecarPath } from "../pi-extension/subagents/session.ts";

const testApi = (subagentsModule as any).__test__;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PI_BIN_DIR = join(ROOT, "node_modules", ".bin");
const HAS_PI = existsSync(join(PI_BIN_DIR, "pi"));

/**
 * Mock model. After a user message ending in ASKME it calls ask_question.
 * After another user message it calls `read` on a.txt (after
 * `toolDelayMs`, so a test can steer meanwhile); after a tool result it
 * answers with every MARK-xxx token found in the user messages it was sent.
 */
function startMockModel(toolDelayMs: number): Promise<{ server: Server; port: number; requests: any[] }> {
  const requests: any[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const body = JSON.parse(raw);
      const msgs: any[] = body.messages ?? [];
      const text = (m: any) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((p: any) => p?.text ?? "").join(" "));
      const users = msgs.filter((m) => m.role === "user").map(text);
      const tools = (body.tools ?? []).map((t: any) => t.function?.name);
      requests.push({ lastRole: msgs.at(-1)?.role, tools, users });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: any, finish: string | null) =>
        res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      if (msgs.at(-1)?.role === "user" && users.at(-1)?.includes("ASKME") && tools.includes("ask_question")) {
        chunk({ role: "assistant", tool_calls: [{ index: 0, id: `ask${msgs.length}`, type: "function", function: { name: "ask_question", arguments: JSON.stringify({ question: "Which one?" }) } }] }, null);
        chunk({}, "tool_calls");
      } else if (msgs.at(-1)?.role === "user" && tools.includes("read")) {
        await new Promise((r) => setTimeout(r, toolDelayMs));
        chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call${msgs.length}`, type: "function", function: { name: "read", arguments: JSON.stringify({ path: "a.txt" }) } }] }, null);
        chunk({}, "tool_calls");
      } else {
        const marks = [...new Set(users.join(" ").match(/MARK-[A-Za-z0-9]+/g) ?? [])];
        chunk({ role: "assistant", content: `FINAL ${marks.join(" ")}` }, null);
        chunk({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ server, port: (server.address() as any).port, requests })));
}

const ENV_KEYS = [
  "PATH", "PI_CODING_AGENT_DIR", "PI_SUBAGENT_ID", "PI_SUBAGENT_MUX", "TMUX", "HERDR_ENV", "HERDR_PANE_ID",
  "HERDR_SOCKET_PATH", "HERDR_BIN_PATH", "PI_SUBAGENT_SHELL_READY_DELAY_MS", "FAKE_HERDR_LOG",
];

function createMockApi() {
  const tools: any[] = [];
  const commands: any[] = [];
  const sent: Array<{ message: any; options: any }> = [];
  const handlers: Record<string, Array<(...a: any[]) => any>> = {};
  const api = {
    on: (event: string, fn: (...a: any[]) => any) => (handlers[event] ??= []).push(fn),
    registerTool: (t: any) => tools.push(t),
    registerCommand: (name: string, c: any) => commands.push({ name, ...c }),
    registerMessageRenderer() {},
    registerShortcut() {},
    sendUserMessage() {},
    sendMessage: (message: any, options: any) => sent.push({ message, options }),
    getAllTools: () => [],
  } as any;
  return { api, tools, commands, sent, handlers };
}

async function waitFor<T>(what: string, fn: () => T | undefined | null | false, timeoutMs = 60_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("RPC transport (real pi, mock model)", { skip: !HAS_PI && "pi devDependency not installed", timeout: 180_000 }, () => {
  let mock: Awaited<ReturnType<typeof startMockModel>>;
  let root: string;
  let projectDir: string;
  let agentDir: string;
  let agentsDir: string;
  let saved: Record<string, string | undefined>;
  let prevCwd: string;
  let pi: ReturnType<typeof createMockApi>;
  let ctx: any;

  const tool = (name: string) => pi.tools.find((t) => t.name === name);
  const results = (name: string) => pi.sent.filter((s) => s.message.customType === "subagent_result" && s.message.details?.name === name);
  const writeAgent = (name: string, frontmatter: string[]) =>
    writeFileSync(join(agentsDir, `${name}.md`), `---\nname: ${name}\n${frontmatter.join("\n")}\n---\n\nYou are a test agent.\n`);

  before(async () => {
    mock = await startMockModel(1500);
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    root = realpathSync(mkdtempSync(join(tmpdir(), "subagents-rpc-")));
    projectDir = join(root, "project");
    agentDir = join(root, "agent");
    agentsDir = join(projectDir, ".pi", "agents");
    mkdirSync(agentsDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(projectDir, "a.txt"), "contents of a\n");
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({
      providers: { mock: { baseUrl: `http://127.0.0.1:${mock.port}/v1`, api: "openai-completions", apiKey: "x",
        models: [{ id: "m1", name: "mock", contextWindow: 100000, maxTokens: 4096 }] } },
    }));
    const common = ["model: mock/m1", "tools: read"];
    writeAgent("rpc-worker", [...common, "auto-exit: true", "transport: rpc"]);
    writeAgent("rpc-manual", [...common, "transport: rpc"]);
    writeAgent("rpc-claude", ["cli: claude", "auto-exit: true", "transport: rpc"]);

    prevCwd = process.cwd();
    process.chdir(projectDir);
    process.env.PATH = `${PI_BIN_DIR}${delimiter}${process.env.PATH}`;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "0";
    for (const k of ["PI_SUBAGENT_ID", "PI_SUBAGENT_MUX", "TMUX", "HERDR_ENV", "HERDR_PANE_ID", "HERDR_SOCKET_PATH", "HERDR_BIN_PATH"]) delete process.env[k];
    resetHerdrAvailabilityCache();

    pi = createMockApi();
    (subagentsModule as any).default(pi.api);
    ctx = {
      cwd: projectDir,
      sessionManager: {
        getSessionFile: () => join(root, "parent.jsonl"),
        getSessionDir: () => root,
        getSessionId: () => "parent-session",
      },
      ui: { notify: (text: string, level: string) => pi.sent.push({ message: { customType: "notify", text, level }, options: null }) },
    };
  });

  after(async () => {
    // Stops the widget/status timers and any RPC child still running.
    for (const fn of pi.handlers.session_shutdown ?? []) await fn({}, ctx);
    process.chdir(prevCwd);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetHerdrAvailabilityCache();
    mock.server.closeAllConnections();
    mock.server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("refuses `transport: rpc` without auto-exit and with cli: claude", async () => {
    const manual = await tool("subagent").execute("t0", { agent: "rpc-manual", task: "x" }, undefined, undefined, ctx);
    assert.match(manual.content[0].text, /`transport: rpc` but is not an autonomous agent/);
    const claude = await tool("subagent").execute("t1", { agent: "rpc-claude", task: "x" }, undefined, undefined, ctx);
    assert.match(claude.content[0].text, /`transport: rpc` with `cli: claude`/);
  });

  it("runs without a multiplexer, takes a steer on the file channel, and reports its result", async () => {
    const started = await tool("subagent").execute("t2", { agent: "rpc-worker", name: "scout", task: "Look at a.txt. MARK-task" }, undefined, undefined, ctx);
    assert.doesNotMatch(started.content[0].text, /require Herdr or tmux/, "no mux needed");
    // While the model is "thinking" before its tool call, steer it.
    await new Promise((r) => setTimeout(r, 300));
    const steer = await tool("subagent_message").execute("t3", { name: "scout", message: "Also MARK-steer" }, undefined, undefined, ctx);
    assert.equal(steer.details.status, "steered");

    const [result] = await waitFor("scout result", () => results("scout").length && results("scout"));
    assert.equal(result.message.details.exitCode, 0, result.message.content);
    assert.match(result.message.content, /FINAL .*MARK-task/);
    assert.match(result.message.content, /MARK-steer/, "the steer reached the model");
    assert.equal(result.options.triggerTurn, true);

    const sessionFile = result.message.details.sessionFile;
    const loadout = JSON.parse(readFileSync(loadoutSidecarPath(sessionFile), "utf8"));
    assert.equal(loadout.transport, "rpc");
    const scripts = readdirSync(join(root, "artifacts", "parent-session", "subagent-scripts"));
    const script = readFileSync(join(root, "artifacts", "parent-session", "subagent-scripts", scripts.find((f) => f.startsWith("scout-"))!), "utf8");
    assert.match(script, /exec pi .*--mode rpc/);
    assert.match(script, /PI_SUBAGENT_AUTO_EXIT=1/);
    assert.doesNotMatch(script, /PI_SUBAGENT_SURFACE|PI_SUBAGENT_MUX|@\//);
    assert.ok(existsSync(`${sessionFile}.rpc.log`), "RPC protocol log written");
  });

  it("resumes a finished RPC subagent over RPC with the new message", async () => {
    const resumed = await tool("subagent_message").execute("t4", { name: "scout", message: "Again, MARK-resume" }, undefined, undefined, ctx);
    assert.doesNotMatch(resumed.content[0].text, /require Herdr or tmux|error/i, resumed.content[0].text);
    const second = await waitFor("resume result", () => results("scout").length >= 2 && results("scout")[1]);
    assert.equal(second.message.details.exitCode, 0, second.message.content);
    assert.match(second.message.content, /MARK-resume/);
    assert.match(second.message.content, /MARK-task/, "the resumed run sees the earlier history");
  });

  it("forwards ask_question to the parent and delivers the reply", async () => {
    await tool("subagent").execute("t6", { agent: "rpc-worker", name: "asker", task: "Decide. ASKME" }, undefined, undefined, ctx);
    const question = await waitFor("question", () =>
      pi.sent.find((s) => s.message.customType === "subagent_question" && JSON.stringify(s.message).includes("asker")));
    assert.match(JSON.stringify(question.message), /Which one\?/);
    assert.equal(results("asker").length, 0, "the child waits for the answer instead of exiting");
    const reply = await tool("subagent_message").execute("t7", { name: "asker", message: "The second. MARK-reply" }, undefined, undefined, ctx);
    assert.equal(reply.details.status, "steered");
    const [result] = await waitFor("asker result", () => results("asker").length && results("asker"));
    assert.equal(result.message.details.exitCode, 0, result.message.content);
    assert.match(result.message.content, /MARK-reply/);
  });

  it("/subagent-attach stops the RPC child and reopens the session in a pane", async () => {
    // A fake Herdr CLI: records calls, creates pane w1:p9, never runs anything.
    const log = join(root, "herdr.log");
    const fake = join(root, "fake-herdr");
    writeFileSync(fake, [
      "#!/bin/bash",
      'printf "%s\\n" "$*" >> "$FAKE_HERDR_LOG"',
      'case "$1 $2" in',
      '  "pane split") echo \'{"result":{"pane":{"pane_id":"w1:p9"}}}\' ;;',
      '  "pane list") echo \'{"result":{"panes":[]}}\' ;;',
      "esac",
    ].join("\n"));
    chmodSync(fake, 0o755);

    await tool("subagent").execute("t5", { agent: "rpc-worker", name: "takeover", task: "Work. MARK-attach" }, undefined, undefined, ctx);
    const running = await waitFor("takeover running", () =>
      [...testApi.runningSubagents.values()].find((r: any) => r.name === "takeover" && r.rpc));

    Object.assign(process.env, { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: join(root, "s.sock"), HERDR_BIN_PATH: fake, FAKE_HERDR_LOG: log });
    resetHerdrAvailabilityCache();
    try {
      const attach = pi.commands.find((c) => c.name === "subagent-attach");
      await attach.handler("takeover", ctx);
      const notice = pi.sent.filter((s) => s.message.customType === "notify").at(-1)!.message;
      assert.equal(notice.level, "info", notice.text);
      assert.match(notice.text, /Stopped the RPC run of "takeover" and reopened its session in herdr:w1:p9/);

      assert.ok(running.rpc.hasExited(), "RPC child stopped");
      const [handedOver] = await waitFor("hand-over notice", () => results("takeover").length && results("takeover"));
      assert.equal(handedOver.message.details.handedOver, true);
      assert.equal(handedOver.options.triggerTurn, false, "a hand-over does not wake the parent");

      const pane = [...testApi.runningSubagents.values()].find((r: any) => r.name === "takeover") as any;
      assert.equal(pane.surface, "herdr:w1:p9");
      assert.equal(pane.rpc, undefined);
      const calls = readFileSync(log, "utf8");
      assert.match(calls, /pane run w1:p9 bash .*takeover-attach-/);
      const script = readFileSync(pane.launchScriptFile, "utf8");
      assert.match(script, /pi --session '.*\.jsonl'/);
      assert.doesNotMatch(script, /--mode rpc|PI_SUBAGENT_AUTO_EXIT/);
      assert.match(script, /PI_SUBAGENT_SURFACE='herdr:w1:p9'/);
      pane.abortController.abort(); // nothing runs in the fake pane
    } finally {
      for (const k of ["HERDR_ENV", "HERDR_PANE_ID", "HERDR_SOCKET_PATH", "HERDR_BIN_PATH", "FAKE_HERDR_LOG"]) delete process.env[k];
      resetHerdrAvailabilityCache();
    }
  });
});
