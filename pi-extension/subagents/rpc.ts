// RPC transport: a subagent run as `pi --mode rpc`, a child process of the
// parent pi, instead of a command typed into a multiplexer pane.
//
// The parent writes JSONL commands on the child's stdin (the task as a
// `prompt`, skills as follow-ups) and reads JSONL responses and events on its
// stdout. Completion is the child's own exit: subagent-done.ts shuts an
// auto-exit session down once its run has settled. Everything else the pane
// transport relies on (steering files, `.ask` files, the activity snapshot,
// the `.exit` error sidecar, the session file) is written by subagent-done.ts
// in both transports and is read the same way.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { interpretExitSidecar, type PollResult } from "./mux.ts";

export interface RpcExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface RpcResponse {
  type: "response";
  id?: string;
  command: string;
  success: boolean;
  data?: any;
  error?: string;
}

export interface RpcChild {
  readonly pid: number | undefined;
  /** Resolves once the process has exited (never rejects). */
  readonly exited: Promise<RpcExit>;
  hasExited(): boolean;
  exitInfo(): RpcExit | null;
  /** Send one command and wait for its response. Rejects on timeout or exit. */
  send(command: Record<string, unknown>, timeoutMs?: number): Promise<RpcResponse>;
  /**
   * Abort the current run, close stdin (pi's orderly shutdown), then SIGTERM
   * and SIGKILL if it is still alive after `graceMs`.
   */
  stop(graceMs?: number): Promise<RpcExit>;
}

/** Events too frequent or too large to be worth logging line by line. */
const UNLOGGED_EVENTS = new Set(["message_update", "tool_execution_update"]);
export const DEFAULT_RPC_RESPONSE_TIMEOUT_MS = 120_000;

/** Write a launch script, as the pane transport does, so a run can be inspected or replayed. */
export function writeRpcLaunchScript(scriptPath: string, command: string, preamble: string[]): void {
  mkdirSync(dirname(scriptPath), { recursive: true });
  writeFileSync(scriptPath, ["#!/bin/bash", ...preamble, command].join("\n") + "\n", { mode: 0o700 });
}

/**
 * Start `bash <scriptPath>`; the script must `exec pi --mode rpc …` so the
 * process the parent holds is pi itself. Responses, events (except streaming
 * deltas) and stderr are appended to `logFile`.
 */
export function startRpcChild(opts: { scriptPath: string; logFile: string; env?: NodeJS.ProcessEnv }): RpcChild {
  mkdirSync(dirname(opts.logFile), { recursive: true });
  const log = (record: Record<string, unknown>) => {
    try {
      appendFileSync(opts.logFile, JSON.stringify({ t: new Date().toISOString(), ...record }) + "\n");
    } catch {}
  };

  const proc = spawn("bash", [opts.scriptPath], {
    env: opts.env ?? process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let exitInfo: RpcExit | null = null;
  const pending = new Map<string, { resolve: (r: RpcResponse) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  let counter = 0;

  const exited = new Promise<RpcExit>((resolve) => {
    proc.on("exit", (code, signal) => {
      exitInfo = { code, signal };
      log({ kind: "exit", code, signal });
      for (const [id, waiter] of pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`pi exited (code ${code ?? "none"}${signal ? `, ${signal}` : ""}) before answering ${id}`));
      }
      pending.clear();
      resolve(exitInfo);
    });
    proc.on("error", (err) => {
      log({ kind: "spawn-error", error: String(err) });
      if (!exitInfo) {
        exitInfo = { code: 127, signal: null };
        resolve(exitInfo);
      }
    });
  });
  // A write after the child exited raises EPIPE on the stream: not fatal.
  proc.stdin.on("error", () => {});

  // Strict JSONL: split on LF bytes only (U+2028/U+2029 are valid inside JSON).
  let buffered = Buffer.alloc(0);
  proc.stdout.on("data", (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    for (let nl = buffered.indexOf(0x0a); nl !== -1; nl = buffered.indexOf(0x0a)) {
      const line = buffered.subarray(0, nl).toString("utf8").replace(/\r$/, "");
      buffered = buffered.subarray(nl + 1);
      if (!line.trim()) continue;
      let record: any;
      try {
        record = JSON.parse(line);
      } catch {
        log({ kind: "unparsed-stdout", line: line.slice(0, 500) });
        continue;
      }
      if (record?.type === "response") {
        log({ kind: "response", command: record.command, id: record.id, success: record.success, error: record.error });
        const waiter = record.id ? pending.get(record.id) : undefined;
        if (waiter) {
          pending.delete(record.id);
          clearTimeout(waiter.timer);
          waiter.resolve(record);
        }
      } else if (!UNLOGGED_EVENTS.has(record?.type)) {
        log({ kind: "event", event: summarizeEvent(record) });
      }
    }
  });
  proc.stderr.on("data", (chunk: Buffer) => log({ kind: "stderr", text: chunk.toString("utf8").slice(0, 4000) }));

  const child: RpcChild = {
    get pid() { return proc.pid; },
    exited,
    hasExited: () => exitInfo !== null,
    exitInfo: () => exitInfo,
    send(command, timeoutMs = DEFAULT_RPC_RESPONSE_TIMEOUT_MS) {
      if (exitInfo) return Promise.reject(new Error("pi has already exited"));
      const id = typeof command.id === "string" ? command.id : `req-${++counter}`;
      return new Promise<RpcResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`pi did not answer ${command.type} within ${timeoutMs} ms`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        proc.stdin.write(JSON.stringify({ ...command, id }) + "\n");
      });
    },
    async stop(graceMs = 5_000) {
      if (exitInfo) return exitInfo;
      try {
        proc.stdin.write(JSON.stringify({ type: "abort", id: `stop-${++counter}` }) + "\n");
        proc.stdin.end();
      } catch {}
      const timeout = (ms: number) => new Promise<null>((r) => setTimeout(() => r(null), ms).unref());
      if (await Promise.race([exited, timeout(graceMs)])) return exitInfo!;
      proc.kill("SIGTERM");
      if (await Promise.race([exited, timeout(2_000)])) return exitInfo!;
      proc.kill("SIGKILL");
      return exited;
    },
  };
  return child;
}

