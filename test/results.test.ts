import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RESULT_INLINE_CHARS,
  clipResult,
  presentSummary,
  resolveResultInlineChars,
  resultFilePath,
  writeResultFile,
} from "../pi-extension/subagents/results.ts";

describe("subagent result files", () => {
  it("inlines up to 2000 characters by default; accepts only non-negative safe integers", () => {
    assert.equal(DEFAULT_RESULT_INLINE_CHARS, 2000);
    assert.equal(resolveResultInlineChars(undefined), 2000);
    assert.equal(resolveResultInlineChars(" 500 "), 500);
    assert.equal(resolveResultInlineChars("0"), 0);
    for (const bad of ["", "-1", "1.5", "lots", "99999999999999999999"]) {
      assert.equal(resolveResultInlineChars(bad), 2000, bad);
    }
  });

  it("names result files by subagent, run id and time under subagent-results/", () => {
    const path = resultFilePath("/art", "Dark Mode!", "ab12cd34", new Date("2026-11-25T09:30:15.123Z"));
    assert.equal(path, "/art/subagent-results/dark-mode-ab12cd34-2026-11-25T09-30-15.md");
  });

  it("writes the full text, creating the directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-results-"));
    try {
      const path = join(dir, "subagent-results", "x.md");
      assert.equal(writeResultFile(path, "full result"), path);
      assert.equal(readFileSync(path, "utf8"), "full result\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clips at a paragraph break when one is close to the limit", () => {
    const text = `${"a".repeat(80)}\n\n${"b".repeat(80)}`;
    assert.deepEqual(clipResult(text, 100), { text: "a".repeat(80), clipped: true });
    assert.deepEqual(clipResult("short", 100), { text: "short", clipped: false });
    // No break in the last 40%: hard cut.
    assert.deepEqual(clipResult("x".repeat(150), 100), { text: "x".repeat(100), clipped: true });
  });

  it("keeps short results whole and points long ones to their file", () => {
    assert.equal(presentSummary("short", "/r.md", 100), "short");
    assert.equal(presentSummary("y".repeat(500), undefined, 100), "y".repeat(500), "no file: never clipped");
    const long = presentSummary(`${"line\n".repeat(100)}`, "/art/subagent-results/r.md", 100);
    assert.ok(long.length < 260);
    assert.match(long, /\[Result truncated: showing \d+ of 500 characters\. Full result: \/art\/subagent-results\/r\.md/);
  });
});
