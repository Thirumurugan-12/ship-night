import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createExecGit, createGit, execGit, GitError, isTransientGitError, type GitRunner } from '../../src/git/repo.js';
import { createUpstream, git as rawGit, type UpstreamRepo } from '../helpers/git-repo.js';

describe('git wrapper', () => {
  const git = createGit();
  let upstream: UpstreamRepo;
  let clone: string;
  let worktree: string;

  beforeAll(async () => {
    upstream = createUpstream();
    upstream.commit('init', { 'CHANGELOG.md': '# Changelog\n', 'package.json': '{"version":"1.0.0"}\n' });
    clone = join(upstream.root, 'clone');
    worktree = join(upstream.root, 'worktrees', 'v1.1.0');
    await git.ensureClone(upstream.dir, clone);
    await git.ensureClone(upstream.dir, clone);
    await git.fetch(clone);
    await git.addWorktree(clone, worktree, 'release/v1.1.0', 'origin/main');
    await git.addWorktree(clone, worktree, 'release/v1.1.0', 'origin/main');
  });

  afterAll(() => rmSync(upstream.root, { recursive: true, force: true }));

  it('isAncestor answers from the clone: yes, no, and no for a commit it does not have', async () => {
    const first = await git.revParse(clone, 'origin/main');
    expect(first).not.toBeNull();
    expect(await git.isAncestor(clone, first ?? '', 'origin/main')).toBe(true);
    expect(await git.isAncestor(clone, 'origin/main', `${first ?? ''}^{commit}`)).toBe(true);
    expect(await git.isAncestor(clone, 'deadbeef'.repeat(5), 'origin/main')).toBe(false);
    await expect(git.isAncestor(clone, first ?? '', 'no-such-ref')).rejects.toThrow(GitError);
  });

  it('reuses an existing worktree for the release branch', () => {
    expect(rawGit(worktree, 'branch', '--show-current')).toBe('release/v1.1.0');
  });

  it('commitAll is a no-op when nothing changed', async () => {
    expect(await git.diffNameOnly(worktree)).toEqual([]);
    await expect(git.commitAll(worktree, 'nothing')).resolves.toBeNull();
  });

  it('lists tracked and untracked changes and commits only the given paths', async () => {
    writeFileSync(join(worktree, 'CHANGELOG.md'), '# Changelog\n\n## v1.1.0\n');
    writeFileSync(join(worktree, 'stray.txt'), 'x');
    expect(await git.diffNameOnly(worktree)).toEqual(['CHANGELOG.md', 'stray.txt']);
    const sha = await git.commitAll(worktree, 'chore(release): v1.1.0', ['CHANGELOG.md', 'package.json']);
    expect(sha).toBe(await git.headSha(worktree));
    expect(await git.diffNameOnly(worktree)).toEqual(['stray.txt']);
  });

  it('reverts tracked edits and deletes untracked files', async () => {
    writeFileSync(join(worktree, 'package.json'), '{"version":"9.9.9"}\n');
    await git.revertPaths(worktree, ['package.json', 'stray.txt']);
    expect(readFileSync(join(worktree, 'package.json'), 'utf8')).toBe('{"version":"1.0.0"}\n');
    expect(existsSync(join(worktree, 'stray.txt'))).toBe(false);
  });

  it('makes an empty commit and finds a commit by its exact subject', async () => {
    const before = await git.headSha(worktree);
    const sha = await git.commitEmpty(worktree, 'chore(release): re-trigger SonarQube analysis for v1.1.0');
    expect(sha).not.toBe(before);
    expect(rawGit(worktree, 'diff', '--name-only', before, sha)).toBe('');
    await expect(git.findCommitBySubject(worktree, 'chore(release): re-trigger SonarQube analysis for v1.1.0')).resolves.toBe(sha);
    await expect(git.findCommitBySubject(worktree, 'chore(release): re-trigger SonarQube analysis')).resolves.toBeNull();
  });

  it('pushes the branch without force and reports the remote tip', async () => {
    await expect(git.remoteBranchSha(worktree, 'release/v1.1.0')).resolves.toBeNull();
    await git.push(worktree, 'release/v1.1.0');
    const head = await git.headSha(worktree);
    await expect(git.remoteBranchSha(worktree, 'release/v1.1.0')).resolves.toBe(head);
    await expect(git.revParse(worktree, `${head}^1`)).resolves.toMatch(/^[0-9a-f]{40}$/);
    await expect(git.revParse(worktree, 'no-such-ref')).resolves.toBeNull();
    expect((await git.commitTime(worktree, head)).getTime()).toBeGreaterThan(0);
  });

  it('refuses to push over a diverged remote', async () => {
    rawGit(upstream.dir, 'checkout', '--quiet', 'release/v1.1.0');
    upstream.commit('someone else pushed', { 'other.txt': 'y' });
    rawGit(upstream.dir, 'checkout', '--quiet', 'main');
    await expect(git.push(worktree, 'release/v1.1.0')).rejects.toThrow(/git push/);
  });

  it('with fresh, rebuilds the worktree from main, and a forced push overwrites the diverged release branch', async () => {
    writeFileSync(join(worktree, 'leftover.txt'), 'from the refused attempt');
    await git.addWorktree(clone, worktree, 'release/v1.1.0', 'origin/main', { fresh: true });
    expect(existsSync(join(worktree, 'leftover.txt'))).toBe(false);
    expect(await git.headSha(worktree)).toBe(await git.revParse(clone, 'origin/main'));
    expect(rawGit(worktree, 'branch', '--show-current')).toBe('release/v1.1.0');

    writeFileSync(join(worktree, 'CHANGELOG.md'), '# Changelog\n\n## v1.1.0\n\n- rebuilt\n');
    const sha = await git.commitAll(worktree, 'chore(release): v1.1.0', ['CHANGELOG.md']);
    await expect(git.push(worktree, 'release/v1.1.0')).rejects.toThrow(/git push/);
    await git.push(worktree, 'release/v1.1.0', { force: true });
    await expect(git.remoteBranchSha(worktree, 'release/v1.1.0')).resolves.toBe(sha);
  });

  it('rejects branch names that look like options or force refspecs', async () => {
    await expect(git.push(worktree, '+release/v1.1.0')).rejects.toThrow(/unusual branch/);
    await expect(git.push(worktree, '--force')).rejects.toThrow(/unusual branch/);
  });

  it('removes the worktree', async () => {
    await git.removeWorktree(clone, worktree);
    expect(existsSync(worktree)).toBe(false);
  });

  it('runs every command through the injected runner', async () => {
    const calls: string[][] = [];
    const runner: GitRunner = async (args) => {
      calls.push([...args]);
      return 'abc123\n';
    };
    await expect(createGit({ runner }).headSha('/repo')).resolves.toBe('abc123');
    expect(calls).toEqual([['rev-parse', 'HEAD']]);
  });
});

