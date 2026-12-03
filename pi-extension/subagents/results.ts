/**
 * Subagent results on disk, with a short excerpt in the parent's context.
 *
 * A subagent's final message used to be injected whole into the parent's
 * conversation. With many subagents, those messages fill the orchestrator's
 * context. Now the full message is written to a file under the parent
 * session's artifact dir, and only an excerpt up to
 * PI_SUBAGENT_RESULT_INLINE_CHARS (default 2000) is injected, followed by the
 * file path. The parent reads the file when it needs the details.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DEFAULT_RESULT_INLINE_CHARS = 2000;

/** Parse PI_SUBAGENT_RESULT_INLINE_CHARS. Anything but a non-negative integer means the default. */
export function resolveResultInlineChars(
  raw: string | undefined = process.env.PI_SUBAGENT_RESULT_INLINE_CHARS,
): number {
  if (raw === undefined) return DEFAULT_RESULT_INLINE_CHARS;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return DEFAULT_RESULT_INLINE_CHARS;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 0 ? n : DEFAULT_RESULT_INLINE_CHARS;
}

function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "subagent"
  );
}

/** Where a run's full result goes: `<artifactDir>/subagent-results/<name>-<id>-<time>.md`. */
export function resultFilePath(artifactDir: string, name: string, runId: string, now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return join(artifactDir, "subagent-results", `${slug(name)}-${runId}-${stamp}.md`);
}

/** Write the full result. Returns the path, or null if it could not be written. */
export function writeResultFile(path: string, summary: string): string | null {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, summary.endsWith("\n") ? summary : `${summary}\n`, "utf8");
    return path;
  } catch {
    return null;
  }
}

/**
 * Cut `text` to at most `limit` characters, preferring a paragraph break, then
 * a line break, in the last 40% of the excerpt.
 */
export function clipResult(text: string, limit: number): { text: string; clipped: boolean } {
  if (text.length <= limit) return { text, clipped: false };
  const head = text.slice(0, limit);
  const floor = Math.floor(limit * 0.6);
  for (const sep of ["\n\n", "\n"]) {
    const at = head.lastIndexOf(sep);
    if (at >= floor) return { text: head.slice(0, at).trimEnd(), clipped: true };
  }
  return { text: head.trimEnd(), clipped: true };
}

/**
 * The summary as the parent sees it: unchanged when short (or when there is
 * no result file to point to), else an excerpt plus where the rest is.
 */
export function presentSummary(summary: string, resultFile: string | undefined, limit = resolveResultInlineChars()): string {
  if (!resultFile) return summary;
  const { text, clipped } = clipResult(summary, limit);
  if (!clipped) return summary;
  return (
    `${text}\n\n[Result truncated: showing ${text.length} of ${summary.length} characters. ` +
    `Full result: ${resultFile} — read that file if you need the details.]`
  );
}
