/**
 * Where the target clone, the release worktrees and the feeder clone live: outside Ship Night's
 * own repository. A worktree inside it makes tools in the target search upward and find Ship
 * Night's files (vitest found ship-night/vitest.config.ts, ran `tests/**` of the wrong project,
 * reported "No test files found", and Prover refused a good release).
 *
 * `WORK_DIR` when set (relative paths against the working directory), else
 * `~/.ship-night/work/<owner>_<name>`. Refused when it lies inside Ship Night's repository or
 * inside the git repository that holds SHIP_NIGHT_HOME.
 *
 * Dependency-free on purpose: scripts/feeder.ts imports this file directly under Node's type stripping.
 */
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Ship Night's own checkout: two levels above this file, from `src/system/` and `dist/system/` alike. */
export const SHIP_NIGHT_ROOT: string = fileURLToPath(new URL('../..', import.meta.url));

/** `path` with symlinks resolved as far as it exists (so `/tmp/x` and `/private/tmp/x` compare equal). */
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) {
    return realpathSync(absolute);
  }
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(canonicalPath(parent), basename(absolute));
}

/** True when `path` is `root` or lies below it. */
export function isInside(path: string, root: string): boolean {
  const rel = relative(canonicalPath(root), canonicalPath(path));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** The top of the git repository (a directory holding `.git`) that contains `path`, or null. */
export function gitRepoRoot(path: string): string | null {
  let dir = canonicalPath(path);
  for (;;) {
    if (existsSync(join(dir, '.git'))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

/** `owner_name` of an `owner/name` slug, safe as a single directory name. */
export function repoDirName(repo: string): string {
  const [owner = '', name = ''] = repo.split('/');
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(name) || owner.startsWith('.') || name.startsWith('.')) {
    throw new Error(`Cannot derive a work directory from repository "${repo}" (expected owner/name)`);
  }
  return `${owner}_${name}`;
}

export interface WorkDirInput {
  /** `owner/name` of the target. */
  repo: string;
  env: NodeJS.ProcessEnv;
  /** Resolves a relative WORK_DIR. */
  cwd: string;
  /** SHIP_NIGHT_HOME (runs/, state/, reports/); its git repository is off limits too. */
  home: string;
  /** Ship Night's own checkout; defaults to the one this file lives in. */
  shipNightRoot?: string;
}

/** The work directory for `repo`; throws a clear error when it would lie inside a guarded repository. */
export function resolveWorkDir(input: WorkDirInput): string {
  const fromEnv = input.env.WORK_DIR?.trim();
  const userHome = input.env.HOME?.trim() || homedir();
  const workDir = fromEnv ? resolve(input.cwd, fromEnv) : join(userHome, '.ship-night', 'work', repoDirName(input.repo));
  const shipNight = input.shipNightRoot ?? SHIP_NIGHT_ROOT;
  const guarded: [string, string][] = [[gitRepoRoot(shipNight) ?? shipNight, "Ship Night's own repository"]];
  const homeRepo = gitRepoRoot(input.home);
  if (homeRepo) {
    guarded.push([homeRepo, 'the git repository that holds SHIP_NIGHT_HOME']);
  }
  for (const [root, what] of guarded) {
    if (isInside(workDir, root)) {
      throw new Error(
        `WORK_DIR ${workDir} is inside ${what} (${root}). The target's own tools would find this repository's ` +
          `config files (e.g. vitest.config.ts) when they search upward. Set WORK_DIR to a directory outside it, ` +
          `or unset it to use ~/.ship-night/work/<owner>_<name>.`,
      );
    }
  }
  return workDir;
}
