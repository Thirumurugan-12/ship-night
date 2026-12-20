import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGit, type GitRunner } from '../../src/git/repo.js';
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
