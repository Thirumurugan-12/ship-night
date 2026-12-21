import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describeRetry, retrying, retryPolicy, type RetryPolicy } from '../net/retry.js';
import { gitBin } from '../system/executables.js';

/** Runs `git <args>` in `cwd` and resolves with stdout; rejects on a non-zero exit. */
export type GitRunner = (args: readonly string[], cwd: string) => Promise<string>;

export const DEFAULT_GIT_NETWORK_TIMEOUT_MS = 120_000;
export const DEFAULT_GIT_LOCAL_TIMEOUT_MS = 60_000;

/** Subcommands that talk to a remote: they get the long timeout, the stall abort and retries. */
const NETWORK_COMMANDS = new Set(['clone', 'fetch', 'ls-remote', 'pull', 'push']);

/** Makes curl abort a transfer slower than 1000 B/s for 30 s, e.g. a connection dead after a sleep. */
const STALL_ABORT = ['-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=30'];

/** A failed git command; `timedOut` when it was killed at its wall-clock limit. */
export class GitError extends Error {
  override readonly name = 'GitError';
  constructor(
    message: string,
    readonly args: readonly string[],
    readonly stderr: string,
    readonly timedOut: boolean,
    /** The process exit status; null when it was killed or did not start. */
    readonly exitCode: number | null = null,
  ) {
    super(message);
  }
}

/** The subcommand of `args`, skipping leading `-c key=value` pairs. */
export function gitSubcommand(args: readonly string[]): string | undefined {
  let index = 0;
  while (args[index] === '-c') {
    index += 2;
  }
  return args[index];
}

export const isNetworkCommand = (args: readonly string[]): boolean => NETWORK_COMMANDS.has(gitSubcommand(args) ?? '');

/** Lower-case fragments of git and curl messages for failures that may pass on their own. */
const TRANSIENT_MESSAGES = [
  'could not resolve host',
  'temporary failure in name resolution',
  'failed to connect',
  'connection timed out',
  'operation timed out',
  'connection reset',
  'connection refused',
  'network is unreachable',
  'no route to host',
  'the remote end hung up unexpectedly',
  'early eof',
  'rpc failed',
  'transfer closed',
  'operation too slow',
  'returned error: 429',
  'returned error: 500',
  'returned error: 502',
  'returned error: 503',
  'returned error: 504',
  'ssl_read',
  'ssl_connect',
  'gnutls',
  'http/2 stream',
];

/** A timeout, or a network failure that may pass; authentication errors and rejected pushes are not. */
export function isTransientGitError(error: unknown): boolean {
  if (!(error instanceof GitError)) {
    return false;
  }
  const stderr = error.stderr.toLowerCase();
  return error.timedOut || TRANSIENT_MESSAGES.some((fragment) => stderr.includes(fragment));
}

export interface ExecGitOptions {
  /** Absolute path of git; defaults to `gitBin()`. */
  bin?: string;
  networkTimeoutMs?: number;
  localTimeoutMs?: number;
  /** The environment git starts from; `GIT_TERMINAL_PROMPT=0` is always added. */
  env?: NodeJS.ProcessEnv;
}

/**
 * The real runner: `execFile(<absolute git>, ...)`, never through a shell or a PATH lookup. Each
 * command is SIGKILLed at its wall-clock limit (network commands get the longer one), never asks
 * for credentials on a terminal, and network commands abort a stalled transfer by themselves.
 */
export function createExecGit(options: ExecGitOptions = {}): GitRunner {
  const networkTimeoutMs = options.networkTimeoutMs ?? DEFAULT_GIT_NETWORK_TIMEOUT_MS;
  const localTimeoutMs = options.localTimeoutMs ?? DEFAULT_GIT_LOCAL_TIMEOUT_MS;
  return (args, cwd) =>
    new Promise((resolvePromise, reject) => {
      const network = isNetworkCommand(args);
      const timeout = network ? networkTimeoutMs : localTimeoutMs;
      const env = { ...(options.env ?? process.env), GIT_TERMINAL_PROMPT: '0' };
      const fullArgs = network ? [...STALL_ABORT, ...args] : [...args];
      const bin = options.bin ?? gitBin();
      execFile(bin, fullArgs, { cwd, env, timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (!error) {
          resolvePromise(stdout);
          return;
        }
        const command = `git ${args.join(' ')}`;
        const timedOut = error.killed === true;
        const message = timedOut
          ? `${command} timed out after ${Math.round(timeout / 1000)} s and was killed`
          : `${command} failed: ${stderr.trim() || error.message}`;
        reject(new GitError(message, args, stderr, timedOut, typeof error.code === 'number' ? error.code : null));
      });
    });
}

