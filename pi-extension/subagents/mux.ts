/**
 * Terminal surface API for Herdr and tmux.
 * Herdr handles are prefixed with `herdr:` so operations stay pinned to the
 * backend that created a pane, including when both multiplexers are present.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  isHerdrAvailable, isHerdrSurface, createHerdrSurface, sendHerdrCommand,
  readHerdrScreen, readHerdrScreenAsync, closeHerdrSurface, pickHerdrSplitTarget,
} from "./herdr.ts";

const execFileAsync = promisify(execFile);

// ── Availability ──

const commandAvailability = new Map<string, boolean>();

function hasCommand(command: string): boolean {
  if (commandAvailability.has(command)) {
    return commandAvailability.get(command)!;
  }

  let available = false;
  try {
    execFileSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" });
    available = true;
  } catch {
    available = false;
  }

  commandAvailability.set(command, available);
  return available;
}

/**
 * True when running inside tmux with the tmux binary on PATH.
 * `TMUX` is set by tmux in every process it spawns (shell or pane).
 */
export function isTmuxAvailable(): boolean {
  return !!process.env.TMUX && hasCommand("tmux");
}

export function getMuxBackend(): "herdr" | "tmux" | null {
  const requested = process.env.PI_SUBAGENT_MUX ?? "auto";
  if (!["auto", "herdr", "tmux"].includes(requested)) return null;
  if (requested === "herdr") return isHerdrAvailable() ? "herdr" : null;
  if (requested === "tmux") return isTmuxAvailable() ? "tmux" : null;
  // Do not silently fall back to an outer tmux session if Herdr is broken.
  if (process.env.HERDR_ENV === "1") return isHerdrAvailable() ? "herdr" : null;
  return isTmuxAvailable() ? "tmux" : null;
}

export function isMuxAvailable(): boolean {
  return getMuxBackend() !== null;
}

export function muxSetupHint(): string {
  return "Start pi inside Herdr (`herdr`, then `pi`) or tmux (`tmux new -A -s pi 'pi'`). PI_SUBAGENT_MUX accepts auto, herdr, or tmux.";
}

function requireTmux(): void {
  if (!isTmuxAvailable()) {
    throw new Error(`tmux is required for subagents. ${muxSetupHint()}`);
  }
}

// ── Shell helpers ──

export function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// ── Pane layout ──

/**
 * tmux layout applied to the subagent window to keep panes evenly sized.
 * Switchable: "even-horizontal" (equal columns, matches Ctrl+b Alt+1),
 * "main-vertical" (big main pane + tiled column), "tiled" (grid).
 */
const SUBAGENT_TMUX_LAYOUT = "even-horizontal";

let rebalanceTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Re-balance subagent panes so repeated splits don't leave them lopsided.
 * tmux halves the target pane on every split and dumps freed space onto a
 * neighbor on close, so without this panes drift to wildly uneven widths.
 * Applies SUBAGENT_TMUX_LAYOUT to the parent pi window. Debounced so a burst
 * of parallel spawns or staggered exits collapses into a single layout call,
 * and non-fatal: a cosmetic resize must never break spawning or watching.
 */
function rebalanceSurfaces(hintPane?: string): void {
  // Prefer the parent pi pane (stable; survives a closing subagent pane).
  const target = process.env.TMUX_PANE ?? hintPane;
  if (!target) return;
  if (rebalanceTimer) clearTimeout(rebalanceTimer);
  rebalanceTimer = setTimeout(() => {
    rebalanceTimer = null;
    try {
      // -t <pane> resolves to that pane's window; does not change focus.
      execFileSync("tmux", ["select-layout", "-t", target, SUBAGENT_TMUX_LAYOUT], {
        encoding: "utf8",
      });
    } catch {
      // Pane/window may be gone; balancing is best-effort.
    }
  }, 120);
}

// ── Surface primitives ──

/**
 * Create a new pane for a subagent, never stealing focus.
 * See https://github.com/HazAT/pi-interactive-subagents/issues/12
 *
 * tmux: a right split off the parent pi's pane, then a debounced
 * `even-horizontal` rebalance.
 * Herdr: the first subagent splits the parent pi's pane to the right; while
 * other subagents of this session are live (`siblings`), new ones split the
 * tallest of them downward, so subagents stack in one column instead of each
 * halving the parent's pane. See pickHerdrSplitTarget.
 *
 * Returns the new surface handle (e.g. `%12` or `herdr:w1:p3`).
 */
