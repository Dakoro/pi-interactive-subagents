// Git worktree isolation for subagents. A subagent spawned with `worktree`
// works in its own checkout, on its own branch, created from the caller's
// HEAD. Its changes stay out of the caller's checkout until someone merges
// the branch. Every git call is synchronous: a spawn needs the worktree before
// it creates its pane, and the calls take milliseconds.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export interface WorktreeInfo {
  /** Absolute path of the worktree root. */
  path: string;
  /** Branch checked out in the worktree. */
  branch: string;
  /** Commit the branch was created from. */
  baseRef: string;
  /** Checkout the worktree was created from (its top level). */
  repoRoot: string;
  /** Subdirectory of the checkout the caller targeted ("" for its root). */
  relCwd: string;
}

export interface CreatedWorktree extends WorktreeInfo {
  /** Uncommitted changes (tracked and untracked) in the caller's checkout, which the worktree does not have. */
  callerUncommitted: number;
}

export interface WorktreeSummary {
  /** Commits on the branch since baseRef. */
  commits: number;
  /** Uncommitted changes in the worktree (tracked and untracked). */
  uncommitted: number;
  /** `git diff --stat <baseRef>` of the worktree (committed + uncommitted tracked changes), possibly cut. */
  diffStat: string;
  /** Branch checked out in the worktree now, when it is not the subagent's branch. */
  otherBranch?: string;
  /** The worktree had no change at all and was removed with its branch. */
  removed: boolean;
  /** Why the worktree could not be inspected (deleted, not a checkout any more). */
  error?: string;
}

export const WORKTREE_BRANCH_PREFIX = "subagent/";
const DIFF_STAT_MAX_LINES = 30;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function gitError(err: any): string {
  const stderr = typeof err?.stderr === "string" ? err.stderr.trim() : "";
  return stderr || err?.message || String(err);
}

function countLines(text: string): number {
  return text ? text.split("\n").filter((l) => l.trim()).length : 0;
}

/** Lowercase name safe for a branch and a directory. */
export function safeWorktreeName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "subagent"
  );
}

export function worktreeBranchName(name: string, id: string): string {
  return `${WORKTREE_BRANCH_PREFIX}${safeWorktreeName(name)}-${id}`;
}

/**
 * Find the git checkout that contains `cwd`. `mainRoot` is the main
 * checkout's root even when `cwd` is itself inside a linked worktree, so the
 * worktrees of nested subagents all land in one place.
 */
