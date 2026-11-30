/**
 * Integration tests for the full subagent lifecycle (Herdr or tmux).
 *
 * These tests spawn REAL pi sessions with REAL LLM calls.
 * Each test opens a multiplexer pane, runs pi with a task that uses the
 * subagent tools, and verifies the outcome via marker files, session artifacts,
 * and screen output.
 *
 * Run inside Herdr or tmux:
 *   npm run test:integration
 *
 * Configuration:
 *   PI_TEST_MODEL     — optional model override for parent & child pi sessions
 *   PI_TEST_TIMEOUT   — per-test timeout in ms (default: 120000)
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readSubagentLoadout } from "../../pi-extension/subagents/session.ts";
import {
  getActiveMuxBackend,
  createTestEnv,
  cleanupTestEnv,
  createTrackedSurface,
  closeTrackedSurface,
  listSubagentSessionFiles,
  startPi,
  waitForScreen,
  waitForFile,
  sleep,
  uniqueId,
  trackTempFile,
  readScreen,
  readScreenAsync,
  TEST_MODEL,
  PI_TIMEOUT,
  type TestEnv,
} from "./harness.ts";

const backend = getActiveMuxBackend();

if (!backend) {
  console.log("⚠️  Neither Herdr nor tmux is available — skipping subagent lifecycle integration tests");
  console.log("   Run inside Herdr or tmux to enable these tests.");
}

function modelLine(): string {
  return TEST_MODEL ? `  model: "${TEST_MODEL}"` : "";
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Wait until the parent pi renders at least `expectedCount` successful
 * subagent_result card(s) (`✓ <name>`). Unlike matching a word from the prompt,
 * this never false-matches the echoed user task and only succeeds AFTER
 * watchSubagent() has closed the child pane and delivered the result.
 */
async function waitForSubagentResult(
  surface: string,
  name: string,
  expectedCount = 1,
  timeout: number = PI_TIMEOUT,
): Promise<string> {
  const pattern = new RegExp(`✓\\s+${escapeRegExp(name)}`, "g");
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const screen = stripAnsi(await readScreenAsync(surface, 300));
      const matches = screen.match(pattern);
      if ((matches?.length ?? 0) >= expectedCount) return screen;
    } catch {}
    await sleep(500);
  }

  let finalScreen = "";
  try {
    finalScreen = stripAnsi(readScreen(surface, 300));
  } catch {}
  throw new Error(
    `Timeout (${timeout}ms) waiting for ${expectedCount}x "✓ ${name}" result card.\nLast screen:\n${finalScreen.slice(-1000)}`,
  );
}

