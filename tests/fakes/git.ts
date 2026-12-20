import type { Git } from '../../src/git/repo.js';

/**
 * In-memory git for agent tests. Code workers "edit" a file by calling `touch`; commits take
 * the dirty files they are given and produce `commit-N` shas; pushes copy HEAD to the remote.
 */
export class FakeGit implements Git {
  dirty = new Set<string>();
  head = 'commit-0';
  remote = new Map<string, string>();
  commits: { sha: string; message: string; files: string[] }[] = [];
  pushes: string[] = [];
  reverted: string[] = [];
  worktrees: { path: string; branch: string; startPoint: string }[] = [];

  touch(...files: string[]): void {
    files.forEach((file) => this.dirty.add(file));
  }

  async ensureClone(): Promise<void> {}

  async fetch(): Promise<void> {}

  async addWorktree(_dir: string, path: string, branch: string, startPoint: string): Promise<void> {
    this.worktrees.push({ path, branch, startPoint });
  }

  async removeWorktree(): Promise<void> {}

  async withDetachedWorktree<T>(_dir: string, sha: string, work: (path: string) => Promise<T> | T): Promise<T> {
    return work(sha);
  }

  async diffNameOnly(): Promise<string[]> {
    return [...this.dirty].sort((a, b) => a.localeCompare(b));
  }

  async commitAll(_cwd: string, message: string, paths?: readonly string[]): Promise<string | null> {
    const files = [...this.dirty].filter((file) => !paths || paths.includes(file));
    if (files.length === 0) {
      return null;
    }
    files.forEach((file) => this.dirty.delete(file));
    this.head = `commit-${this.commits.length + 1}`;
    this.commits.push({ sha: this.head, message, files });
    return this.head;
  }

  async push(_cwd: string, branch: string): Promise<void> {
    this.remote.set(branch, this.head);
    this.pushes.push(branch);
  }

  async remoteBranchSha(_cwd: string, branch: string): Promise<string | null> {
    return this.remote.get(branch) ?? null;
  }

  async revertPaths(_cwd: string, paths: readonly string[]): Promise<void> {
    paths.forEach((path) => {
      this.dirty.delete(path);
      this.reverted.push(path);
    });
  }

  async headSha(): Promise<string> {
    return this.head;
  }

  async revParse(_cwd: string, rev: string): Promise<string | null> {
    return rev;
  }

  async commitTime(): Promise<Date> {
    return new Date('2026-12-20T01:00:00Z');
  }
}