export function findRepo(cwd: string): { topLevel: string; mainRoot: string } | null {
  if (!existsSync(cwd)) return null;
  try {
    const topLevel = git(cwd, ["rev-parse", "--show-toplevel"]);
    // Relative output would be relative to `cwd`, not to the top level.
    const commonDir = resolve(cwd, git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
    const mainRoot = basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
    return { topLevel: realpathSync(topLevel), mainRoot: realpathSync(mainRoot) };
  } catch {
    return null;
  }
}

/**
 * Directory that holds the subagent worktrees of a repository:
 * PI_SUBAGENT_WORKTREE_ROOT when set, else `<repo>.worktrees` next to the main
 * checkout. Outside the checkout, so the caller's searches, builds and
 * `git status` never see the subagents' files.
 */
export function worktreesRootFor(mainRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_SUBAGENT_WORKTREE_ROOT?.trim();
  if (override) return resolve(override);
  return join(dirname(mainRoot), `${basename(mainRoot)}.worktrees`);
}

/**
 * Create a worktree for a subagent on a new branch from the caller's HEAD.
 * Throws with git's message when `cwd` is not in a git checkout, the checkout
 * has no commit, or git refuses.
 */
export function createSubagentWorktree(opts: {
  cwd: string;
  name: string;
  id: string;
  env?: NodeJS.ProcessEnv;
}): CreatedWorktree {
  const repo = findRepo(opts.cwd);
  if (!repo) throw new Error(`worktree: ${opts.cwd} is not inside a git checkout`);
  let baseRef: string;
  try {
    baseRef = git(repo.topLevel, ["rev-parse", "--verify", "HEAD^{commit}"]);
  } catch {
    throw new Error(`worktree: ${repo.topLevel} has no commit yet; commit once before using worktree`);
  }
  const branch = worktreeBranchName(opts.name, opts.id);
  const path = join(worktreesRootFor(repo.mainRoot, opts.env), `${safeWorktreeName(opts.name)}-${opts.id}`);
  try {
    git(repo.topLevel, ["worktree", "add", "--quiet", "-b", branch, path, baseRef]);
  } catch (err) {
    throw new Error(`worktree: git worktree add failed: ${gitError(err)}`);
  }
  const relCwd = relative(repo.topLevel, realpathSync(opts.cwd));
  let callerUncommitted = 0;
  try {
    callerUncommitted = countLines(git(repo.topLevel, ["status", "--porcelain"]));
  } catch {}
  return {
    path: realpathSync(path),
    branch,
    baseRef,
    repoRoot: repo.topLevel,
    relCwd: relCwd.startsWith("..") || isAbsolute(relCwd) ? "" : relCwd,
    callerUncommitted,
  };
}

/** Directory the subagent starts in: the targeted subdirectory, inside the worktree. */
export function worktreeCwd(info: WorktreeInfo): string {
  return info.relCwd ? join(info.path, info.relCwd) : info.path;
}

function isWorktreeAt(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    return realpathSync(git(path, ["rev-parse", "--show-toplevel"])) === realpathSync(path);
  } catch {
    return false;
  }
}

