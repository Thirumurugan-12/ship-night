import { describe, expect, it } from 'vitest';
import {
  DEFAULT_COUNT,
  feederBranch,
  isReleasable,
  newResetId,
  usablePr,
  isUpstreamRelease,
  parseFeederArgs,
  runBatch,
  type BatchLimits,
  type UpstreamCommit,
} from '../scripts/feeder-rules.ts';

describe('reset ids and branch names', () => {
  it('makes a compact UTC reset id', () => {
    expect(newResetId(new Date('2026-12-21T03:15:00.123Z'))).toBe('r20261221T031500Z');
  });

  it('puts the reset id in every branch name, keeping the old names for state without one', () => {
    expect(feederBranch('r20261221T031500Z', '0123456789')).toBe('feeder/r20261221T031500Z/0123456789');
    expect(feederBranch('r20261221T031500Z', 'plant-tidy-query')).toBe('feeder/r20261221T031500Z/plant-tidy-query');
    expect(feederBranch(undefined, '0123456789')).toBe('feeder/0123456789');
    expect(() => feederBranch('../main', 'x')).toThrow(/Unusual reset id/);
  });
});

describe('usablePr', () => {
  const pr = (number: number, state: string, mergeSha: string | null) => ({
    number,
    state,
    merged_at: mergeSha ? '2026-12-20T00:00:00Z' : null,
    merge_commit_sha: mergeSha,
  });
  const onMain = (sha: string): boolean => sha.startsWith('main-');

  it('reuses an open PR or a merged one whose merge commit is on main', () => {
    expect(usablePr([pr(3, 'open', null)], onMain)?.number).toBe(3);
    expect(usablePr([pr(4, 'closed', 'main-4')], onMain)?.number).toBe(4);
  });

  it('ignores a merged PR of a rewound history and a PR closed without merging', () => {
    expect(usablePr([pr(1, 'closed', 'old-1'), pr(2, 'closed', null)], onMain)).toBeNull();
    expect(usablePr([pr(9, 'closed', 'old-9'), pr(5, 'closed', 'main-5')], onMain)?.number).toBe(5);
  });

  it('finds nothing in an empty list', () => {
    expect(usablePr([], onMain)).toBeNull();
  });
});

describe('isUpstreamRelease', () => {
  it.each([
    ['chore(release): v1.5.5', true],
    ['Chore(Release): v2.0.0', true],
    ['chore(release)!: v2.0.0', true],
    ['chore: release notes', false],
    ['chore(deps): update', false],
    ['fix: chore(release) typo', false],
  ] as const)('%s -> %s', (subject, expected) => {
    expect(isUpstreamRelease(subject)).toBe(expected);
  });
});

describe('isReleasable', () => {
  it.each([
    ['feat: add helper', true],
    ['fix(parseFilename): use optional chaining', true],
    ['perf: faster joins', true],
    ['refactor: split utils', true],
    ['chore!: drop node 16', true],
    ['docs(readme)!: new api', true],
    ['chore: update deps', false],
    ['docs: typo', false],
    ['test: more cases', false],
    ['Merge branch main', false],
    ['chore(release): v1.5.5', false],
  ] as const)('%s -> %s', (subject, expected) => {
    expect(isReleasable(subject)).toBe(expected);
  });
});

