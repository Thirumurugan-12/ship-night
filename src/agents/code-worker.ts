import type { Git } from '../git/repo.js';

export interface CodeTask {
  /** The worktree Tirion works in. */
  cwd: string;
  prompt: string;
  /** Repo-relative paths Tirion may change; anything else is reverted. */
  allowedFiles: string[];
}

export interface CodeResult {
  ok: boolean;
  sessionId?: string;
  summary: string;
  /** What the worker says it changed; Ship Night checks git instead of trusting this. */
  changedFiles: string[];
  /** Files outside the allowed list that the worker itself already reverted (still a scope breach). */
  revertedOutside?: string[];
  costUsd?: number;
  tokens?: TokenUsage;
  durationMs?: number;
}

export interface TokenUsage {
  input?: number;
  output?: number;
  total?: number;
}

/** Stands in for Tirion: the only thing allowed to edit files in the target repository. */
export interface CodeWorker {
  run(task: CodeTask): Promise<CodeResult>;
}

export interface ScopedOutcome {
  result: CodeResult;
  /** Allowed files that now differ from HEAD. */
  changed: string[];
  /** Files the worker changed outside its scope; already reverted. */
  outside: string[];
}

/**
 * Runs the worker, then asks git (not the worker) what changed. Files outside `allowedFiles`
 * that were clean before the run are reverted and reported. Files that were already dirty
 * beforehand (e.g. test output) are left alone and not blamed on the worker.
 */
export async function runScoped(worker: CodeWorker, git: Git, task: CodeTask): Promise<ScopedOutcome> {
  const dirtyBefore = new Set(await git.diffNameOnly(task.cwd));
  const result = await worker.run(task);
  const after = await git.diffNameOnly(task.cwd);
  const allowed = new Set(task.allowedFiles);
  const leftOutside = after.filter((file) => !allowed.has(file) && !dirtyBefore.has(file));
  await git.revertPaths(task.cwd, leftOutside);
  const outside = [...new Set([...leftOutside, ...(result.revertedOutside ?? [])])].sort((a, b) => a.localeCompare(b));
  return { result, changed: after.filter((file) => allowed.has(file)), outside };
}

export function describeOutside(outside: readonly string[]): string {
  return `Tirion changed files outside the allowed list (reverted): ${outside.join(', ')}`;
}