if (backend) {
  describe(`subagent-lifecycle [${backend}]`, { timeout: PI_TIMEOUT * 3 }, () => {
    let env: TestEnv;

    before(() => {
      env = createTestEnv();
    });

    after(() => {
      cleanupTestEnv(env);
    });

    // ── Basic spawn + completion + session/loadout artifacts ──

    it("spawns a subagent that writes a file and records session + loadout artifacts", async () => {
      const id = uniqueId();
      const markerFile = `/tmp/pi-integ-echo-${id}.txt`;
      trackTempFile(env, markerFile);
      const beforeSessions = new Set(listSubagentSessionFiles(env.dir));

      const surface = createTrackedSurface(env, `echo-${id}`);
      try {
        await sleep(1000);

        const task = [
          `Call the subagent tool with these EXACT parameters:`,
          `  name: "Echo-${id}"`,
          `  agent: "test-echo"`,
          modelLine(),
          `  task: "Run this bash command: echo 'PASS_${id}' > '${markerFile}'"`,
          `Do not do anything else. Just call the subagent tool once.`,
          `After you receive the subagent result, confirm completion briefly.`,
        ]
          .filter(Boolean)
          .join("\n");

        startPi(surface, env.dir, task);

        const content = await waitForFile(markerFile, PI_TIMEOUT, /PASS/);
        assert.ok(
          content.includes(`PASS_${id}`),
          `Marker file should contain PASS_${id}. Got: ${content.trim()}`,
        );

        await waitForSubagentResult(surface, `Echo-${id}`);

        // Verify a new subagent session file + sandbox loadout sidecar were written
        const created = listSubagentSessionFiles(env.dir).filter((f) => !beforeSessions.has(f));
        assert.ok(created.length >= 1, "Expected at least one new subagent session file");
        const sessionFile = created.at(-1)!;
        const lines = readFileSync(sessionFile, "utf8").trim().split("\n");
        assert.ok(lines.length >= 2, `Session should have >=2 entries, got ${lines.length}`);
        const header = JSON.parse(lines[0]);
        assert.equal(header.type, "session", "First entry should be session header");
        assert.ok(header.id, "Session header should have an id");

        const loadout = readSubagentLoadout(sessionFile);
        assert.ok(loadout, "Subagent session should have a .loadout.json sidecar");
        assert.equal(loadout.agent, "test-echo");
        assert.ok(loadout.toolAllowlist?.includes("bash"), "Loadout should capture tool allowlist");
      } finally {
        closeTrackedSurface(env, surface);
      }
    });

    // ── In-progress activity snapshots ──

    it("keeps a long active tool call from surfacing false stalled status", async () => {
      const id = uniqueId();
      const startFile = `/tmp/pi-integ-status-start-${id}.txt`;
      const markerFile = `/tmp/pi-integ-status-${id}.txt`;
      trackTempFile(env, startFile);
      trackTempFile(env, markerFile);

      const surface = createTrackedSurface(env, `status-${id}`);
      try {
        await sleep(1000);

        const task = [
          `Call the subagent tool with these EXACT parameters:`,
          `  name: "Status-${id}"`,
          `  agent: "test-echo"`,
          modelLine(),
          `  task: "Run this bash command: echo 'START_${id}' > '${startFile}'; sleep 70; echo 'STATUS_${id}' > '${markerFile}'"`,
          `Do not do anything else. Just call the subagent tool once.`,
          `After you receive the subagent result, confirm completion briefly.`,
        ]
          .filter(Boolean)
          .join("\n");

        startPi(surface, env.dir, task);

        const activeScreen = await waitForScreen(
          surface,
          /active[\s\S]*bash|bash[\s\S]*active/i,
          PI_TIMEOUT,
          300,
        );
        assert.doesNotMatch(
          activeScreen,
          /Subagent status[\s\S]*stalled|stalled[\s\S]*Subagent status/i,
        );

        await waitForFile(startFile, PI_TIMEOUT, /START_/);
        assert.equal(existsSync(markerFile), false, "Completion marker should not exist before sleep ends");
        await sleep(65_000);
        const watchdogScreen = readScreen(surface, 300);
        assert.doesNotMatch(
          watchdogScreen,
          /Subagent status[\s\S]*stalled|stalled[\s\S]*Subagent status/i,
        );

        const content = await waitForFile(markerFile, PI_TIMEOUT, /STATUS_/);
        assert.ok(content.includes(`STATUS_${id}`), `Marker file should contain STATUS_${id}`);

        await waitForSubagentResult(surface, `Status-${id}`);
      } finally {
        closeTrackedSurface(env, surface);
      }
    });

    // ── Parallel subagent spawn ──

    it("spawns two subagents in parallel and both complete", async () => {
      const id = uniqueId();
      const fileA = `/tmp/pi-integ-para-${id}-a.txt`;
      const fileB = `/tmp/pi-integ-para-${id}-b.txt`;
      trackTempFile(env, fileA);
      trackTempFile(env, fileB);

      const surface = createTrackedSurface(env, `parallel-${id}`);
      try {
        await sleep(1000);

        const task = [
          `You must call the subagent tool TWICE in the same turn. Make both calls before waiting for results.`,
          ``,
          `First call:`,
          `  name: "ParaA-${id}"`,
          `  agent: "test-echo"`,
          modelLine(),
          `  task: "Run: echo 'DONE_A_${id}' > '${fileA}'"`,
          ``,
          `Second call:`,
          `  name: "ParaB-${id}"`,
          `  agent: "test-echo"`,
          modelLine(),
          `  task: "Run: echo 'DONE_B_${id}' > '${fileB}'"`,
          ``,
          `Call both subagent tools NOW, do not wait between them.`,
        ]
          .filter(Boolean)
          .join("\n");

        startPi(surface, env.dir, task);

        const [contentA, contentB] = await Promise.all([
          waitForFile(fileA, PI_TIMEOUT, /DONE_A/),
          waitForFile(fileB, PI_TIMEOUT, /DONE_B/),
        ]);

        assert.ok(contentA.includes(`DONE_A_${id}`), "File A should contain marker");
        assert.ok(contentB.includes(`DONE_B_${id}`), "File B should contain marker");

        // Wait until the parent has closed BOTH child panes and rendered both result cards.
        await Promise.all([
          waitForSubagentResult(surface, `ParaA-${id}`),
          waitForSubagentResult(surface, `ParaB-${id}`),
        ]);
      } finally {
        closeTrackedSurface(env, surface);
      }
    });

    // ── Fork mode via session-mode: fork frontmatter ──

    it("fork agent creates a child session linked to the parent", async () => {
      const id = uniqueId();
      const markerFile = `/tmp/pi-integ-fork-${id}.txt`;
      trackTempFile(env, markerFile);
      const beforeSessions = new Set(listSubagentSessionFiles(env.dir));

      const surface = createTrackedSurface(env, `fork-${id}`);
      try {
        await sleep(1000);

        const task = [
          `Call the subagent tool with these EXACT parameters:`,
          `  name: "Fork-${id}"`,
          `  agent: "test-fork"`,
          modelLine(),
          `  task: "Run this bash command: echo 'FORK_OK_${id}' > '${markerFile}'"`,
          `After you receive the result, confirm completion briefly.`,
        ]
          .filter(Boolean)
          .join("\n");

        startPi(surface, env.dir, task);

        const content = await waitForFile(markerFile, PI_TIMEOUT, /FORK_OK/);
        assert.ok(content.includes(`FORK_OK_${id}`), "Fork marker file should contain marker");

        await waitForSubagentResult(surface, `Fork-${id}`);

        const created = listSubagentSessionFiles(env.dir).filter((f) => !beforeSessions.has(f));
        assert.ok(created.length >= 1, "Expected a new forked subagent session file");
        const sessionFile = created.at(-1)!;
        const entries = readFileSync(sessionFile, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
        const header = entries[0];
        assert.equal(header.type, "session", "First entry should be session header");
        assert.ok(header.parentSession, "Fork session should have parentSession field");
        assert.ok(entries.length >= 2, "Fork session should have entries beyond header");
      } finally {
        closeTrackedSurface(env, surface);
      }
    });

    // ── ask_question + subagent_message reply loop ──

    it("delivers ask_question to parent and continues when parent replies via subagent_message", async () => {
      const id = uniqueId();
      const token = `TOKEN_${id}`;
      const markerFile = `/tmp/pi-integ-ask-${id}.txt`;
      trackTempFile(env, markerFile);

      const surface = createTrackedSurface(env, `ask-${id}`);
      try {
        await sleep(1000);

        const task = [
          `Follow these two steps:`,
          `1. Call the subagent tool once with:`,
          `   name: "Ask-${id}"`,
          `   agent: "test-ask"`,
          modelLine(),
          `   task: "Ask the orchestrator for the secret token using ask_question. Once you receive it, run: echo '<TOKEN>' > '${markerFile}'"`,
          `2. When "Ask-${id}" asks you a question, immediately reply using:`,
          `   subagent_message({ name: "Ask-${id}", message: "The token is ${token}" })`,
          `After "Ask-${id}" finishes, confirm completion briefly.`,
        ]
          .filter(Boolean)
          .join("\n");

        startPi(surface, env.dir, task);

        const content = await waitForFile(markerFile, PI_TIMEOUT, new RegExp(token));
        assert.ok(
          content.includes(token),
          `Marker file should contain token ${token}. Got: ${content.trim()}`,
        );

        await waitForSubagentResult(surface, `Ask-${id}`);
      } finally {
        closeTrackedSurface(env, surface);
      }
    });

    // ── Agent discovery + resume finished subagent by name ──

    it("discovers project-local agents and resumes a finished subagent via subagent_message", async () => {
      const id = uniqueId();
      const firstFile = `/tmp/pi-integ-resume-1-${id}.txt`;
      const secondFile = `/tmp/pi-integ-resume-2-${id}.txt`;
      trackTempFile(env, firstFile);
      trackTempFile(env, secondFile);

      const surface = createTrackedSurface(env, `resume-${id}`);
      try {
        await sleep(1000);

        const task = [
          `Follow these three steps in order:`,
          `1. Call subagents_list to verify available agents.`,
          `2. Call subagent once with:`,
          `   name: "Resume-${id}"`,
          `   agent: "test-echo"`,
          modelLine(),
          `   task: "Run: echo 'STEP1_${id}' > '${firstFile}'"`,
          `3. After "Resume-${id}" finishes and returns its result, resume it by calling:`,
          `   subagent_message({ name: "Resume-${id}", message: "Run: echo 'STEP2_${id}' > '${secondFile}'" })`,
          `After the resumed run finishes, confirm completion briefly.`,
        ]
          .filter(Boolean)
          .join("\n");

        startPi(surface, env.dir, task);

        const content1 = await waitForFile(firstFile, PI_TIMEOUT, /STEP1_/);
        assert.ok(content1.includes(`STEP1_${id}`), "First step marker should exist");

        const content2 = await waitForFile(secondFile, PI_TIMEOUT, /STEP2_/);
        assert.ok(content2.includes(`STEP2_${id}`), "Second (resumed) step marker should exist");

        // Wait for both the initial run and the resumed run to deliver their result cards.
        await waitForSubagentResult(surface, `Resume-${id}`, 2);
      } finally {
        closeTrackedSurface(env, surface);
      }
    });
  });
}