describe('git timeouts and retries', () => {
  let root: string;
  const noWait = { sleep: async () => undefined };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'ship-night-hang-'));
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /** A fake git that logs its arguments and environment, then hangs like a dead HTTPS connection. */
  function hangingGit(name: string): { bin: string; log: string } {
    const bin = join(root, name);
    const log = join(root, `${name}.log`);
    writeFileSync(bin, `#!/bin/sh\necho "$GIT_TERMINAL_PROMPT $*" >> '${log}'\nexec /bin/sleep 30\n`);
    chmodSync(bin, 0o755);
    return { bin, log };
  }

  const calls = (log: string): string[] => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);

  it('kills a hanging ls-remote at its timeout and retries it, 3 attempts in all, then says it gave up', { timeout: 20_000 }, async () => {
    const { bin, log } = hangingGit('git-hang');
    const retries: string[] = [];
    const real = createExecGit({ bin, networkTimeoutMs: 1_000 });
    let attempts = 0;
    const runner: GitRunner = (args, cwd) => {
      attempts++;
      return real(args, cwd);
    };
    const git = createGit({ runner, retry: noWait, onRetry: (message) => retries.push(message) });
    const started = Date.now();
    const failure = git.remoteBranchSha(root, 'release/v1.6.0');
    await expect(failure).rejects.toBeInstanceOf(GitError);
    await expect(failure).rejects.toThrow(/git ls-remote .* timed out after 1 s and was killed \(gave up after 3 attempts\)/);
    // Killed, not waited for: three 1 s attempts, nowhere near the fake's 30 s sleep.
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(attempts).toBe(3);
    // No credential prompt, and curl aborts a stalled transfer on its own.
    expect(calls(log)[0]).toBe('0 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=30 ls-remote --heads origin refs/heads/release/v1.6.0');
    expect(retries).toEqual([expect.stringMatching(/^git ls-remote failed .*; retry 2 of 3 in 2 s$/), expect.stringMatching(/retry 3 of 3 in 4 s$/)]);
  });

  it('gives local commands their own (shorter) limit and never retries them', async () => {
    const { bin, log } = hangingGit('git-local');
    const git = createGit({ runner: createExecGit({ bin, localTimeoutMs: 1_000 }), retry: noWait });
    await expect(git.headSha(root)).rejects.toThrow(/git rev-parse HEAD timed out/);
    expect(calls(log)).toEqual(['0 rev-parse HEAD']);
  });

  it('retries transient network failures (timeouts, dropped connections) but not authentication or rejected pushes', async () => {
    const failures: GitError[] = [
      new GitError('git push timed out', ['push'], '', true),
      new GitError('git fetch failed', ['fetch'], 'fatal: unable to access: Could not resolve host: github.com', false),
    ];
    const seen: string[][] = [];
    const runner: GitRunner = async (args) => {
      seen.push([...args]);
      const next = failures.shift();
      if (next) {
        throw next;
      }
      return '';
    };
    await createGit({ runner, retry: noWait }).push('/repo', 'release/v1.6.0');
    // The same fixed sha-to-ref push each time: a retry after a push that landed is a no-op.
    expect(seen).toEqual(Array.from({ length: 3 }, () => ['push', '--quiet', 'origin', 'refs/heads/release/v1.6.0:refs/heads/release/v1.6.0']));

    expect(isTransientGitError(new GitError('x', ['fetch'], 'fatal: Authentication failed', false))).toBe(false);
    expect(isTransientGitError(new GitError('x', ['push'], ' ! [rejected] release/v1 (non-fast-forward)', false))).toBe(false);
    expect(isTransientGitError(new GitError('x', ['fetch'], 'error: RPC failed; curl 18 transfer closed', false))).toBe(true);
    expect(isTransientGitError(new Error('timed out'))).toBe(false);

    let rejectedCalls = 0;
    const rejecting: GitRunner = async () => {
      rejectedCalls++;
      throw new GitError('git push failed', ['push'], ' ! [rejected] (fetch first)', false);
    };
    await expect(createGit({ runner: rejecting, retry: noWait }).push('/repo', 'release/v1.6.0')).rejects.toThrow('git push failed');
    expect(rejectedCalls).toBe(1);
  });

  it('retries a clone from an empty directory and only moves a complete clone into place', async () => {
    const upstream = createUpstream();
    upstream.commit('init', { 'README.md': 'hi\n' });
    const target = join(upstream.root, 'work', 'target');
    let attempts = 0;
    const runner: GitRunner = async (args, cwd) => {
      if (args[0] === 'clone') {
        attempts++;
        const partial = String(args.at(-1));
        expect(existsSync(partial)).toBe(false);
        if (attempts === 1) {
          mkdirSync(join(partial, '.git'), { recursive: true }); // killed halfway through
          throw new GitError('git clone timed out', args, '', true);
        }
      }
      return execGit(args, cwd);
    };
    try {
      await createGit({ runner, retry: noWait }).ensureClone(upstream.dir, target);
      expect(attempts).toBe(2);
      expect(rawGit(target, 'log', '--format=%s')).toBe('init');
      expect(existsSync(`${target}.partial`)).toBe(false);
    } finally {
      rmSync(upstream.root, { recursive: true, force: true });
    }
  });
});