export function createSurface(name: string, siblings: readonly string[] = []): string {
  if (getMuxBackend() === "herdr") {
    const target = pickHerdrSplitTarget(siblings);
    return createHerdrSurface(name, target.direction, `herdr:${target.parent}`);
  }
  return createSurfaceSplit(name, "right");
}

/**
 * Create a new split in the given direction from an optional source pane.
 * Returns the new pane id (e.g. `%12`).
 */
export function createSurfaceSplit(
  name: string,
  direction: "left" | "right" | "up" | "down",
  fromSurface?: string,
): string {
  const backend = fromSurface ? (isHerdrSurface(fromSurface) ? "herdr" : "tmux") : getMuxBackend();
  if (backend === "herdr") return createHerdrSurface(name, direction, fromSurface);
  if (!backend) throw new Error(`No supported multiplexer available. ${muxSetupHint()}`);
  requireTmux();
  fromSurface ??= process.env.TMUX_PANE;

  const args = ["split-window", "-d"];
  if (direction === "left" || direction === "right") {
    args.push("-h");
  } else {
    args.push("-v");
  }
  if (direction === "left" || direction === "up") {
    args.push("-b");
  }
  if (fromSurface) {
    args.push("-t", fromSurface);
  }
  args.push("-P", "-F", "#{pane_id}");

  const pane = execFileSync("tmux", args, { encoding: "utf8" }).trim();
  if (!pane.startsWith("%")) {
    throw new Error(`Unexpected tmux split-window output: ${pane}`);
  }

  rebalanceSurfaces(pane);
  return pane;
}

/**
 * Send a command string to a pane and execute it.
 * Typed literally (`-l`) so special characters are not interpreted as keys,
 * then submitted with Enter.
 */
export function sendCommand(surface: string, command: string): void {
  if (isHerdrSurface(surface)) return sendHerdrCommand(surface, command);
  requireTmux();
  execFileSync("tmux", ["send-keys", "-t", surface, "-l", command], { encoding: "utf8" });
  execFileSync("tmux", ["send-keys", "-t", surface, "Enter"], { encoding: "utf8" });
}

/**
 * Send a long command to a pane by writing it to a script file first.
 * This avoids terminal line-wrapping issues that break commands exceeding the
 * pane's column width when sent character-by-character via sendCommand.
 *
 * By default the script is written to a temp directory, but callers can pass a
 * stable path (for example under session artifacts) so the exact invocation is
 * preserved for debugging.
 *
 * Returns the script path.
 */
export function sendLongCommand(
  surface: string,
  command: string,
  options?: { scriptPath?: string; scriptPreamble?: string },
): string {
  const scriptPath =
    options?.scriptPath ??
    join(
      tmpdir(),
      "pi-subagent-scripts",
      `cmd-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.sh`,
    );
  mkdirSync(dirname(scriptPath), { recursive: true });

  const scriptParts = ["#!/bin/bash"];
  if (options?.scriptPreamble) {
    scriptParts.push(options.scriptPreamble.trimEnd());
  }
  scriptParts.push(command);

  writeFileSync(scriptPath, scriptParts.join("\n") + "\n", {
    mode: 0o700,
  });
  sendCommand(surface, `bash ${shellEscape(scriptPath)}`);
  return scriptPath;
}

/**
 * Read the screen contents of a pane (sync).
 */
export function readScreen(surface: string, lines = 50): string {
  if (isHerdrSurface(surface)) return readHerdrScreen(surface, lines);
  requireTmux();
  return execFileSync(
    "tmux",
    ["capture-pane", "-p", "-t", surface, "-S", `-${Math.max(1, lines)}`],
    {
      encoding: "utf8",
    },
  );
}

/**
 * Read the screen contents of a pane (async).
 */
export async function readScreenAsync(surface: string, lines = 50): Promise<string> {
  if (isHerdrSurface(surface)) return readHerdrScreenAsync(surface, lines);
  requireTmux();
  const { stdout } = await execFileAsync(
    "tmux",
    ["capture-pane", "-p", "-t", surface, "-S", `-${Math.max(1, lines)}`],
    { encoding: "utf8" },
  );
  return stdout;
}

/**
 * Close a pane.
 */
export function closeSurface(surface: string): void {
  if (isHerdrSurface(surface)) return closeHerdrSurface(surface);
  requireTmux();
  execFileSync("tmux", ["kill-pane", "-t", surface], { encoding: "utf8" });
  rebalanceSurfaces();
}