describe('parseFeederArgs', () => {
  it('has no limit of its own by default, so the batch takes the default count', () => {
    expect(parseFeederArgs([])).toEqual({ plant: false });
  });

  it('reads --count, a bare number, --releasable and --every', () => {
    expect(parseFeederArgs(['--count', '3'])).toMatchObject({ count: 3 });
    expect(parseFeederArgs(['4'])).toMatchObject({ count: 4 });
    expect(parseFeederArgs(['--releasable', '2', '--count', '10', '--every', '30'])).toEqual({
      plant: false,
      releasable: 2,
      count: 10,
      every: 30,
    });
  });

  it('uses FEEDER_COUNT only when no limit is given', () => {
    expect(parseFeederArgs([], { FEEDER_COUNT: '2' })).toMatchObject({ count: 2 });
    expect(parseFeederArgs(['--releasable', '1'], { FEEDER_COUNT: '2' })).not.toHaveProperty('count');
  });

  it('rejects bad values and combinations', () => {
    expect(() => parseFeederArgs(['--count', '0'])).toThrow(/positive whole number/);
    expect(() => parseFeederArgs(['--releasable', 'x'])).toThrow(/positive whole number/);
    expect(() => parseFeederArgs(['--every', '-1'])).toThrow(/positive number of minutes/);
    expect(() => parseFeederArgs(['--plant', '--every', '5'])).toThrow(/cannot be combined/);
    expect(() => parseFeederArgs(['--reset'])).toThrow(/needs an upstream tag/);
    expect(() => parseFeederArgs(['--bogus'])).toThrow(/Unknown argument/);
  });
});

describe('runBatch', () => {
  const commits = (...subjects: string[]): UpstreamCommit[] => subjects.map((subject, index) => ({ sha: `sha${index}`, subject }));

  async function run(pending: UpstreamCommit[], limits: BatchLimits, conflicts: readonly string[] = []) {
    const replayed: string[] = [];
    const skipped: string[] = [];
    const result = await runBatch(pending, limits, {
      replay: async (commit) => {
        replayed.push(commit.subject);
        return !conflicts.includes(commit.subject);
      },
      skipRelease: (commit) => {
        skipped.push(commit.subject);
      },
    });
    return { result, replayed, skipped };
  }

  it('takes the default count when no limit is given', async () => {
    const pending = commits(...Array.from({ length: 10 }, (_, index) => `chore: step ${index}`));
    const { result, replayed } = await run(pending, {});
    expect(replayed).toHaveLength(DEFAULT_COUNT);
    expect(result).toMatchObject({ commits: DEFAULT_COUNT, exhausted: false });
  });

  it('skips upstream release commits without counting them', async () => {
    const pending = commits('fix: a', 'chore(release): v1.5.5', 'chore: b', 'feat: c');
    const { result, replayed, skipped } = await run(pending, { count: 3 });
    expect(replayed).toEqual(['fix: a', 'chore: b', 'feat: c']);
    expect(skipped).toEqual(['chore(release): v1.5.5']);
    expect(result).toEqual({ commits: 3, releasable: 2, skippedReleases: 1, exhausted: true });
  });

  it('replays until N releasable commits are in, chores before them included', async () => {
    const pending = commits('chore: deps', 'docs: typo', 'fix: a', 'chore: lint', 'feat: b', 'fix: c');
    const { result, replayed } = await run(pending, { releasable: 2 });
    expect(replayed).toEqual(['chore: deps', 'docs: typo', 'fix: a', 'chore: lint', 'feat: b']);
    expect(result).toMatchObject({ commits: 5, releasable: 2, exhausted: false });
  });

  it('caps --releasable at --count', async () => {
    const pending = commits('chore: a', 'chore: b', 'chore: c', 'fix: d');
    const { result, replayed } = await run(pending, { releasable: 1, count: 2 });
    expect(replayed).toEqual(['chore: a', 'chore: b']);
    expect(result.releasable).toBe(0);
  });

  it('does not count a releasable commit that hit a conflict', async () => {
    const pending = commits('fix: conflicts', 'fix: applies');
    const { result, replayed } = await run(pending, { releasable: 1 }, ['fix: conflicts']);
    expect(replayed).toEqual(['fix: conflicts', 'fix: applies']);
    expect(result).toMatchObject({ commits: 2, releasable: 1, exhausted: true });
  });

  it('reports exhaustion when upstream runs out before the batch is full', async () => {
    const { result } = await run(commits('chore(release): v1.5.6'), { releasable: 3 });
    expect(result).toEqual({ commits: 0, releasable: 0, skippedReleases: 1, exhausted: true });
  });
});
