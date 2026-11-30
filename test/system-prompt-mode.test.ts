/**
 * Tests for system-prompt mode frontmatter parsing, task routing, and CLI flags.
 * Exercises the real implementations exported by pi-extension/subagents/index.ts.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as subagentsModule from "../pi-extension/subagents/index.ts";

const testApi = (subagentsModule as any).__test__;

const AGENT_REPLACE = `---
name: test-replace
model: anthropic/claude-sonnet-4-20250514
tools: read
system-prompt: replace
auto-exit: true
---

You are a specialized agent.`;

const AGENT_APPEND = `---
name: test-append
model: anthropic/claude-sonnet-4-20250514
tools: read
system-prompt: append
---

You are an appended identity.`;

const AGENT_DEFAULT = `---
name: test-default
model: anthropic/claude-sonnet-4-20250514
tools: read
---

You are a default agent.`;

const AGENT_INVALID = `---
name: test-invalid
model: anthropic/claude-sonnet-4-20250514
tools: read
system-prompt: foobar
---

Body here.`;

describe("system-prompt mode (real extension code)", () => {
  it("parses system-prompt frontmatter values and ignores invalid ones", () => {
    const r1 = testApi.parseAgentDefinition(AGENT_REPLACE, "fallback");
    assert.equal(r1?.systemPromptMode, "replace");
    assert.equal(r1?.body, "You are a specialized agent.");

    const r2 = testApi.parseAgentDefinition(AGENT_APPEND, "fallback");
    assert.equal(r2?.systemPromptMode, "append");

    const r3 = testApi.parseAgentDefinition(AGENT_DEFAULT, "fallback");
    assert.equal(r3?.systemPromptMode, undefined);

    const r4 = testApi.parseAgentDefinition(AGENT_INVALID, "fallback");
    assert.equal(r4?.systemPromptMode, undefined);
  });

  it("applies --system-prompt or --append-system-prompt via applySandboxToParts", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-test-spm-flags-"));
    try {
      const replaceParts: string[] = [];
      testApi.applySandboxToParts(
        replaceParts,
        {
          agent: "test-replace",
          toolAllowlist: "read,ask_question",
          model: null,
          thinking: null,
          systemPromptMode: "replace",
          identity: "You are a specialized agent.",
          spawnable: null,
          autoExit: true,
          cwd: null,
          agentDir: null,
        },
        { artifactDir: dir, name: "test-replace" },
      );
      const replaceIdx = replaceParts.indexOf("--system-prompt");
      assert.ok(replaceIdx >= 0, "expected --system-prompt flag");
      const replaceFile = replaceParts[replaceIdx + 1].replace(/^'|'$/g, "");
      assert.equal(readFileSync(replaceFile, "utf8"), "You are a specialized agent.");

      const appendParts: string[] = [];
      testApi.applySandboxToParts(
        appendParts,
        {
          agent: "test-append",
          toolAllowlist: "read,ask_question",
          model: null,
          thinking: null,
          systemPromptMode: "append",
          identity: "You are an appended identity.",
          spawnable: null,
          autoExit: false,
          cwd: null,
          agentDir: null,
        },
        { artifactDir: dir, name: "test-append" },
      );
      const appendIdx = appendParts.indexOf("--append-system-prompt");
      assert.ok(appendIdx >= 0, "expected --append-system-prompt flag");
      const appendFile = appendParts[appendIdx + 1].replace(/^'|'$/g, "");
      assert.equal(readFileSync(appendFile, "utf8"), "You are an appended identity.");

      const defaultParts: string[] = [];
      testApi.applySandboxToParts(
        defaultParts,
        {
          agent: "test-default",
          toolAllowlist: "read,ask_question",
          model: null,
          thinking: null,
          systemPromptMode: null,
          identity: null,
          spawnable: null,
          autoExit: false,
          cwd: null,
          agentDir: null,
        },
        { artifactDir: dir, name: "test-default" },
      );
      assert.equal(defaultParts.includes("--system-prompt"), false);
      assert.equal(defaultParts.includes("--append-system-prompt"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("embeds identity in the task message only when not routed to the system prompt", () => {
    const withRole = testApi.buildSubagentTaskMessage({
      task: "Do the work",
      identity: "You are a default agent.",
      autoExit: true,
      inheritsConversationContext: false,
    });
    assert.match(withRole, /You are a default agent\./);

    const withoutRole = testApi.buildSubagentTaskMessage({
      task: "Do the work",
      identity: null,
      autoExit: true,
      inheritsConversationContext: false,
    });
    assert.doesNotMatch(withoutRole, /You are a default agent\./);
  });

  it("loads system-prompt modes from project .pi/agents/ files via loadAgentDefaults", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-test-spm-files-"));
    const projectDir = join(root, "project");
    const agentsDir = join(projectDir, ".pi", "agents");
    const globalDir = join(root, "global");
    mkdirSync(agentsDir, { recursive: true });
    mkdirSync(join(globalDir, "agents"), { recursive: true });

    writeFileSync(join(agentsDir, "test-replace.md"), AGENT_REPLACE);
    writeFileSync(join(agentsDir, "test-append.md"), AGENT_APPEND);
    writeFileSync(join(agentsDir, "test-default.md"), AGENT_DEFAULT);

    const prevCwd = process.cwd();
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevSubagentId = process.env.PI_SUBAGENT_ID;
    process.chdir(projectDir);
    process.env.PI_CODING_AGENT_DIR = globalDir;
    delete process.env.PI_SUBAGENT_ID;

    try {
      const t1 = testApi.loadAgentDefaults("test-replace");
      assert.equal(t1?.systemPromptMode, "replace");
      assert.equal(t1?.body, "You are a specialized agent.");

      const t2 = testApi.loadAgentDefaults("test-append");
      assert.equal(t2?.systemPromptMode, "append");

      const t3 = testApi.loadAgentDefaults("test-default");
      assert.equal(t3?.systemPromptMode, undefined);
    } finally {
      process.chdir(prevCwd);
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevSubagentId === undefined) delete process.env.PI_SUBAGENT_ID;
      else process.env.PI_SUBAGENT_ID = prevSubagentId;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
