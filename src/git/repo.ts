import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { gitBin } from '../system/executables.js';

/** Runs `git <args>` in `cwd` and resolves with stdout; rejects on a non-zero exit. */
export type GitRunner = (args: readonly string[], cwd: string) => Promise<string>;

/** The real runner: `execFile(<absolute git>, ...)`, never through a shell or a PATH lookup. */
export const execGit: GitRunner = (args, cwd) =>
  new Promise((resolvePromise, reject) => {
    execFile(gitBin(), [...args], { cwd, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`git ${args.join(' ')} failed: ${stderr.trim() || error.message}`));
        return;
      }
      resolvePromise(stdout);
    });
  });

export interface GitAuthor {
  name: string;
  email: string;
}

export interface GitOptions {
  runner?: GitRunner;
  author?: GitAuthor;
  remote?: string;
}

/** The git plumbing Ship Night runs around Tirion's edits. Paths are relative to the repo root. */
export interface Git {
  /** Clones `repoUrl` into `dir` unless `dir` already holds a repository. */
  ensureClone(repoUrl: string, dir: string): Promise<void>;
  fetch(dir: string): Promise<void>;
  /** Checks out `branch` at `path`, creating the branch from `startPoint` if needed; reuses an existing worktree. */
  addWorktree(dir: string, path: string, branch: string, startPoint: string): Promise<void>;
  removeWorktree(dir: string, path: string): Promise<void>;
  /** Checks `sha` out into a temporary detached worktree for the duration of `work`. */
  withDetachedWorktree<T>(dir: string, sha: string, work: (path: string) => Promise<T> | T): Promise<T>;
  /** Files changed against HEAD, untracked (not ignored) files included. */
  diffNameOnly(cwd: string): Promise<string[]>;
  /** Commits every change, or only `paths` when given; returns the new sha, or null when nothing changed. */
  commitAll(cwd: string, message: string, paths?: readonly string[]): Promise<string | null>;
  /** Pushes `branch` to the remote. Never forces: a diverged remote makes this throw. */
  push(cwd: string, branch: string): Promise<void>;
  remoteBranchSha(cwd: string, branch: string): Promise<string | null>;
  /** Puts `paths` back to HEAD; untracked ones are deleted. */
  revertPaths(cwd: string, paths: readonly string[]): Promise<void>;
  headSha(cwd: string): Promise<string>;
  /** The commit `rev` names, or null if it does not resolve. */
  revParse(cwd: string, rev: string): Promise<string | null>;
  commitTime(cwd: string, sha: string): Promise<Date>;
}

const DEFAULT_AUTHOR: GitAuthor = { name: 'Ship Night', email: 'ship-night@users.noreply.github.com' };

const lines = (output: string): string[] => output.split('\n').filter((line) => line.length > 0);

function assertPlainBranch(branch: string): void {
  if (!/^[\w./-]+$/.test(branch) || branch.startsWith('-') || branch.includes('..')) {
    throw new Error(`Refusing unusual branch name "${branch}"`);
  }
}

function canonical(path: string): string {
  const absolute = resolve(path);
  return existsSync(absolute) ? realpathSync(absolute) : absolute;
}

export function createGit(options: GitOptions = {}): Git {
  const run = options.runner ?? execGit;
  const author = options.author ?? DEFAULT_AUTHOR;
  const remote = options.remote ?? 'origin';
  const attempt = (args: readonly string[], cwd: string): Promise<string | null> => run(args, cwd).catch(() => null);

  const worktreePaths = async (dir: string): Promise<string[]> =>
    lines(await run(['worktree', 'list', '--porcelain'], dir))
      .filter((line) => line.startsWith('worktree '))
      .map((line) => canonical(line.slice('worktree '.length)));

  const git: Git = {
    async ensureClone(repoUrl, dir) {
      if (existsSync(join(dir, '.git'))) {
        return;
      }
      mkdirSync(dirname(resolve(dir)), { recursive: true });
      await run(['clone', '--quiet', repoUrl, resolve(dir)], dirname(resolve(dir)));
    },

    async fetch(dir) {
      await run(['fetch', '--quiet', '--prune', '--tags', remote], dir);
    },

    async addWorktree(dir, path, branch, startPoint) {
      assertPlainBranch(branch);
      await run(['worktree', 'prune'], dir);
      if ((await worktreePaths(dir)).includes(canonical(path))) {
        return;
      }
      mkdirSync(dirname(resolve(path)), { recursive: true });
      const hasBranch = (await attempt(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], dir)) !== null;
      const args = hasBranch ? [resolve(path), branch] : ['-b', branch, resolve(path), startPoint];
      await run(['worktree', 'add', '--quiet', ...args], dir);
    },

    async removeWorktree(dir, path) {
      if ((await worktreePaths(dir)).includes(canonical(path))) {
        await run(['worktree', 'remove', '--force', resolve(path)], dir);
      }
    },

    async withDetachedWorktree(dir, sha, work) {
      const path = mkdtempSync(join(tmpdir(), 'ship-night-api-'));
      try {
        await run(['worktree', 'add', '--quiet', '--detach', path, sha], dir);
        return await work(path);
      } finally {
        await attempt(['worktree', 'remove', '--force', path], dir);
        rmSync(path, { recursive: true, force: true });
      }
    },

    async diffNameOnly(cwd) {
      const tracked = lines(await run(['diff', '--name-only', 'HEAD'], cwd));
      const untracked = lines(await run(['ls-files', '--others', '--exclude-standard'], cwd));
      return [...new Set([...tracked, ...untracked])].sort((a, b) => a.localeCompare(b));
    },

    async commitAll(cwd, message, paths) {
      const changed = await git.diffNameOnly(cwd);
      const selected = paths ? changed.filter((file) => paths.includes(file)) : changed;
      if (selected.length === 0) {
        return null;
      }
      await run(['add', '--all', '--', ...selected], cwd);
      const identity = ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`];
      await run([...identity, 'commit', '--quiet', '--no-verify', '-m', message, '--', ...selected], cwd);
      return git.headSha(cwd);
    },

    async push(cwd, branch) {
      assertPlainBranch(branch);
      await run(['push', '--quiet', remote, `refs/heads/${branch}:refs/heads/${branch}`], cwd);
    },

    async remoteBranchSha(cwd, branch) {
      assertPlainBranch(branch);
      const [line] = lines(await run(['ls-remote', '--heads', remote, `refs/heads/${branch}`], cwd));
      return line?.split(/\s+/)[0] ?? null;
    },

    async revertPaths(cwd, paths) {
      if (paths.length === 0) {
        return;
      }
      const tracked = lines(await run(['ls-files', '--', ...paths], cwd));
      const untracked = paths.filter((path) => !tracked.includes(path));
      if (tracked.length > 0) {
        await run(['checkout', 'HEAD', '--', ...tracked], cwd);
      }
      for (const path of untracked) {
        rmSync(join(cwd, path), { force: true, recursive: true });
      }
    },

    async headSha(cwd) {
      return (await run(['rev-parse', 'HEAD'], cwd)).trim();
    },

    async revParse(cwd, rev) {
      const output = await attempt(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], cwd);
      return output === null ? null : output.trim();
    },

    async commitTime(cwd, sha) {
      return new Date((await run(['show', '-s', '--format=%cI', sha], cwd)).trim());
    },
  };
  return git;
}