function branchExists(cwd: string, branch: string): boolean {
  try {
    git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Make sure a subagent's worktree exists before resuming it. A worktree
 * removed by hand, or removed because it was clean, is recreated at the same
 * path: on its branch when the branch still exists, else on a new branch from
 * the checkout's current HEAD (`baseRef` is updated then).
 */
export function ensureSubagentWorktree(info: WorktreeInfo): {
  info: WorktreeInfo;
  status: "present" | "restored" | "recreated";
} {
  if (isWorktreeAt(info.path)) return { info, status: "present" };
  if (!existsSync(info.repoRoot) || !findRepo(info.repoRoot)) {
    throw new Error(`worktree: the checkout ${info.repoRoot} it was created from is gone`);
  }
  try {
    git(info.repoRoot, ["worktree", "prune"]);
  } catch {}
  if (existsSync(info.path)) {
    throw new Error(`worktree: ${info.path} exists but is not a git worktree; move it away to resume`);
  }
  try {
    if (branchExists(info.repoRoot, info.branch)) {
      git(info.repoRoot, ["worktree", "add", "--quiet", info.path, info.branch]);
      return { info: { ...info, path: realpathSync(info.path) }, status: "restored" };
    }
    const baseRef = git(info.repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"]);
    git(info.repoRoot, ["worktree", "add", "--quiet", "-b", info.branch, info.path, baseRef]);
    return { info: { ...info, path: realpathSync(info.path), baseRef }, status: "recreated" };
  } catch (err) {
    throw new Error(`worktree: cannot recreate ${info.path} for branch ${info.branch}: ${gitError(err)}`);
  }
}

/**
 * Inspect a finished subagent's worktree. With `removeIfClean`, a worktree
 * that has no commit, no uncommitted change and is still on its branch is
 * removed with its branch, so read-only runs leave nothing behind.
 */
export function summarizeSubagentWorktree(
  info: WorktreeInfo,
  opts: { removeIfClean?: boolean } = {},
): WorktreeSummary {
  if (!isWorktreeAt(info.path)) {
    return { commits: 0, uncommitted: 0, diffStat: "", removed: false, error: `${info.path} is no longer a git worktree` };
  }
  try {
    const head = git(info.path, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const commits = Number(git(info.path, ["rev-list", "--count", `${info.baseRef}..HEAD`])) || 0;
    const uncommitted = countLines(git(info.path, ["status", "--porcelain"]));
    const statLines = git(info.path, ["diff", "--stat", info.baseRef]).split("\n").filter((l) => l.trim());
    const diffStat = statLines.length > DIFF_STAT_MAX_LINES
      ? [...statLines.slice(0, DIFF_STAT_MAX_LINES - 1), `… ${statLines.length - DIFF_STAT_MAX_LINES + 1} more lines`, statLines[statLines.length - 1]].join("\n")
      : statLines.join("\n");
    const otherBranch = head !== info.branch ? head : undefined;
    let removed = false;
    if (opts.removeIfClean && commits === 0 && uncommitted === 0 && !otherBranch) {
      try {
        git(info.repoRoot, ["worktree", "remove", info.path]);
        git(info.repoRoot, ["branch", "-D", "--quiet", info.branch]);
        removed = true;
      } catch {}
    }
    return { commits, uncommitted, diffStat, removed, ...(otherBranch ? { otherBranch } : {}) };
  } catch (err) {
    return { commits: 0, uncommitted: 0, diffStat: "", removed: false, error: gitError(err) };
  }
}

/** Added to the task of a subagent that works in a worktree. */
export function worktreeTaskNote(info: WorktreeInfo): string {
  return (
    `You work in an isolated git worktree: ${info.path}, on branch ${info.branch}, ` +
    `created from commit ${info.baseRef.slice(0, 12)}. Your changes stay out of your orchestrator's ` +
    `checkout until it merges your branch. If you have a shell tool, commit your changes on this branch ` +
    `before you finish; otherwise leave them uncommitted, and your orchestrator will see them. ` +
    `Do not switch branches, merge, rebase or push, and do not change files outside this worktree.`
  );
}

/** Paragraph appended to the result the parent receives. */
export function formatWorktreeReport(info: WorktreeInfo, summary: WorktreeSummary): string {
  if (summary.error) {
    return `Worktree: ${info.path} (branch ${info.branch}) could not be inspected: ${summary.error}`;
  }
  if (summary.removed) {
    return `Worktree: no change; ${info.path} and branch ${info.branch} were removed.`;
  }
  const lines = [
    `Worktree: ${info.path}`,
    `Branch: ${info.branch} — ${summary.commits} commit(s) since ${info.baseRef.slice(0, 12)}, ` +
      `${summary.uncommitted} uncommitted change(s)`,
  ];
  if (summary.otherBranch) {
    lines.push(`Warning: the worktree is now on "${summary.otherBranch}", not on ${info.branch}.`);
  }
  if (summary.uncommitted > 0) {
    lines.push(`The uncommitted changes are not on the branch: commit them in the worktree, or resume the subagent to do it.`);
  }
  if (summary.diffStat) lines.push("", summary.diffStat);
  lines.push(
    "",
    `Review: git -C ${shellQuote(info.repoRoot)} diff ${info.baseRef.slice(0, 12)}...${info.branch}`,
    `Merge:  git -C ${shellQuote(info.repoRoot)} merge ${info.branch}`,
    `Remove: git -C ${shellQuote(info.repoRoot)} worktree remove ${shellQuote(info.path)} && ` +
      `git -C ${shellQuote(info.repoRoot)} branch -D ${info.branch}`,
  );
  return lines.join("\n");
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./@:=+-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Optional setup script run in the pane, in the worktree root, before the
 * subagent starts: PI_SUBAGENT_WORKTREE_SETUP, an absolute path or a path
 * relative to the caller's cwd. It gets the caller's checkout as $1 (to copy
 * .env files, install dependencies…). Returns null when unset; throws when the
 * file does not exist.
 */
export function resolveWorktreeSetupScript(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string | null {
  const raw = env.PI_SUBAGENT_WORKTREE_SETUP?.trim();
  if (!raw) return null;
  const path = resolve(cwd, raw);
  if (!existsSync(path)) throw new Error(`worktree: PI_SUBAGENT_WORKTREE_SETUP points to a missing file: ${path}`);
  return path;
}