/** The default runner, with the default timeouts. */
export const execGit: GitRunner = createExecGit();

export interface GitAuthor {
  name: string;
  email: string;
}

export interface GitOptions {
  runner?: GitRunner;
  author?: GitAuthor;
  remote?: string;
  /** Retries of network commands on a timeout or a transient error; default 3 attempts with backoff. */
  retry?: Partial<RetryPolicy>;
  /** Told about each retry, e.g. to log it. */
  onRetry?: (message: string) => void;
}

export interface WorktreeOptions {
  /** Start over: drop the existing worktree and reset the branch to the start point. */
  fresh?: boolean;
}

export interface PushOptions {
  /** Overwrite the remote branch with the local tip (a fixed sha, so a retry is still idempotent). */
  force?: boolean;
}

/** The git plumbing Ship Night runs around Tirion's edits. Paths are relative to the repo root. */
export interface Git {
  /** Clones `repoUrl` into `dir` unless `dir` already holds a repository. */
  ensureClone(repoUrl: string, dir: string): Promise<void>;
  fetch(dir: string): Promise<void>;
  /**
   * Checks out `branch` at `path`, creating the branch from `startPoint` if needed; reuses an existing worktree.
   * With `fresh`, any existing worktree at `path` is removed and `branch` is reset to `startPoint`.
   */
  addWorktree(dir: string, path: string, branch: string, startPoint: string, options?: WorktreeOptions): Promise<void>;
  removeWorktree(dir: string, path: string): Promise<void>;
  /** Checks `sha` out into a temporary detached worktree for the duration of `work`. */
  withDetachedWorktree<T>(dir: string, sha: string, work: (path: string) => Promise<T> | T): Promise<T>;
  /** Files changed against HEAD, untracked (not ignored) files included. */
  diffNameOnly(cwd: string): Promise<string[]>;
  /** Commits every change, or only `paths` when given; returns the new sha, or null when nothing changed. */
  commitAll(cwd: string, message: string, paths?: readonly string[]): Promise<string | null>;
  /** Commits nothing (`--allow-empty`), e.g. to make a CI service look at the branch again; returns the new sha. */
  commitEmpty(cwd: string, message: string): Promise<string>;
  /** The newest commit reachable from HEAD whose subject is exactly `subject`, searching at most `depth` commits. */
  findCommitBySubject(cwd: string, subject: string, depth?: number): Promise<string | null>;
  /**
   * Pushes `branch` to the remote. Never forces unless `force` is set (only for a release branch the
   * crew rebuilds itself): otherwise a diverged remote makes this throw.
   */
  push(cwd: string, branch: string, options?: PushOptions): Promise<void>;
  remoteBranchSha(cwd: string, branch: string): Promise<string | null>;
  /** Puts `paths` back to HEAD; untracked ones are deleted. */
  revertPaths(cwd: string, paths: readonly string[]): Promise<void>;
  headSha(cwd: string): Promise<string>;
  /** The commit `rev` names, or null if it does not resolve. */
  revParse(cwd: string, rev: string): Promise<string | null>;
  commitTime(cwd: string, sha: string): Promise<Date>;
  /**
   * Whether commit `ancestor` is reachable from `descendant` (a commit is its own ancestor); false
   * when this clone does not have `ancestor` at all, e.g. a commit of a history since rewound.
   */
  isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean>;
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
  const runOnce = options.runner ?? execGit;
  const author = options.author ?? DEFAULT_AUTHOR;
  const remote = options.remote ?? 'origin';
  const policy = retryPolicy(options.retry);

