import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSubagentWorktree,
  ensureSubagentWorktree,
  findRepo,
  formatWorktreeReport,
  resolveWorktreeSetupScript,
  safeWorktreeName,
  summarizeSubagentWorktree,
  worktreeBranchName,
  worktreeCwd,
  worktreesRootFor,
  worktreeTaskNote,
} from "../pi-extension/subagents/worktree.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  }).trim();
}

/** A repo with one commit and a src/ subdirectory, inside its own temp dir. */
function makeRepo(): { dir: string; repo: string; cleanup: () => void } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-wt-")));
  const repo = join(dir, "proj");
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "hello\n");
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return { dir, repo, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function commitIn(path: string, file: string, content: string): void {
  writeFileSync(join(path, file), content);
  git(path, "add", "-A");
  git(path, "commit", "-q", "-m", `edit ${file}`);
}

describe("worktree naming", () => {
  it("makes branch and directory names safe", () => {
    assert.equal(safeWorktreeName("Dark Mode!"), "dark-mode");
    assert.equal(safeWorktreeName("***"), "subagent");
    assert.equal(worktreeBranchName("Fix bug #12", "ab12cd34"), "subagent/fix-bug-12-ab12cd34");
  });

  it("puts worktrees next to the main checkout unless PI_SUBAGENT_WORKTREE_ROOT is set", () => {
    assert.equal(worktreesRootFor("/home/d/proj", {}), "/home/d/proj.worktrees");
    assert.equal(worktreesRootFor("/home/d/proj", { PI_SUBAGENT_WORKTREE_ROOT: "/srv/wt" }), "/srv/wt");
  });
});

describe("subagent worktrees", () => {
  it("refuses a directory outside any git checkout", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-nogit-"));
    try {
      assert.equal(findRepo(dir), null);
      assert.throws(() => createSubagentWorktree({ cwd: dir, name: "w", id: "1" }), /not inside a git checkout/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a checkout with no commit", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-empty-")));
    try {
      git(dir, "init", "-q");
      assert.throws(() => createSubagentWorktree({ cwd: dir, name: "w", id: "1" }), /no commit yet/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates a worktree on a new branch from HEAD and keeps the targeted subdirectory", () => {
    const { repo, cleanup } = makeRepo();
    try {
      const head = git(repo, "rev-parse", "HEAD");
      writeFileSync(join(repo, "dirty.txt"), "not committed\n");
      const wt = createSubagentWorktree({ cwd: join(repo, "src"), name: "Dark Mode", id: "ab12cd34", env: {} });
      assert.equal(wt.path, `${repo}.worktrees/dark-mode-ab12cd34`);
      assert.equal(wt.branch, "subagent/dark-mode-ab12cd34");
      assert.equal(wt.baseRef, head);
      assert.equal(wt.repoRoot, repo);
      assert.equal(wt.relCwd, "src");
      assert.equal(worktreeCwd(wt), join(wt.path, "src"));
      assert.equal(wt.callerUncommitted, 1);
      assert.equal(git(wt.path, "rev-parse", "--abbrev-ref", "HEAD"), wt.branch);
      assert.ok(!existsSync(join(wt.path, "dirty.txt")), "uncommitted caller files are not in the worktree");
      // The caller's checkout is untouched.
      assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    } finally {
      cleanup();
    }
  });

  it("places nested worktrees next to the main checkout, not next to the parent worktree", () => {
    const { repo, cleanup } = makeRepo();
    try {
      const outer = createSubagentWorktree({ cwd: repo, name: "worker", id: "1", env: {} });
      const inner = createSubagentWorktree({ cwd: outer.path, name: "helper", id: "2", env: {} });
      assert.equal(inner.path, `${repo}.worktrees/helper-2`);
      assert.equal(inner.repoRoot, outer.path);
    } finally {
      cleanup();
    }
  });

  it("reports commits, uncommitted changes and the diff stat", () => {
    const { repo, cleanup } = makeRepo();
    try {
      const { callerUncommitted: _, ...wt } = createSubagentWorktree({ cwd: repo, name: "w", id: "1", env: {} });
      commitIn(wt.path, "README.md", "hello\nworld\n");
      writeFileSync(join(wt.path, "notes.txt"), "draft\n");
      const summary = summarizeSubagentWorktree(wt, { removeIfClean: true });
      assert.equal(summary.commits, 1);
      assert.equal(summary.uncommitted, 1);
      assert.equal(summary.removed, false);
      assert.match(summary.diffStat, /README\.md \| 1 \+/);
      const report = formatWorktreeReport(wt, summary);
      assert.match(report, /Branch: subagent\/w-1 — 1 commit\(s\) since [0-9a-f]{12}, 1 uncommitted change\(s\)/);
      assert.match(report, /uncommitted changes are not on the branch/);
      assert.match(report, new RegExp(`merge subagent/w-1`));
      assert.ok(existsSync(wt.path));
    } finally {
      cleanup();
    }
  });

  it("removes a worktree and its branch when the subagent changed nothing", () => {
    const { repo, cleanup } = makeRepo();
    try {
      const { callerUncommitted: _, ...wt } = createSubagentWorktree({ cwd: repo, name: "scout", id: "9", env: {} });
      const summary = summarizeSubagentWorktree(wt, { removeIfClean: true });
      assert.deepEqual(
        { commits: summary.commits, uncommitted: summary.uncommitted, removed: summary.removed },
        { commits: 0, uncommitted: 0, removed: true },
      );
      assert.ok(!existsSync(wt.path));
      assert.equal(git(repo, "branch", "--list", wt.branch), "");
      assert.match(formatWorktreeReport(wt, summary), /no change; .* were removed/);
    } finally {
      cleanup();
    }
  });

  it("flags a worktree that the subagent moved to another branch, and keeps it", () => {
    const { repo, cleanup } = makeRepo();
    try {
      const { callerUncommitted: _, ...wt } = createSubagentWorktree({ cwd: repo, name: "w", id: "3", env: {} });
      git(wt.path, "switch", "-q", "-c", "elsewhere");
      const summary = summarizeSubagentWorktree(wt, { removeIfClean: true });
      assert.equal(summary.otherBranch, "elsewhere");
      assert.equal(summary.removed, false);
      assert.match(formatWorktreeReport(wt, summary), /now on "elsewhere"/);
    } finally {
      cleanup();
    }
  });

  it("reports a worktree deleted under its feet instead of throwing", () => {
    const { repo, cleanup } = makeRepo();
    try {
      const { callerUncommitted: _, ...wt } = createSubagentWorktree({ cwd: repo, name: "w", id: "4", env: {} });
      rmSync(wt.path, { recursive: true, force: true });
      const summary = summarizeSubagentWorktree(wt, { removeIfClean: true });
      assert.match(summary.error ?? "", /no longer a git worktree/);
      assert.match(formatWorktreeReport(wt, summary), /could not be inspected/);
    } finally {
      cleanup();
    }
  });

  it("restores a removed worktree on its branch, or recreates it from HEAD when the branch is gone", () => {
    const { repo, cleanup } = makeRepo();
    try {
      const { callerUncommitted: _, ...wt } = createSubagentWorktree({ cwd: repo, name: "w", id: "5", env: {} });
      assert.equal(ensureSubagentWorktree(wt).status, "present");

      commitIn(wt.path, "README.md", "changed\n");
      git(repo, "worktree", "remove", wt.path);
      const restored = ensureSubagentWorktree(wt);
      assert.equal(restored.status, "restored");
      assert.equal(git(wt.path, "log", "-1", "--format=%s"), "edit README.md");

      git(repo, "worktree", "remove", wt.path);
      git(repo, "branch", "-D", wt.branch);
      commitIn(repo, "src/a.ts", "export const a = 2;\n");
      const recreated = ensureSubagentWorktree(wt);
      assert.equal(recreated.status, "recreated");
      assert.equal(recreated.info.baseRef, git(repo, "rev-parse", "HEAD"));
      assert.equal(git(wt.path, "rev-parse", "--abbrev-ref", "HEAD"), wt.branch);
    } finally {
      cleanup();
    }
  });

  it("refuses to resume over a directory that is not a worktree", () => {
    const { repo, cleanup } = makeRepo();
    try {
      const { callerUncommitted: _, ...wt } = createSubagentWorktree({ cwd: repo, name: "w", id: "6", env: {} });
      git(repo, "worktree", "remove", wt.path);
      mkdirSync(wt.path, { recursive: true });
      assert.throws(() => ensureSubagentWorktree(wt), /not a git worktree/);
    } finally {
      cleanup();
    }
  });

  it("tells the subagent where it works and what not to do", () => {
    const note = worktreeTaskNote({
      path: "/p.worktrees/w-1", branch: "subagent/w-1", baseRef: "0123456789abcdef0123", repoRoot: "/p", relCwd: "",
    });
    assert.match(note, /\/p\.worktrees\/w-1, on branch subagent\/w-1, created from commit 0123456789ab\./);
    assert.match(note, /If you have a shell tool, commit your changes on this branch before you finish/);
    assert.match(note, /Do not switch branches, merge, rebase or push/);
  });

  it("resolves the setup script relative to the caller's directory and refuses a missing one", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-setup-")));
    try {
      writeFileSync(join(dir, "setup.sh"), "#!/bin/sh\n");
      assert.equal(resolveWorktreeSetupScript({}, dir), null);
      assert.equal(resolveWorktreeSetupScript({ PI_SUBAGENT_WORKTREE_SETUP: "setup.sh" }, dir), join(dir, "setup.sh"));
      assert.throws(
        () => resolveWorktreeSetupScript({ PI_SUBAGENT_WORKTREE_SETUP: "missing.sh" }, dir),
        /missing file/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("worktree option in the extension", () => {
  const testApi = (subagentsModule as any).__test__;

  it("reads `worktree:` from frontmatter; the spawn parameter wins", () => {
    const def = testApi.parseAgentDefinition("---\nname: w\ntools: read\nworktree: true\n---\nBody", "w");
    assert.equal(def.worktree, true);
    assert.equal(testApi.resolveWorktreeSetting({ agent: "w", task: "t" }, def), true);
    assert.equal(testApi.resolveWorktreeSetting({ agent: "w", task: "t", worktree: false }, def), false);
    assert.equal(testApi.resolveWorktreeSetting({ agent: "w", task: "t", worktree: true }, null), true);
    assert.equal(testApi.resolveWorktreeSetting({ agent: "w", task: "t" }, null), false);
  });

  it("runs the setup script in the worktree root with the caller's checkout as $1", () => {
    const prefix = testApi.worktreeSetupPrefix(
      { path: "/p.worktrees/w-1", branch: "b", baseRef: "x", repoRoot: "/p", relCwd: "" },
      "/home/d/setup.sh",
    );
    assert.equal(prefix, "(cd '/p.worktrees/w-1' && '/home/d/setup.sh' '/p') && ");
    assert.equal(
      testApi.worktreeSetupPrefix({ path: "/x", branch: "b", baseRef: "x", repoRoot: "/p", relCwd: "" }, null),
      "",
    );
  });

  it("refuses a worktree spawn outside a git checkout before creating any pane", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-nogit-"));
    try {
      const registeredTools: any[] = [];
      const api: any = new Proxy({}, {
        get: (_t, prop) => prop === "registerTool" ? (tool: any) => registeredTools.push(tool) : () => {},
      });
      (subagentsModule as any).default(api);
      const tool = registeredTools.find((t) => t.name === "subagent");
      const result = await tool.execute(
        "call-1",
        { agent: "scout", task: "look", cwd: dir, worktree: true },
        undefined,
        undefined,
        { cwd: dir, sessionManager: { getSessionFile: () => null, getSessionId: () => "s", getSessionDir: () => dir } },
      );
      assert.equal(result.details?.error, "worktree unavailable");
      assert.match(result.content[0].text, /not inside a git checkout/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("puts the worktree report in the result the parent receives", () => {
    const text = testApi.resolveResultPresentation(
      { exitCode: 0, elapsed: 5, summary: "Done.", worktreeReport: "Worktree: /p.worktrees/w-1\nBranch: subagent/w-1" },
      "w",
    );
    assert.match(text, /Done\.\n\nWorktree: \/p\.worktrees\/w-1\nBranch: subagent\/w-1\n\nFollow up with subagent_message/);
  });
});

describe("worktree spawn end to end (simulated Herdr, simulated child)", () => {
  const ENV_KEYS = [
    "HERDR_ENV", "HERDR_PANE_ID", "HERDR_SOCKET_PATH", "HERDR_BIN_PATH", "PI_SUBAGENT_MUX",
    "PI_SUBAGENT_SURFACE", "PI_CODING_AGENT_DIR", "PI_SUBAGENT_SHELL_READY_DELAY_MS",
    "PI_SUBAGENT_WORKTREE_ROOT", "PI_SUBAGENT_WORKTREE_SETUP",
  ];

  it("spawns in a worktree, reports the branch to the parent, and resumes in a restored worktree", async () => {
    const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    const previousCwd = process.cwd();
    const { dir, repo, cleanup } = makeRepo();
    const handlers = new Map<string, (...args: any[]) => void>();
    const registeredTools: any[] = [];
    const sent: any[] = [];
    const api: any = {
      on: (event: string, handler: any) => handlers.set(event, handler),
      registerTool: (tool: any) => registeredTools.push(tool),
      registerCommand() {}, registerMessageRenderer() {}, registerShortcut() {},
      sendUserMessage() {}, getAllTools: () => [],
      sendMessage: (message: any) => sent.push(message),
    };
    const waitForResult = async (count: number) => {
      for (let i = 0; i < 100 && sent.filter((m) => m.customType === "subagent_result").length < count; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      return sent.filter((m) => m.customType === "subagent_result")[count - 1];
    };
    const writeChildSession = (sessionFile: string, text: string) => {
      writeFileSync(sessionFile, [
        { type: "session", id: "child-1", version: 3 },
        { type: "message", id: "u1", parentId: null, message: { role: "user", content: [{ type: "text", text: "go" }] } },
        { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text }] } },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    };

    try {
      const herdr = join(dir, "herdr");
      writeFileSync(herdr, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('herdr 0.9.5');
else if (args[1] === 'split') console.log(JSON.stringify({result:{pane:{pane_id:'w1:p2'}}}));
else if (args[1] === 'list') console.log('{"result":{"panes":[]}}');
else if (args[1] === 'read') console.log('ready');
else console.log('{}');
`, { mode: 0o755 });
      const globalDir = join(dir, "global");
      mkdirSync(join(globalDir, "agents"), { recursive: true });
      Object.assign(process.env, {
        HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: join(dir, "herdr.sock"),
        HERDR_BIN_PATH: herdr, PI_SUBAGENT_MUX: "herdr", PI_SUBAGENT_SURFACE: "herdr:w1:p1",
        PI_CODING_AGENT_DIR: globalDir, PI_SUBAGENT_SHELL_READY_DELAY_MS: "0",
      });
      delete process.env.PI_SUBAGENT_WORKTREE_ROOT;
      delete process.env.PI_SUBAGENT_WORKTREE_SETUP;

      mkdirSync(join(repo, ".pi", "agents"), { recursive: true });
      writeFileSync(
        join(repo, ".pi", "agents", "editor.md"),
        "---\nname: editor\ntools: read, edit, write, bash\nauto-exit: true\nworktree: true\n---\nYou edit code.\n",
      );
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "agent");
      process.chdir(repo);

      (subagentsModule as any).default(api);
      handlers.get("session_start")?.({}, { ui: undefined });
      const spawn = registeredTools.find((t) => t.name === "subagent");
      const message = registeredTools.find((t) => t.name === "subagent_message");
      const sessionsDir = join(dir, "parent-sessions");
      mkdirSync(sessionsDir, { recursive: true });
      const ctx = {
        cwd: repo,
        sessionManager: {
          getSessionFile: () => join(sessionsDir, "parent.jsonl"),
          getSessionDir: () => sessionsDir,
          getSessionId: () => "parent",
        },
      };

      // 1. Spawn: the agent's `worktree: true` default applies.
      const launched = await spawn.execute("c1", { agent: "editor", task: "Edit README", name: "edit", cwd: "src" }, undefined, undefined, ctx);
      assert.equal(launched.details.status, "started", launched.content[0].text);
      const wt = launched.details.worktree;
      assert.equal(wt.path, `${repo}.worktrees/edit-${launched.details.id}`);
      assert.equal(wt.relCwd, "src");
      assert.match(launched.content[0].text, /works in the git worktree .*on branch subagent\/edit-/);

      const script = readFileSync(launched.details.launchScriptFile, "utf8");
      assert.ok(script.includes(`cd '${wt.path}/src' && `), script);
      const loadout = JSON.parse(readFileSync(`${launched.details.sessionFile}.loadout.json`, "utf8"));
      assert.equal(loadout.worktree.branch, wt.branch);
      assert.equal(loadout.cwd, `${wt.path}/src`);

      // 2. The child commits in its worktree and exits.
      commitIn(wt.path, "README.md", "hello\nfrom the subagent\n");
      writeChildSession(launched.details.sessionFile, "Edited README.");
      writeFileSync(`${launched.details.sessionFile}.exitcode`, "0\n");
      const first = await waitForResult(1);
      assert.ok(first, "expected a subagent_result");
      assert.match(first.content, /Edited README\./);
      assert.match(first.content, /Branch: subagent\/edit-\w+ — 1 commit\(s\) since [0-9a-f]{12}, 0 uncommitted change\(s\)/);
      assert.match(first.content, /README\.md \| 1 \+/);
      assert.equal(first.details.worktree.commits, 1);
      assert.equal(git(repo, "log", "-1", "--format=%s"), "agent", "the caller's checkout is untouched");

      // 3. The worktree is removed (e.g. after review), then the subagent is resumed.
      git(repo, "worktree", "remove", wt.path);
      const resumed = await message.execute("c2", { name: "edit", message: "Also fix the typo." }, undefined, undefined, ctx);
      assert.doesNotMatch(resumed.content[0].text, /error|cannot/i, resumed.content[0].text);
      assert.equal(git(wt.path, "log", "-1", "--format=%s"), "edit README.md", "restored on its branch");
      const resumeDir = join(sessionsDir, "artifacts", "parent", "subagent-resume");
      const resumeMsg = readFileSync(join(resumeDir, readdirSync(resumeDir)[0]), "utf8");
      assert.match(resumeMsg, /had been removed; it was recreated on your branch subagent\/edit-/);
      assert.match(resumeMsg, /Also fix the typo\./);

      writeFileSync(`${launched.details.sessionFile}.exitcode`, "0\n");
      const second = await waitForResult(2);
      assert.match(second.content, /Worktree: /);
      assert.equal(second.details.worktree.commits, 1);
    } finally {
      handlers.get("session_shutdown")?.({}, {});
      process.chdir(previousCwd);
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      cleanup();
    }
  });
});
