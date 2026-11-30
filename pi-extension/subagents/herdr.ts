/** Herdr 0.9.5 CLI adapter. Only explicit pane targets are used. */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(execFile);
const PREFIX = "herdr:";
const CLI_OPTIONS = { encoding: "utf8" as const, timeout: 5000, maxBuffer: 4 * 1024 * 1024 };

function binary(): string {
  return process.env.HERDR_BIN_PATH || "herdr";
}

/**
 * Result of the `herdr --version` probe, per CLI binary. The probe is a
 * blocking process spawn and availability is checked several times per
 * spawn/message, so it runs once per binary path. The cheap environment
 * checks are not cached.
 */
const binaryAvailability = new Map<string, boolean>();

export function isHerdrAvailable(): boolean {
  if (process.env.HERDR_ENV !== "1" || !process.env.HERDR_PANE_ID || !process.env.HERDR_SOCKET_PATH) return false;
  const bin = binary();
  const cached = binaryAvailability.get(bin);
  if (cached !== undefined) return cached;
  let available: boolean;
  try {
    execFileSync(bin, ["--version"], { ...CLI_OPTIONS, stdio: "ignore" });
    available = true;
  } catch {
    available = false;
  }
  // Cache only positive probes so a transient CLI timeout does not disable Herdr permanently.
  if (available) {
    binaryAvailability.set(bin, true);
  }
  return available;
}

/** Test hook: forget cached `--version` probes. */
export function resetHerdrAvailabilityCache(): void {
  binaryAvailability.clear();
}

export function isHerdrSurface(surface: string): boolean {
  return surface.startsWith(PREFIX);
}

function paneId(surface: string): string {
  if (!isHerdrSurface(surface) || !surface.slice(PREFIX.length).trim()) {
    throw new Error(`Invalid Herdr surface: ${surface}`);
  }
  return surface.slice(PREFIX.length);
}

function run(args: string[]): string {
  return execFileSync(binary(), args, CLI_OPTIONS);
}

/**
 * Choose where a new subagent pane goes so parallel subagents share space
 * instead of each halving the caller's pane:
 *   - no live sibling: split the caller's pane to the right (one column);
 *   - otherwise: split the tallest live sibling downward, so the siblings
 *     stack in that column and stay roughly the same height.
 * Heights come from `herdr pane list` (`scroll.viewport_rows`). If the list
 * cannot be read, or none of the siblings is in it any more, fall back to a
 * right split of the caller (the previous behavior).
 */
export function pickHerdrSplitTarget(
  siblings: readonly string[],
): { parent: string; direction: "right" | "down" } {
  const caller = { parent: process.env.HERDR_PANE_ID!, direction: "right" as const };
  const siblingIds = siblings.filter(isHerdrSurface).map(paneId);
  if (siblingIds.length === 0) return caller;

  let panes: any[];
  try {
    panes = JSON.parse(run(["pane", "list"]))?.result?.panes;
  } catch {
    return caller;
  }
  if (!Array.isArray(panes)) return caller;

  const rows = new Map<string, number>();
  for (const pane of panes) {
    const id = pane?.pane_id;
    const viewportRows = pane?.scroll?.viewport_rows;
    if (typeof id === "string") rows.set(id, typeof viewportRows === "number" ? viewportRows : 0);
  }

  let best: { id: string; rows: number } | null = null;
  for (const id of siblingIds) {
    const r = rows.get(id);
    if (r === undefined) continue; // closed since
    if (!best || r > best.rows) best = { id, rows: r };
  }
  return best ? { parent: best.id, direction: "down" } : caller;
}

export function createHerdrSurface(
  name: string,
  direction: "left" | "right" | "up" | "down" = "right",
  fromSurface?: string,
): string {
  if (!isHerdrAvailable()) throw new Error("Start pi inside a Herdr pane with the herdr CLI available.");
  if (direction !== "right" && direction !== "down") {
    throw new Error(`Herdr supports right/down splits, not ${direction}.`);
  }
  const parent = fromSurface ? paneId(fromSurface) : process.env.HERDR_PANE_ID!;
  const output = run(["pane", "split", parent, "--direction", direction, "--no-focus"]);
  let response: any;
  try { response = JSON.parse(output); } catch {
    throw new Error(`Invalid JSON from herdr pane split: ${output}`);
  }
  const id = response?.result?.pane?.pane_id;
  if (response?.error || typeof id !== "string" || !id.trim()) {
    throw new Error(`Unexpected herdr pane split response: ${output}`);
  }
  const surface = PREFIX + id;
  try {
    run(["pane", "rename", id, name]);
  } catch {
    // A cosmetic label must not strand a successfully created pane.
  }
  return surface;
}

export function sendHerdrCommand(surface: string, command: string): void {
  // One ordered paste + Enter; no interpolation into a local shell.
  run(["pane", "run", paneId(surface), command]);
}

export function readHerdrScreen(surface: string, lines: number): string {
  return run(["pane", "read", paneId(surface), "--source", "recent-unwrapped", "--lines", String(Math.max(1, lines))]);
}

export async function readHerdrScreenAsync(surface: string, lines: number): Promise<string> {
  const { stdout } = await execAsync(binary(), ["pane", "read", paneId(surface), "--source", "recent-unwrapped", "--lines", String(Math.max(1, lines))], CLI_OPTIONS);
  return stdout;
}

export function closeHerdrSurface(surface: string): void {
  run(["pane", "close", paneId(surface)]);
}