  /**
   * A network command, retried on a timeout or a transient error. Every retry is idempotent: fetch
   * and ls-remote only read, a push sends a fixed sha to a fixed ref (forced only when the crew
   * rebuilds its own release branch, which is still idempotent), and a clone
   * starts again from an empty directory (`beforeAttempt`).
   */
  const runNetwork = async (args: readonly string[], cwd: string, beforeAttempt?: () => void): Promise<string> => {
    const command = `git ${gitSubcommand(args) ?? ''}`;
    try {
      return await retrying(
        async () => {
          beforeAttempt?.();
          return runOnce(args, cwd);
        },
        policy,
        {
          error: isTransientGitError,
          onRetry: (attempt, delayMs, reason) => options.onRetry?.(describeRetry(command, attempt, policy.attempts, delayMs, reason)),
        },
      );
    } catch (error) {
      if (policy.attempts > 1 && isTransientGitError(error) && error instanceof GitError) {
        throw new GitError(`${error.message} (gave up after ${policy.attempts} attempts)`, error.args, error.stderr, error.timedOut, error.exitCode);
      }
      throw error;
    }
  };
  const run: GitRunner = (args, cwd) => (isNetworkCommand(args) ? runNetwork(args, cwd) : runOnce(args, cwd));
  const attempt = (args: readonly string[], cwd: string): Promise<string | null> => run(args, cwd).catch(() => null);

  const worktreePaths = async (dir: string): Promise<string[]> =>
    lines(await run(['worktree', 'list', '--porcelain'], dir))
      .filter((line) => line.startsWith('worktree '))
      .map((line) => canonical(line.slice('worktree '.length)));

  const git: Git = {
    async ensureClone(repoUrl, dir) {
      const target = resolve(dir);
      if (existsSync(join(target, '.git'))) {
        return;
      }
      // Clone beside the target and move it in place when complete: a clone killed halfway must
      // never look like a finished one to the next run.
      const partial = `${target}.partial`;
      mkdirSync(dirname(target), { recursive: true });
      await runNetwork(['clone', '--quiet', repoUrl, partial], dirname(target), () => rmSync(partial, { recursive: true, force: true }));
      renameSync(partial, target);
    },

    async fetch(dir) {
      await run(['fetch', '--quiet', '--prune', '--tags', remote], dir);
    },

    async addWorktree(dir, path, branch, startPoint, options = {}) {
      assertPlainBranch(branch);
      await run(['worktree', 'prune'], dir);
      const exists = (await worktreePaths(dir)).includes(canonical(path));
      if (options.fresh) {
        if (exists) {
          await run(['worktree', 'remove', '--force', resolve(path)], dir);
        }
        rmSync(resolve(path), { recursive: true, force: true });
        mkdirSync(dirname(resolve(path)), { recursive: true });
        await run(['worktree', 'add', '--quiet', '-B', branch, resolve(path), startPoint], dir);
        return;
      }
      if (exists) {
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

    async commitEmpty(cwd, message) {
      const identity = ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`];
      await run([...identity, 'commit', '--quiet', '--no-verify', '--allow-empty', '-m', message], cwd);
      return git.headSha(cwd);
    },

    async findCommitBySubject(cwd, subject, depth = 50) {
      const log = lines(await run(['log', `--max-count=${depth}`, '--format=%H %s', 'HEAD'], cwd));
      const match = log.find((line) => line.slice(line.indexOf(' ') + 1) === subject);
      return match ? match.slice(0, match.indexOf(' ')) : null;
    },

    async push(cwd, branch, options = {}) {
      assertPlainBranch(branch);
      const refspec = `refs/heads/${branch}:refs/heads/${branch}`;
      await run(['push', '--quiet', remote, options.force ? `+${refspec}` : refspec], cwd);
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

    async isAncestor(cwd, ancestor, descendant) {
      if ((await git.revParse(cwd, ancestor)) === null) {
        return false;
      }
      try {
        await run(['merge-base', '--is-ancestor', ancestor, descendant], cwd);
        return true;
      } catch (error) {
        // Exit 1 is git's "no"; anything else (an unknown descendant, a timeout) is a real failure.
        if (error instanceof GitError && error.exitCode === 1) {
          return false;
        }
        throw error;
      }
    },
  };
  return git;
}
