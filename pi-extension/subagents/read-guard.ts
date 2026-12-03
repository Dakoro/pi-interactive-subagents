import fs from "node:fs";
import path from "node:path";

export interface ReadGuardPolicy {
  /** Realpaths of readable root directories (e.g. audited target root). */
  allowedDirs: string[];
  /** Realpaths of specific readable files (e.g. this subagent's own prompt file). */
  allowedFiles: string[];
}

const SAFE_ENV_TEMPLATES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
  ".env.defaults",
  ".env.schema",
]);

const SECRET_SEGMENT_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/,
  /^\.(?:npmrc|pypirc|netrc)$/,
  /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\..+)?$/,
  /\.(?:pem|key|p12|pfx|jks|kdbx|keystore)$/,
];

const FORBIDDEN_DIR_SEGMENTS = new Set([
  ".git",
  ".ssh",
  ".aws",
  ".gnupg",
]);

/** Ordered ripgrep/glob filters so grep/find skip secret files before opening them. */
export const RIPGREP_SECRET_EXCLUDES: readonly string[] = [
  "!.git/**",
  "!.ssh/**",
  "!.aws/**",
  "!.env",
  "!.env.*",
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
  ".env.defaults",
  ".env.schema",
  "!*.pem",
  "!*.key",
  "!*.p12",
  "!*.pfx",
  "!*.jks",
  "!*.kdbx",
  "!.npmrc",
  "!.pypirc",
  "!.netrc",
  "!id_rsa*",
  "!id_ed25519*",
  "!id_ecdsa*",
];

export function createReadGuardPolicy(
  allowedDirs: string[],
  allowedFiles: string[] = [],
): ReadGuardPolicy {
  return {
    allowedDirs: allowedDirs.map((d) => fs.realpathSync(path.resolve(d))),
    allowedFiles: allowedFiles.map((f) => fs.realpathSync(path.resolve(f))),
  };
}

export function isSecretPath(targetPath: string): boolean {
  const normalized = targetPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i].toLowerCase();
    if (FORBIDDEN_DIR_SEGMENTS.has(seg)) return true;

    const isLast = i === segments.length - 1;
    if (isLast) {
      if (SAFE_ENV_TEMPLATES.has(seg)) return false;
      if (SECRET_SEGMENT_PATTERNS.some((re) => re.test(seg))) return true;
    }
  }
  return false;
}

function isSameOrInside(candidate: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveExistingOrAncestor(absPath: string): string {
  const tail: string[] = [];
  let cur = absPath;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (err: any) {
      if (!err || (err.code !== "ENOENT" && err.code !== "ENOTDIR")) {
        throw err;
      }
      const parent = path.dirname(cur);
      if (parent === cur) throw err;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function assertReadablePath(
  requestedPath: string,
  cwd: string,
  policy: ReadGuardPolicy,
): string {
  if (!requestedPath || requestedPath.includes("\0")) {
    throw new Error("READ_GUARD_DENIED: invalid path");
  }
  const abs = path.resolve(cwd, requestedPath);

  // Check raw path first, then resolved realpath (blocks symlink -> .env).
  if (isSecretPath(abs)) {
    throw new Error(`READ_GUARD_DENIED: secret or VCS path blocked (${path.basename(abs)})`);
  }

  const real = resolveExistingOrAncestor(abs);
  if (isSecretPath(real)) {
    throw new Error(`READ_GUARD_DENIED: secret or VCS target blocked (${path.basename(real)})`);
  }

  const inAllowedFile = policy.allowedFiles.includes(real);
  const inAllowedDir = policy.allowedDirs.some((dir) => isSameOrInside(real, dir));

  if (!inAllowedFile && !inAllowedDir) {
    throw new Error(`READ_GUARD_DENIED: path escapes allowed audit scope (${requestedPath})`);
  }
  return real;
}

export function filterReadablePaths(
  paths: string[],
  cwd: string,
  policy: ReadGuardPolicy,
): string[] {
  return paths.filter((p) => {
    try {
      assertReadablePath(p, cwd, policy);
      return true;
    } catch {
      return false;
    }
  });
}
