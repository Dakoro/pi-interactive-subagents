import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  createSurface, createSurfaceSplit, sendCommand, sendLongCommand,
  readScreen, readScreenAsync, closeSurface, getMuxBackend, isMuxAvailable, pollForExit,
  buildExitTrailer, exitCodeFileFor,
} from "../pi-extension/subagents/mux.ts";
import { createHerdrStateReporter } from "../pi-extension/subagents/herdr-state.ts";
import {
  isHerdrAvailable, pickHerdrSplitTarget, resetHerdrAvailabilityCache,
} from "../pi-extension/subagents/herdr.ts";

describe("Herdr CLI contract", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-herdr-test-"));
  const log = join(dir, "calls.jsonl");
  const binary = join(dir, "herdr binary");
  const keys = ["PATH", "HERDR_ENV", "HERDR_PANE_ID", "HERDR_SOCKET_PATH", "HERDR_BIN_PATH", "PI_SUBAGENT_MUX", "TMUX", "HERDR_TEST_LOG", "HERDR_TEST_SPLIT", "HERDR_TEST_READ", "HERDR_TEST_FAIL", "HERDR_TEST_LIST", "PI_SUBAGENT_SURFACE"];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  const calls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s));

  before(() => {
    writeFileSync(binary, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.HERDR_TEST_LOG, JSON.stringify(args) + '\\n');
if (process.env.HERDR_TEST_FAIL && process.env.HERDR_TEST_FAIL === args[1]) process.exit(1);
if (args[0] === '--version') console.log('herdr 0.9.5');
else if (args[1] === 'split') console.log(process.env.HERDR_TEST_SPLIT || JSON.stringify({result:{pane:{pane_id:'w1:p2'}}}));
else if (args[1] === 'read') console.log(process.env.HERDR_TEST_READ || 'ready');
else if (args[1] === 'list') console.log(process.env.HERDR_TEST_LIST || '{"result":{"panes":[]}}');
else console.log('{}');
`, { mode: 0o755 });
    writeFileSync(join(dir, "tmux"), "#!/bin/sh\necho '%99'\n", { mode: 0o755 });
  });

  beforeEach(() => {
    Object.assign(process.env, {
      HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: join(dir, "socket"),
      HERDR_BIN_PATH: binary, PI_SUBAGENT_MUX: "auto", TMUX: "outer-tmux",
      PI_SUBAGENT_SURFACE: "herdr:w1:p1", HERDR_TEST_LOG: log, PATH: `${dir}:${saved.PATH}`,
    });
    delete process.env.HERDR_TEST_SPLIT;
    delete process.env.HERDR_TEST_READ;
    delete process.env.HERDR_TEST_FAIL;
    delete process.env.HERDR_TEST_LIST;
    writeFileSync(log, "");
  });

  after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("prefers Herdr over an outer tmux and never falls back if Herdr is unavailable", () => {
    assert.equal(getMuxBackend(), "herdr");
    process.env.HERDR_BIN_PATH = join(dir, "missing");
    assert.equal(isMuxAvailable(), false);
    assert.throws(() => createSurface("worker"), /No supported multiplexer/);
    process.env.PI_SUBAGENT_MUX = "tmux";
    assert.equal(getMuxBackend(), "tmux");
    assert.equal(createSurface("worker"), "%99");
    process.env.PI_SUBAGENT_MUX = "typo";
    assert.equal(isMuxAvailable(), false);
  });

  it("requires the caller pane and socket and never controls focused panes implicitly", () => {
    delete process.env.HERDR_PANE_ID;
    assert.equal(isMuxAvailable(), false);
    process.env.HERDR_PANE_ID = "w1:p1";
    delete process.env.HERDR_SOCKET_PATH;
    assert.equal(isMuxAvailable(), false);
  });

  it("splits off the caller without changing focus and labels the new pane", () => {
    const surface = createSurface("worker 'quoted'");
    assert.equal(surface, "herdr:w1:p2");
    assert.ok(calls().some(c => JSON.stringify(c) === JSON.stringify(["pane", "split", "w1:p1", "--direction", "right", "--no-focus"])));
    assert.deepEqual(calls().at(-1), ["pane", "rename", "w1:p2", "worker 'quoted'"]);
    createSurfaceSplit("child", "down", surface);
    assert.ok(calls().some(c => c[1] === "split" && c[2] === "w1:p2" && c[4] === "down"));
    assert.throws(() => createSurfaceSplit("child", "up", surface), /right\/down/);
  });

  it("rejects malformed split responses and keeps a pane when cosmetic renaming fails", () => {
    process.env.HERDR_TEST_SPLIT = "not-json";
    assert.throws(() => createSurface("worker"), /Invalid JSON/);
    process.env.HERDR_TEST_SPLIT = '{"error":{"message":"no pane"}}';
    assert.throws(() => createSurface("worker"), /Unexpected/);
    delete process.env.HERDR_TEST_SPLIT;
    process.env.HERDR_TEST_FAIL = "rename";
    assert.equal(createSurface("worker"), "herdr:w1:p2");
  });

  it("routes existing surfaces by handle and delivers arbitrary text as one CLI argument", async () => {
    process.env.PI_SUBAGENT_MUX = "tmux";
    const injectionMarker = join(dir, "must-not-exist");
    const text = `apostrophe ' ; $(touch ${injectionMarker})\nnext line`;
    sendCommand("herdr:w1:p2", text);
    assert.deepEqual(calls().at(-1), ["pane", "run", "w1:p2", text]);
    assert.equal(existsSync(injectionMarker), false);
    assert.equal(readScreen("herdr:w1:p2", 17), "ready\n");
    assert.equal(await readScreenAsync("herdr:w1:p2", 4), "ready\n");
    assert.deepEqual(calls().at(-1), ["pane", "read", "w1:p2", "--source", "recent-unwrapped", "--lines", "4"]);
    closeSurface("herdr:w1:p2");
    assert.deepEqual(calls().at(-1), ["pane", "close", "w1:p2"]);
  });

  it("uses a script for long launches and detects exit status from Herdr output", async () => {
    const command = "printf '%s' 'long launch'";
    const path = sendLongCommand("herdr:w1:p2", command, { scriptPath: join(dir, "launch script.sh") });
    assert.ok(readFileSync(path, "utf8").includes(command));
    assert.deepEqual(calls().at(-1), ["pane", "run", "w1:p2", `bash '${path}'`]);
    process.env.HERDR_TEST_READ = "__SUBAGENT_DONE_7__";
    assert.deepEqual(await pollForExit("herdr:w1:p2", new AbortController().signal, { interval: 10 }), { reason: "sentinel", exitCode: 7 });
  });

  it("launch trailer records the exit code in a file, then prints the sentinel", () => {
    for (const code of [0, 7]) {
      const file = exitCodeFileFor(join(dir, `session ${code}.jsonl`));
      const script = `(exit ${code})${buildExitTrailer(file)}`;
      const out = execFileSync("bash", ["-c", script], { encoding: "utf8" });
      assert.equal(readFileSync(file, "utf8"), `${code}\n`);
      assert.equal(existsSync(`${file}.tmp`), false, "temp file must be renamed away");
      assert.match(out, new RegExp(`__SUBAGENT_DONE_${code}__`));
      // Neither the script text nor a typed launch line may look like a sentinel.
      assert.doesNotMatch(script, /__SUBAGENT_DONE_\d+__/);
      rmSync(file, { force: true });
    }
  });

  it("detects completion from the exit-code file when the pane shows no sentinel", async () => {
    // What smoke-2 looked like: pi had exited, but the sentinel line was not in the pane.
    process.env.HERDR_TEST_READ = "To resume this session:\npi --session abc\n$ ";
    const file = exitCodeFileFor(join(dir, "smoke-2.jsonl"));
    writeFileSync(file, "0\n");
    const result = await pollForExit("herdr:w1:p2", new AbortController().signal, { interval: 10, exitCodeFile: file });
    assert.deepEqual(result, { reason: "exitcode", exitCode: 0 });
    assert.equal(existsSync(file), false, "the exit-code file is consumed");
  });

  it("ignores a partial exit-code file until it holds an integer", async () => {
    process.env.HERDR_TEST_READ = "still running";
    const file = exitCodeFileFor(join(dir, "partial.jsonl"));
    writeFileSync(file, "");
    const controller = new AbortController();
    let ticks = 0;
    const result = await pollForExit("herdr:w1:p2", controller.signal, {
      interval: 10,
      exitCodeFile: file,
      onTick() {
        if (++ticks === 3) writeFileSync(file, "3\n");
      },
    });
    assert.deepEqual(result, { reason: "exitcode", exitCode: 3 });
    assert.ok(ticks >= 3);
  });

  it("stops waiting with a pane-lost error after repeated read failures", async () => {
    process.env.HERDR_TEST_FAIL = "read";
    const result = await pollForExit("herdr:w1:p9", new AbortController().signal, {
      interval: 5,
      exitCodeFile: exitCodeFileFor(join(dir, "gone.jsonl")),
      screenReadIntervalMs: 0, // read on every tick to keep the test fast
      maxConsecutiveReadFailures: 3,
    });
    assert.equal(result.reason, "error");
    assert.equal(result.exitCode, 1);
    assert.equal(result.paneLost, true);
    assert.match(result.errorMessage ?? "", /Lost the subagent pane herdr:w1:p9: 3 consecutive reads failed/);
  });

  it("reads the pane once, then only every screenReadIntervalMs, while files are checked every tick", async () => {
    process.env.HERDR_TEST_READ = "still working";
    const file = exitCodeFileFor(join(dir, "spaced.jsonl"));
    let ticks = 0;
    const result = await pollForExit("herdr:w1:p2", new AbortController().signal, {
      interval: 5,
      exitCodeFile: file,
      screenReadIntervalMs: 60_000,
      onTick() {
        if (++ticks === 20) writeFileSync(file, "0\n");
      },
    });
    assert.deepEqual(result, { reason: "exitcode", exitCode: 0 });
    const reads = calls().filter((c) => c[0] === "pane" && c[1] === "read").length;
    assert.equal(reads, 1, `expected a single pane read over ${ticks} ticks, got ${reads}`);
  });

  it("polls the pane at options.interval when no file signal is configured", async () => {
    process.env.HERDR_TEST_READ = "still working";
    let ticks = 0;
    const result = await pollForExit("herdr:w1:p2", new AbortController().signal, {
      interval: 10,
      onTick() {
        if (++ticks === 2) process.env.HERDR_TEST_READ = "__SUBAGENT_DONE_0__";
      },
    });
    assert.deepEqual(result, { reason: "sentinel", exitCode: 0 });
    const reads = calls().filter((c) => c[0] === "pane" && c[1] === "read").length;
    assert.ok(reads >= 2, `expected repeated pane reads without file signals, got ${reads}`);
  });

  it("prefers a file signal over giving up when the pane is already gone", async () => {
    process.env.HERDR_TEST_FAIL = "read";
    const file = exitCodeFileFor(join(dir, "closed-after-exit.jsonl"));
    writeFileSync(file, "0\n");
    const result = await pollForExit("herdr:w1:p9", new AbortController().signal, {
      interval: 5,
      exitCodeFile: file,
      maxConsecutiveReadFailures: 1,
    });
    assert.deepEqual(result, { reason: "exitcode", exitCode: 0 });
  });

  it("probes the herdr binary once, not on every availability check", () => {
    resetHerdrAvailabilityCache();
    assert.equal(isHerdrAvailable(), true);
    assert.equal(isHerdrAvailable(), true);
    assert.equal(getMuxBackend(), "herdr");
    assert.equal(isMuxAvailable(), true);
    assert.equal(calls().filter((c) => c[0] === "--version").length, 1);
    // Environment checks are not cached: leaving Herdr is seen immediately.
    delete process.env.HERDR_ENV;
    assert.equal(isHerdrAvailable(), false);
  });

  it("does not permanently cache a failed herdr binary probe", () => {
    resetHerdrAvailabilityCache();
    const missing = join(dir, "transient-herdr");
    process.env.HERDR_BIN_PATH = missing;
    assert.equal(isHerdrAvailable(), false);
    // Binary becomes available later: next probe succeeds without cache reset.
    writeFileSync(missing, "#!/bin/sh\necho 'herdr 0.9.5'\n", { mode: 0o755 });
    assert.equal(isHerdrAvailable(), true);
    rmSync(missing, { force: true });
  });

  const paneList = (panes: Array<[string, number]>) =>
    JSON.stringify({ result: { panes: panes.map(([pane_id, rows]) => ({ pane_id, scroll: { viewport_rows: rows } })) } });

  it("splits the caller to the right when no sibling subagent is live", () => {
    assert.deepEqual(pickHerdrSplitTarget([]), { parent: "w1:p1", direction: "right" });
    assert.equal(calls().some((c) => c[1] === "list"), false, "no list call needed");
    // tmux handles are ignored.
    assert.deepEqual(pickHerdrSplitTarget(["%3"]), { parent: "w1:p1", direction: "right" });
  });

  it("stacks new subagents under the tallest live sibling", () => {
    process.env.HERDR_TEST_LIST = paneList([["w1:p1", 48], ["w1:p2", 23], ["w1:p3", 24], ["w2:p1", 50]]);
    // w2:p1 is taller but is not a sibling, so it is never chosen.
    assert.deepEqual(pickHerdrSplitTarget(["herdr:w1:p2", "herdr:w1:p3"]), { parent: "w1:p3", direction: "down" });

    const surface = createSurface("scout-3", ["herdr:w1:p2", "herdr:w1:p3"]);
    assert.equal(surface, "herdr:w1:p2"); // id returned by the fake split
    assert.ok(calls().some((c) => JSON.stringify(c) === JSON.stringify(["pane", "split", "w1:p3", "--direction", "down", "--no-focus"])));
  });

  it("falls back to a right split of the caller when siblings are gone or the list fails", () => {
    process.env.HERDR_TEST_LIST = paneList([["w1:p1", 48]]);
    assert.deepEqual(pickHerdrSplitTarget(["herdr:w1:p7"]), { parent: "w1:p1", direction: "right" });
    process.env.HERDR_TEST_LIST = "not json";
    assert.deepEqual(pickHerdrSplitTarget(["herdr:w1:p7"]), { parent: "w1:p1", direction: "right" });
    process.env.HERDR_TEST_FAIL = "list";
    assert.deepEqual(pickHerdrSplitTarget(["herdr:w1:p7"]), { parent: "w1:p1", direction: "right" });
  });

  it("reports lifecycle states in order and releases only its own source", async () => {
    const reporter = createHerdrStateReporter();
    await Promise.all([reporter.report("working"), reporter.report("blocked", "Question?"), reporter.report("idle"), reporter.release()]);
    const entries = calls();
    assert.deepEqual(entries.map(c => c[1]), ["report-agent", "report-agent", "report-agent", "release-agent"]);
    assert.deepEqual(entries.slice(0, 3).map(c => c[c.indexOf("--state") + 1]), ["working", "blocked", "idle"]);
    assert.ok(entries.every(c => c[2] === "w1:p1" && c[c.indexOf("--source") + 1] === "pi-interactive-subagents"));
    const seqs = entries.map(c => Number(c[c.indexOf("--seq") + 1]));
    assert.ok(seqs.every((s, i) => i === 0 || s > seqs[i - 1]));
  });

  it("does no state reporting outside Herdr and tolerates reporting failures", async () => {
    delete process.env.HERDR_ENV;
    await createHerdrStateReporter().report("working");
    assert.deepEqual(calls(), []);
    process.env.HERDR_ENV = "1";
    process.env.PI_SUBAGENT_SURFACE = "%99";
    await createHerdrStateReporter().report("working");
    assert.deepEqual(calls(), []);
    process.env.PI_SUBAGENT_SURFACE = "herdr:w1:p1";
    process.env.HERDR_TEST_FAIL = "report-agent";
    await createHerdrStateReporter().report("working");
  });
});