/** Keep the log readable: event type plus the fields that tell what happened. */
function summarizeEvent(e: any): Record<string, unknown> {
  const out: Record<string, unknown> = { type: e?.type };
  if (e?.toolName) out.toolName = e.toolName;
  if (e?.toolCallId) out.toolCallId = e.toolCallId;
  if (typeof e?.isError === "boolean") out.isError = e.isError;
  if (typeof e?.aborted === "boolean") out.aborted = e.aborted;
  if (e?.message?.role) out.role = e.message.role;
  if (e?.message?.stopReason) out.stopReason = e.message.stopReason;
  if (e?.message?.errorMessage) out.errorMessage = String(e.message.errorMessage).slice(0, 500);
  return out;
}

/**
 * Send the first user message of a run: the task as a prompt, then each skill
 * command as a follow-up, the order in which the pane transport's positional
 * arguments deliver them.
 */
export async function sendRpcTask(child: RpcChild, task: string, followUps: string[] = []): Promise<void> {
  const first = await child.send({ type: "prompt", message: task });
  if (!first.success) throw new Error(`pi refused the task: ${first.error ?? "unknown error"}`);
  for (const message of followUps) {
    const res = await child.send({ type: "prompt", message, streamingBehavior: "followUp" });
    if (!res.success) throw new Error(`pi refused "${message}": ${res.error ?? "unknown error"}`);
  }
}

/**
 * Wait for an RPC subagent to finish: the `.exit` error sidecar (written by
 * subagent-done.ts on a failed turn) wins, otherwise the process exit code.
 * `onTick` runs every `interval` while waiting (status, questions).
 */
export async function waitForRpcExit(
  child: RpcChild,
  signal: AbortSignal,
  options: { sessionFile: string; interval?: number; onTick?: () => void },
): Promise<PollResult> {
  const interval = options.interval ?? 1000;
  const sidecar = () => {
    const file = `${options.sessionFile}.exit`;
    if (!existsSync(file)) return null;
    try {
      const data = JSON.parse(readFileSync(file, "utf8"));
      rmSync(file, { force: true });
      return interpretExitSidecar(data);
    } catch {
      return null;
    }
  };
  for (;;) {
    if (signal.aborted) throw new Error("Aborted while waiting for subagent to finish");
    options.onTick?.();
    const fromSidecar = sidecar();
    if (fromSidecar) return fromSidecar;
    if (child.hasExited()) {
      const exit = child.exitInfo()!;
      return sidecar() ?? { reason: "exitcode", exitCode: exit.code ?? (exit.signal ? 128 : 1) };
    }
    await Promise.race([child.exited, new Promise((r) => setTimeout(r, interval).unref())]);
  }
}
