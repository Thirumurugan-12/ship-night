import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { evidenceLevel, type ApiDiff } from '../api-diff/compare.js';
import { DEFAULT_ENTRY } from '../api-diff/extract.js';
import { apiDiffOf } from '../drill/run.js';
import { gitBin } from '../system/executables.js';
import { compareLevels, consecutivePairs, releaseTags, shippedFloor, shippedLevel, type BacktestRow } from './run.js';

/**
 * The git side of the backtest: local clones only, never a fetch or clone (no network). It runs git
 * itself rather than through `git/repo.ts`, whose parameter properties Node's type stripping (how
 * scripts/backtest.ts runs) cannot load.
 */

export const DEFAULT_PAIRS = 12;

export interface BacktestOptions {
  pairs?: number;
}

const NO_ENTRY = `no ${DEFAULT_ENTRY}`;

const runGit = (dir: string, args: readonly string[]): string =>
  execFileSync(gitBin(), args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function listTags(dir: string): string[] {
  return runGit(dir, ['tag', '--list', 'v*'])
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** Checks `tag` out into a temporary detached worktree for the duration of `work`, then removes it. */
function withTagCheckout<T>(dir: string, tag: string, work: (path: string) => T): T {
  const path = mkdtempSync(join(tmpdir(), 'ship-night-backtest-'));
  try {
    runGit(dir, ['worktree', 'add', '--quiet', '--detach', path, `refs/tags/${tag}`]);
    return work(path);
  } finally {
    try {
      runGit(dir, ['worktree', 'remove', '--force', path]);
    } catch {
      // The add may have failed; the directory is removed below either way and `prune` tidies up.
      runGit(dir, ['worktree', 'prune']);
    }
    rmSync(path, { recursive: true, force: true });
  }
}

/** Both tags checked out side by side, as Scout's checker pass does; null when either lacks the entry. */
function diffTags(dir: string, from: string, to: string): ApiDiff | null {
  return withTagCheckout(dir, from, (beforeDir) =>
    withTagCheckout(dir, to, (afterDir) =>
      existsSync(join(beforeDir, DEFAULT_ENTRY)) && existsSync(join(afterDir, DEFAULT_ENTRY))
        ? apiDiffOf(beforeDir, afterDir)
        : null,
    ),
  );
}

function rowFromDiff(base: BacktestRow, from: string, to: string, diff: ApiDiff): BacktestRow {
  const api = evidenceLevel(diff);
  return {
    ...base,
    api,
    verdict: compareLevels(api, base.shipped, shippedFloor(from, to)),
    removed: diff.removed.map((entry) => entry.name),
    changed: diff.changed.filter((change) => !change.compatible).map((change) => change.name),
    added: diff.added.map((entry) => entry.name),
  };
}

/** One pair: never throws, so one bad release (a TypeScript crash, say) does not stop the run. */
export function backtestPair(dir: string, from: string, to: string): BacktestRow {
  const base: BacktestRow = {
    repo: basename(resolve(dir)),
    from,
    to,
    shipped: shippedLevel(from, to),
    api: null,
    verdict: 'skipped',
    removed: [],
    changed: [],
    added: [],
  };
  try {
    const diff = diffTags(dir, from, to);
    return diff === null ? { ...base, reason: NO_ENTRY } : rowFromDiff(base, from, to, diff);
  } catch (error) {
    return { ...base, verdict: 'error', reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Every consecutive pair among the newest `pairs + 1` release tags of the clone at `dir`, oldest first. */
export function backtestRepo(dir: string, options: BacktestOptions = {}): BacktestRow[] {
  const tags = releaseTags(listTags(dir), options.pairs ?? DEFAULT_PAIRS);
  return consecutivePairs(tags).map(([from, to]) => backtestPair(dir, from, to));
}
