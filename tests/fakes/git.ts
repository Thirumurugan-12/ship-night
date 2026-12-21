import { rmSync } from 'node:fs';
import type { Git, PushOptions, WorktreeOptions } from '../../src/git/repo.js';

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
  forcePushes: string[] = [];
  worktrees: { path: string; branch: string; startPoint: string }[] = [];
  freshWorktrees: string[] = [];
  /** What `revParse` resolves, e.g. `origin/main`; unknown revs resolve to themselves. */
  refs = new Map<string, string>();
  /**
   * What `isAncestor` answers: every commit not in `rewound` is on the remote branches (`origin/...`)
   * and newer than anything else, e.g. a tag.
   */
  rewound = new Set<string>();

  touch(...files: string[]): void {
    files.forEach((file) => this.dirty.add(file));
  }

  async ensureClone(): Promise<void> {}

  async fetch(): Promise<void> {}

  async addWorktree(_dir: string, path: string, branch: string, startPoint: string, options: WorktreeOptions = {}): Promise<void> {
    if (options.fresh) {
      // A fresh worktree starts at the start point: nothing from an earlier attempt survives.
      rmSync(path, { recursive: true, force: true });
      this.head = this.refs.get(startPoint) ?? this.head;
    }
    this.worktrees.push({ path, branch, startPoint });
    if (options.fresh) {
      this.freshWorktrees.push(path);
    }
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

  async commitEmpty(_cwd: string, message: string): Promise<string> {
    this.head = `commit-${this.commits.length + 1}`;
    this.commits.push({ sha: this.head, message, files: [] });
    return this.head;
  }

  async findCommitBySubject(_cwd: string, subject: string): Promise<string | null> {
    return this.commits.findLast((commit) => commit.message === subject)?.sha ?? null;
  }

  async push(_cwd: string, branch: string, options: PushOptions = {}): Promise<void> {
    this.remote.set(branch, this.head);
    this.pushes.push(branch);
    if (options.force) {
      this.forcePushes.push(branch);
    }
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
    return this.refs.get(rev) ?? rev;
  }

  async commitTime(): Promise<Date> {
    return new Date('2026-12-20T01:00:00Z');
  }

  async isAncestor(_cwd: string, ancestor: string, descendant: string): Promise<boolean> {
    return descendant.startsWith('origin/') && !this.rewound.has(ancestor);
  }
}
