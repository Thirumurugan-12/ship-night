import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { backtestRepo } from '../../src/backtest/repo.js';
import {
  compareLevels,
  consecutivePairs,
  formatRow,
  releaseTags,
  shippedFloor,
  shippedLevel,
  summarize,
  type BacktestRow,
} from '../../src/backtest/run.js';
import { createUpstream, git } from '../helpers/git-repo.js';

describe('shippedLevel', () => {
  it.each([
    ['1.2.3', '2.0.0', 'breaking'],
    ['1.2.3', '1.3.0', 'feature'],
    ['1.2.3', '1.2.4', 'fix'],
    ['v0.3.9', 'v0.4.0', 'breaking'],
    ['0.9.0', '1.0.0', 'breaking'],
  ] as const)('%s -> %s ships %s', (prev, next, level) => {
    expect(shippedLevel(prev, next)).toBe(level);
  });

  it('treats a 0.x patch as minor-or-patch: feature at most, fix at least', () => {
    expect(shippedLevel('0.3.8', '0.3.9')).toBe('feature');
    expect(shippedFloor('0.3.8', '0.3.9')).toBe('fix');
    expect(compareLevels('feature', 'feature', 'fix')).toBe('agree');
    expect(compareLevels('chore', 'feature', 'fix')).toBe('agree');
    expect(compareLevels('breaking', 'feature', 'fix')).toBe('api-stricter');
  });

  it('has the floor equal to the level outside the 0.x patch case', () => {
    expect(shippedFloor('1.2.3', '1.2.4')).toBe('fix');
    expect(shippedFloor('0.3.9', '0.4.0')).toBe('breaking');
  });
});

describe('compareLevels', () => {
  it('agrees when the API level matches the shipped bump; chore and fix are both a patch', () => {
    expect(compareLevels('breaking', 'breaking')).toBe('agree');
    expect(compareLevels('chore', 'fix')).toBe('agree');
  });

  it('is api-stricter when the API shows a bigger change than shipped', () => {
    expect(compareLevels('breaking', 'fix')).toBe('api-stricter');
    expect(compareLevels('feature', 'fix')).toBe('api-stricter');
  });

  it('is api-looser when the shipped bump is bigger than the API shows', () => {
    expect(compareLevels('chore', 'breaking')).toBe('api-looser');
    expect(compareLevels('feature', 'breaking')).toBe('api-looser');
  });
});

const row = (verdict: BacktestRow['verdict']): BacktestRow => ({
  repo: 'lib',
  from: 'v1.0.0',
  to: 'v1.0.1',
  shipped: 'fix',
  api: verdict === 'error' || verdict === 'skipped' ? null : 'fix',
  verdict,
  removed: [],
  changed: [],
  added: [],
});

describe('summarize', () => {
  it('counts each verdict', () => {
    const rows = [row('agree'), row('agree'), row('api-stricter'), row('api-looser'), row('error'), row('skipped')];
    expect(summarize(rows)).toEqual({ total: 6, agree: 2, apiStricter: 1, apiLooser: 1, error: 1, skipped: 1 });
  });
});

describe('release tags', () => {
  it('keeps vX.Y.Z tags, sorts them by semver and takes the newest pairs + 1', () => {
    const tags = ['v1.10.0', 'v1.2.0', 'v1.9.0', 'v2.0.0-rc.1', 'latest', 'v1.0.0'];
    expect(releaseTags(tags, 2)).toEqual(['v1.2.0', 'v1.9.0', 'v1.10.0']);
    expect(consecutivePairs(['v1.2.0', 'v1.9.0', 'v1.10.0'])).toEqual([
      ['v1.2.0', 'v1.9.0'],
      ['v1.9.0', 'v1.10.0'],
    ]);
  });
});

describe('backtestRepo', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('flags a patch release that removes an export as api-stricter', () => {
    const upstream = createUpstream('ship-night-backtest-');
    roots.push(upstream.root);
    upstream.commit('first', { 'src/index.ts': 'export const a = 1;\nexport const b = 2;\n' });
    git(upstream.dir, 'tag', 'v1.0.0');
    upstream.commit('drop b', { 'src/index.ts': 'export const a = 1;\n' });
    git(upstream.dir, 'tag', 'v1.0.1');

    const rows = backtestRepo(upstream.dir);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      from: 'v1.0.0',
      to: 'v1.0.1',
      shipped: 'fix',
      api: 'breaking',
      verdict: 'api-stricter',
      removed: ['b'],
      changed: [],
      added: [],
    });
    expect(formatRow(rows[0] as BacktestRow)).toContain('api-stricter (removed b)');
  });

  it('skips a pair whose checkout has no src/index.ts', () => {
    const upstream = createUpstream('ship-night-backtest-');
    roots.push(upstream.root);
    upstream.commit('first', { 'lib/index.ts': 'export const a = 1;\n' });
    git(upstream.dir, 'tag', 'v1.0.0');
    upstream.commit('second', { 'lib/index.ts': 'export const a = 2;\n' });
    git(upstream.dir, 'tag', 'v1.1.0');

    const rows = backtestRepo(upstream.dir);

    expect(rows).toEqual([expect.objectContaining({ verdict: 'skipped', reason: 'no src/index.ts', api: null })]);
  });
});