// ── Exit polling ──

/**
 * Path of the file a launch script writes the child's exit code to, next to
 * `base` (the subagent session file, or the Claude sentinel file).
 */
export function exitCodeFileFor(base: string): string {
  return `${base}.exitcode`;
}

/**
 * Shell suffix appended to a subagent launch command. After the child exits it
 * records the exit code in `exitCodeFile` (written to a temp file, then renamed
 * so a poller never reads a partial write), then prints the terminal sentinel.
 *
 * The file is the primary completion signal. The on-screen sentinel is only a
 * fallback: detecting completion by reading the pane depends on the terminal
 * emulator keeping that exact line in the last few rows, which is not
 * guaranteed (a Herdr child whose pi had exited stayed "running" because the
 * sentinel line never showed up in the pane).
 *
 * The sentinel text is built from a variable at runtime, so neither this
 * script source nor a typed `bash <script>` line can match the sentinel regex.
 */
export function buildExitTrailer(exitCodeFile: string): string {
  const file = shellEscape(exitCodeFile);
  const tmp = shellEscape(`${exitCodeFile}.tmp`);
  return (
    `; __pi_subagent_code=$?; ` +
    `printf '%s\\n' "$__pi_subagent_code" > ${tmp} && mv -f ${tmp} ${file}; ` +
    `echo "__SUBAGENT_DONE_\${__pi_subagent_code}__"`
  );
}

/**
 * Read and consume an exit-code file. Returns null when it is absent or not
 * (yet) a valid integer; a valid file is deleted so it fires once.
 */
function consumeExitCodeFile(exitCodeFile: string): number | null {
  try {
    if (!existsSync(exitCodeFile)) return null;
    const raw = readFileSync(exitCodeFile, "utf-8").trim();
    if (!/^\d+$/.test(raw)) return null;
    rmSync(exitCodeFile, { force: true });
    return Number.parseInt(raw, 10);
  } catch {
    return null;
  }
}

/**
 * How often the pane is read as a completion fallback. The file signals
 * (`.exit`, exit-code file, Claude sentinel) are checked on every tick and
 * cost no process; a pane read spawns a `herdr`/`tmux` process, so with N
 * subagents a 1 s read rate meant N process spawns per second.
 */
export const DEFAULT_SCREEN_READ_INTERVAL_MS = 10_000;

/**
 * Consecutive failed pane reads before giving up. With reads
 * DEFAULT_SCREEN_READ_INTERVAL_MS apart, 3 failures ≈ 20–30 s.
 */
export const DEFAULT_MAX_CONSECUTIVE_READ_FAILURES = 3;

export interface PollResult {
  /** How the subagent exited */
  reason: "done" | "sentinel" | "exitcode" | "error";
  /** Shell exit code (from sentinel). 0 for file-based exits. */
  exitCode: number;
  /** Error message if reason is "error" (auto-retry exhausted, provider overload, etc.) */
  errorMessage?: string;
  /** True when the poll gave up because the pane could no longer be read. */
  paneLost?: boolean;
}

/**
 * Interpret an `.exit` sidecar payload (written by the error path in
 * subagent-done.ts). Centralized so both the fast and slow paths in
 * pollForExit decode the payload the same way. Clean completions write no
 * sidecar and are detected via the terminal sentinel instead.
 *
 * Note: ask_question does NOT write a `.exit` sidecar — it keeps the session
 * open and signals the parent via a separate `.ask` file (see deliverPendingQuestion).
 */
export function interpretExitSidecar(data: any): PollResult {
  if (data?.type === "error") {
    const errorMessage =
      typeof data.errorMessage === "string" && data.errorMessage.trim() !== ""
        ? data.errorMessage
        : "Subagent exited with stopReason=error (no errorMessage in sidecar).";
    return { reason: "error", exitCode: 1, errorMessage };
  }
  return { reason: "done", exitCode: 0 };
}

export const __pollForExitTest__ = { interpretExitSidecar, consumeExitCodeFile };

