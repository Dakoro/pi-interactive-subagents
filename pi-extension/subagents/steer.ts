/**
 * File-based steering channel between a parent session and a pi subagent.
 *
 * The parent used to steer a running subagent by typing the message into its
 * pane. If the child's pi had just exited, the pane showed a shell prompt and
 * the message ran as a shell command. Now the parent writes each message as a
 * file in `<session>.steer.d/`, and the child (subagent-done.ts) reads and
 * injects it with `pi.sendUserMessage`. Nothing is typed into the terminal.
 *
 * Each message is one JSON file, written to a dot-prefixed temp name and
 * renamed, so a reader never sees a partial write. File names sort in send
 * order. A reader claims a message by deleting its file before delivering it.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SteerMessage {
  message: string;
  sentAt: number;
}

export function steerDirFor(sessionFile: string): string {
  return `${sessionFile}.steer.d`;
}

let sequence = 0;

/** Queue one message for the subagent that owns `sessionFile`. Returns the file path. */
export function writeSteerMessage(sessionFile: string, message: string): string {
  const dir = steerDirFor(sessionFile);
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const name =
    `${String(now).padStart(15, "0")}-${String(process.pid).padStart(8, "0")}-` +
    `${String(sequence++).padStart(6, "0")}-${Math.random().toString(16).slice(2, 8)}.json`;
  const payload: SteerMessage = { message, sentAt: now };
  const tmp = join(dir, `.${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(payload), "utf8");
  const target = join(dir, name);
  renameSync(tmp, target);
  return target;
}

/**
 * Claim every complete pending message, oldest first. Each claimed file is
 * deleted before it is returned, so a message is delivered at most once even
 * if two readers race. Unreadable files are dropped.
 */
export function takeSteerMessages(sessionFile: string): SteerMessage[] {
  const dir = steerDirFor(sessionFile);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort();
  } catch {
    return [];
  }
  const taken: SteerMessage[] = [];
  for (const name of names) {
    const path = join(dir, name);
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
      unlinkSync(path); // claim
    } catch {
      continue; // already claimed by another reader, or gone
    }
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.message === "string" && parsed.message.trim()) {
        taken.push({ message: parsed.message, sentAt: Number(parsed.sentAt) || 0 });
      }
    } catch {}
  }
  return taken;
}

/** True when at least one complete message is waiting (does not claim it). */
export function hasPendingSteers(sessionFile: string): boolean {
  try {
    return readdirSync(steerDirFor(sessionFile)).some((n) => n.endsWith(".json") && !n.startsWith("."));
  } catch {
    return false;
  }
}

/** Join claimed messages into one user turn (one prompt per pump tick). */
export function joinSteerMessages(messages: SteerMessage[]): string {
  return messages.map((m) => m.message.trim()).join("\n\n");
}

/** Remove the channel, including messages nobody claimed. */
export function clearSteerDir(sessionFile: string): void {
  rmSync(steerDirFor(sessionFile), { recursive: true, force: true });
}
