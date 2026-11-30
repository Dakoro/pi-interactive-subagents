/**
 * sandbox_run: run a command inside the agent's OpenShell sandbox, and nowhere else.
 *
 * Loaded into a child pi process via `--extension` when an agent's `tools`
 * frontmatter lists `sandbox_run` (see getToolExtensionPath in ../index.ts).
 *
 * An agent with `bash` runs commands on the host. An agent with only
 * `sandbox_run` cannot: every command goes through a trusted host script
 * (`sandbox-run.sh exec`), which runs it inside the OpenShell sandbox the
 * orchestrator prepared for this agent, with an empty allowlisted environment
 * and resource limits, and refuses when that sandbox did not pass its
 * isolation self-test.
 *
 * The sandbox is selected by the agent's own name (PI_SUBAGENT_NAME, set by
 * the parent at launch); the model cannot choose another sandbox or script.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const DEFAULT_TIMEOUT_S = 120;
export const MAX_TIMEOUT_S = 900;
const MAX_OUTPUT_BYTES = 256 * 1024;
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The trusted host script. Not configurable from the model. */
export function sandboxScriptPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PI_SANDBOX_RUN_SCRIPT) return env.PI_SANDBOX_RUN_SCRIPT;
  const agentDir = env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  return join(agentDir, "sandbox", "sandbox-run.sh");
}

export function clampTimeout(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : DEFAULT_TIMEOUT_S;
  return Math.min(Math.max(n, 1), MAX_TIMEOUT_S);
}

export interface SandboxRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Run `sandbox-run.sh exec <agent-id> <timeout> -- <command>` on the host. */
export function runInSandbox(
  command: string,
  timeoutS: number,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<SandboxRunResult> {
  const agentId = env.PI_SUBAGENT_NAME ?? "";
  if (!AGENT_ID_RE.test(agentId)) {
    return Promise.reject(
      new Error(
        `sandbox_run: this agent has no valid sandbox identity (PI_SUBAGENT_NAME=${JSON.stringify(agentId)}). ` +
          `Do not execute target code; report the missing sandbox as a blocker.`,
      ),
    );
  }
  const script = sandboxScriptPath(env);
  if (!isAbsolute(script) || !existsSync(script)) {
    return Promise.reject(
      new Error(
        `sandbox_run is not configured: ${script} does not exist. ` +
          `Do not execute target code; report the missing sandbox as a blocker.`,
      ),
    );
  }
  return new Promise((resolve) => {
    execFile(
      "bash",
      [script, "exec", agentId, String(timeoutS), "--", command],
      {
        env,
        signal,
        timeout: (timeoutS + 60) * 1000,
        maxBuffer: MAX_OUTPUT_BYTES * 2,
        encoding: "utf8",
      },
      (error: any, stdout, stderr) => {
        const exitCode =
          typeof error?.code === "number" ? error.code : error ? 1 : 0;
        resolve({
          exitCode,
          stdout: truncate(String(stdout ?? "")),
          stderr: truncate(String(stderr ?? "") || (error && typeof error.code !== "number" ? String(error.message) : "")),
        });
      },
    );
  });
}

function truncate(text: string): string {
  if (Buffer.byteLength(text) <= MAX_OUTPUT_BYTES) return text;
  return `${Buffer.from(text).subarray(0, MAX_OUTPUT_BYTES).toString("utf8")}\n[output truncated at ${MAX_OUTPUT_BYTES} bytes]`;
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "sandbox_run",
    label: "Sandbox Run",
    description:
      "Run a shell command inside your isolated OpenShell sandbox (no network, empty environment, " +
      "read-only target copy, writable scratch only, CPU/memory/time limits). This is the only way " +
      "you can execute anything. The target copy is at $TARGET and your writable scratch at $SCRATCH. " +
      "If the result says CONTROL_MISSING or the tool fails, do not try to execute another way: " +
      "report the exact message as a blocker.",
    parameters: Type.Object({
      command: Type.String({ description: "Shell command, run with /bin/sh -c inside the sandbox" }),
      timeout: Type.Optional(
        Type.Number({ description: `Wall-clock limit in seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S})` }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      const timeoutS = clampTimeout(params.timeout);
      const result = await runInSandbox(params.command, timeoutS, process.env, signal);
      const text =
        `exit code: ${result.exitCode}\n` +
        `--- stdout ---\n${result.stdout}` +
        (result.stderr ? `\n--- stderr ---\n${result.stderr}` : "");
      return {
        content: [{ type: "text", text }],
        details: { exitCode: result.exitCode, timeoutS },
      };
    },
  });
}