/**
 * Poll until the subagent exits. Signals, in order:
 *   1. `.exit` sidecar (written by the child's error path, carries the error);
 *   2. exit-code file (written by the launch script once the child exits);
 *   3. Claude sentinel file (written by the plugin Stop hook);
 *   4. terminal sentinel read from the pane (fallback).
 *
 * The file signals are checked every `interval`. The pane is read on the
 * first tick, then at most every `screenReadIntervalMs` (default 10 s).
 *
 * If the pane cannot be read `maxConsecutiveReadFailures` times in a row (it
 * was closed by hand, or the multiplexer lost it) and no file signal has
 * appeared, the poll ends with an error instead of waiting forever.
 */
export async function pollForExit(
  surface: string,
  signal: AbortSignal,
  options: {
    interval: number;
    sessionFile?: string;
    sentinelFile?: string;
    exitCodeFile?: string;
    screenReadIntervalMs?: number;
    maxConsecutiveReadFailures?: number;
    onTick?: (elapsed: number) => void;
  },
): Promise<PollResult> {
  const start = Date.now();
  const maxReadFailures = options.maxConsecutiveReadFailures ?? DEFAULT_MAX_CONSECUTIVE_READ_FAILURES;
  const hasFileSignal = Boolean(options.sessionFile || options.exitCodeFile || options.sentinelFile);
  const screenReadIntervalMs = options.screenReadIntervalMs ?? (hasFileSignal ? DEFAULT_SCREEN_READ_INTERVAL_MS : options.interval);
  let lastScreenReadAt = Number.NEGATIVE_INFINITY;
  let consecutiveReadFailures = 0;
  let lastReadError = "";

  for (;;) {
    if (signal.aborted) {
      throw new Error("Aborted while waiting for subagent to finish");
    }

    // Fast path: check for .exit sidecar file (written by the error path)
    if (options.sessionFile) {
      try {
        const exitFile = `${options.sessionFile}.exit`;
        if (existsSync(exitFile)) {
          const data = JSON.parse(readFileSync(exitFile, "utf-8"));
          rmSync(exitFile, { force: true });
          return interpretExitSidecar(data);
        }
      } catch {}
    }

    // Exit-code file written by the launch script after the child exits.
    if (options.exitCodeFile) {
      const code = consumeExitCodeFile(options.exitCodeFile);
      if (code !== null) return { reason: "exitcode", exitCode: code };
    }

    // Check Claude sentinel file (written by plugin Stop hook)
    if (options.sentinelFile) {
      try {
        if (existsSync(options.sentinelFile)) {
          return { reason: "sentinel", exitCode: 0 };
        }
      } catch {}
    }

    // Fallback: read the terminal for the sentinel, at most every
    // screenReadIntervalMs. Also how a vanished pane is noticed.
    const dueForScreenRead = Date.now() - lastScreenReadAt >= screenReadIntervalMs;
    if (dueForScreenRead) {
      try {
        lastScreenReadAt = Date.now();
        const screen = await readScreenAsync(surface, 5);
        consecutiveReadFailures = 0;
        const match = screen.match(/__SUBAGENT_DONE_(\d+)__/);
        if (match) {
          return { reason: "sentinel", exitCode: parseInt(match[1], 10) };
        }
      } catch (err: any) {
        consecutiveReadFailures++;
        lastReadError = String(err?.stderr || err?.message || err).trim();
        // Surface may have been destroyed — check if a file signal appeared in the meantime
        if (options.sessionFile) {
          try {
            const exitFile = `${options.sessionFile}.exit`;
            if (existsSync(exitFile)) {
              const data = JSON.parse(readFileSync(exitFile, "utf-8"));
              rmSync(exitFile, { force: true });
              return interpretExitSidecar(data);
            }
          } catch {}
        }
        if (options.exitCodeFile) {
          const code = consumeExitCodeFile(options.exitCodeFile);
          if (code !== null) return { reason: "exitcode", exitCode: code };
        }
        if (consecutiveReadFailures >= maxReadFailures) {
          return {
            reason: "error",
            exitCode: 1,
            paneLost: true,
            errorMessage:
              `Lost the subagent pane ${surface}: ${consecutiveReadFailures} consecutive reads failed ` +
              `and no exit signal was written. The pane was probably closed or the multiplexer ` +
              `lost it.${lastReadError ? ` Last error: ${lastReadError.slice(0, 300)}` : ""}`,
          };
        }
      }
    }

    const elapsed = Math.floor((Date.now() - start) / 1000);
    options.onTick?.(elapsed);

    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(new Error("Aborted"));
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, options.interval);
      function onAbort() {
        clearTimeout(timer);
        reject(new Error("Aborted"));
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
