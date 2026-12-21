import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isCrewReleasePr, scout, type Plan } from '../../src/agents/scout.js';
import type { MergedPr } from '../../src/github/client.js';
import { createGit } from '../../src/git/repo.js';
import { FakeGitHub } from '../fakes/github.js';
import { createUpstream, git as rawGit, type UpstreamRepo } from '../helpers/git-repo.js';

const V1 = `export function joinUrl(base: string, path: string): string {
  return base + path;
}
export function tidyQuery(query: string): string {
  return query.trim();
}
`;
const V2 = `export function joinUrl(base: string, path: string): string {
  return base + path;
}
`;
const V3 = `${V2}export function withTrailingSlash(input: string): string {
  return input.endsWith('/') ? input : input + '/';
}
`;

function mergedPr(number: number, title: string, mergeCommitSha: string): MergedPr {
  return {
    number,
    title,
    body: '',
    mergeCommitSha,
    baseSha: 'stale-base-sha',
    head: `feature-${number}`,
    mergedAt: `2026-12-19T0${number}:00:00Z`,
    labels: [],
    url: `https://github.com/acme/widgets/pull/${number}`,
  };
}

describe('scout', () => {
  let upstream: UpstreamRepo;
  let plan: Plan;
  const runsDir = (): string => join(upstream.root, 'runs');

  beforeAll(async () => {
    upstream = createUpstream();
    const tagSha = upstream.commit('chore: v1.4.0', { 'src/index.ts': V1, 'README.md': 'widgets' });
    const removal = upstream.commit('fix: tidy query helpers', { 'src/index.ts': V2 });
    const addition = upstream.commit('feat: add withTrailingSlash', { 'src/index.ts': V3 });
    const docs = upstream.commit('fix: typo in readme', { 'README.md': 'widgets!' });

    const github = new FakeGitHub();
    github.tags = [
      { name: 'v1.4.0', sha: tagSha },
      { name: 'v1.5.0-beta.1', sha: tagSha },
    ];
    github.merged = [
      mergedPr(1, 'fix: tidy query helpers', removal),
      mergedPr(2, 'feat: add withTrailingSlash', addition),
      mergedPr(3, 'fix: typo in readme', docs),
    ];
    const git = createGit();
    const repoDir = join(upstream.root, 'clone');
    await git.ensureClone(upstream.dir, repoDir);
    plan = await scout({ github, git, repoDir, run: { runsDir: runsDir(), runId: 'run-1' } });
  });

  afterAll(() => rmSync(upstream.root, { recursive: true, force: true }));

  it('classifies a fix: PR that removes an export as breaking and records the disagreement', () => {
    const [removal] = plan.prs;
    expect(removal).toMatchObject({ number: 1, label: 'fix', evidence: 'breaking', final: 'breaking', disagreement: true });
    expect(removal?.apiDiff.removed).toEqual(['tidyQuery']);
    expect(plan.disagreements).toEqual([
      expect.objectContaining({ number: 1, label: 'fix', evidence: 'breaking', explanation: expect.stringContaining('removes `tidyQuery`') }),
    ]);
  });

  it('compares each PR against its merge commit parent, not the stale base sha', () => {
    expect(plan.prs[1]).toMatchObject({ evidence: 'feature', final: 'feature', disagreement: false });
    expect(plan.prs[1]?.beforeSha).toBe(plan.prs[0]?.afterSha);
    expect(plan.prs[1]?.apiDiff.added).toEqual(['withTrailingSlash']);
  });

  it('trusts a fix: title when the API did not change', () => {
    expect(plan.prs[2]).toMatchObject({ evidence: 'chore', label: 'fix', final: 'fix', disagreement: false });
  });

  it('bumps major from the latest release tag (ignoring prereleases) and explains why', () => {
    expect(plan).toMatchObject({ baseTag: 'v1.4.0', currentVersion: '1.4.0', nextVersion: '2.0.0' });
    expect(plan.reason).toBe('1.4.0 -> 2.0.0: breaking from #1; 1 label(s) overruled by API evidence');
  });

  it('writes plan.json atomically into runs/<runId>/', () => {
    const path = join(runsDir(), 'run-1', 'plan.json');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(plan);
    expect(existsSync(join(runsDir(), 'run-1'))).toBe(true);
  });

  it("leaves the crew's own release PRs out of the plan, by branch or by the ledger, and says how many", async () => {
    const github = new FakeGitHub();
    github.tags = [{ name: 'v1.4.0', sha: plan.prs[0]?.beforeSha ?? '' }];
    const fix = plan.prs[2];
    github.merged = [
      { ...mergedPr(4, 'chore(release): v1.3.0', 'never-read-1'), head: 'release/v1.3.0' },
      mergedPr(3, 'fix: typo in readme', fix?.afterSha ?? ''),
      { ...mergedPr(5, 'Release v1.3.1', 'never-read-2'), head: 'renamed-by-hand' },
    ];
    const filtered = await scout({
      github,
      git: createGit(),
      repoDir: join(upstream.root, 'clone'),
      run: { runsDir: runsDir(), runId: 'run-3' },
      releasePrNumbers: new Set([5]),
    });
    expect(filtered.prs.map((pr) => pr.number)).toEqual([3]);
    expect(filtered.excludedReleasePrs).toEqual([4, 5]);
    expect(filtered).toMatchObject({ nextVersion: '1.4.1' });
    expect(filtered.reason).toBe('1.4.0 -> 1.4.1: fix from #3; 2 crew release PR(s) excluded (#4, #5)');
  });

  it('recognises release branches by name', () => {
    const pr = (head: string): MergedPr => ({ ...mergedPr(9, 't', 'm'), head });
    expect(isCrewReleasePr(pr('release/v1.6.0'))).toBe(true);
    expect(isCrewReleasePr(pr('release/v2.0.0-beta.1'))).toBe(true);
    expect(isCrewReleasePr(pr('release/notes'))).toBe(false);
    expect(isCrewReleasePr(pr('fix/release/v1.6.0'))).toBe(false);
    expect(isCrewReleasePr(pr('feature-9'), new Set([9]))).toBe(true);
  });

  it('says there is nothing to release when no PR was merged', async () => {
    const github = new FakeGitHub();
    const empty = await scout({
      github,
      git: createGit(),
      repoDir: join(upstream.root, 'clone'),
      run: { runsDir: runsDir(), runId: 'run-2' },
    });
    expect(empty).toMatchObject({ baseTag: null, currentVersion: '0.0.0', nextVersion: null, prs: [] });
    expect(empty.reason).toBe('nothing merged since the beginning');
  });
});

describe('scout after a rewind of main', () => {
  let upstream: UpstreamRepo;
  let plan: Plan;

  beforeAll(async () => {
    upstream = createUpstream();
    const tagSha = upstream.commit('chore: v1.5.4', { 'src/index.ts': V1 });
    // The old history: a breaking PR merged into main, fetched by the crew's clone...
    const rewound = upstream.commit('fix: tidy query helpers', { 'src/index.ts': V2 });
    const git = createGit();
    const repoDir = join(upstream.root, 'clone');
    await git.ensureClone(upstream.dir, repoDir);
    // ...then main is force-reset to the tag; GitHub still lists the old PR as merged.
    rawGit(upstream.dir, 'reset', '--quiet', '--hard', tagSha);
    const squashed = upstream.commit('feat: add withTrailingSlash', { 'src/index.ts': `${V1}${V3.slice(V2.length)}` });
    rawGit(upstream.dir, 'checkout', '--quiet', '-b', 'feature-52');
    upstream.commit('fix: typo in readme', { 'README.md': 'widgets!' });
    rawGit(upstream.dir, 'checkout', '--quiet', 'main');
    rawGit(upstream.dir, 'merge', '--quiet', '--no-ff', '-m', 'Merge pull request #52', 'feature-52');
    const mergeCommit = rawGit(upstream.dir, 'rev-parse', 'HEAD');

    const github = new FakeGitHub();
    github.tags = [{ name: 'v1.5.4', sha: tagSha }];
    github.merged = [
      mergedPr(1, 'chore: v1.5.4', tagSha),
      mergedPr(2, 'fix: tidy query helpers', rewound),
      mergedPr(3, 'feat: add withTrailingSlash', squashed),
      mergedPr(4, 'fix: typo in readme', mergeCommit),
    ];
    plan = await scout({ github, git, repoDir, run: { runsDir: join(upstream.root, 'runs'), runId: 'run-1' } });
  });

  afterAll(() => rmSync(upstream.root, { recursive: true, force: true }));

  it('ignores PRs whose merge commit is not in baseTag..main, and says how many', () => {
    expect(plan.notOnMainPrs).toEqual([1, 2]);
    expect(plan.reason).toBe('1.5.4 -> 1.6.0: feature from #3; 2 PR(s) not on main dropped');
  });

  it('keeps squash- and merge-commit PRs that are on main', () => {
    expect(plan.prs.map((pr) => pr.number)).toEqual([3, 4]);
    expect(plan.prs[0]?.apiDiff.added).toEqual(['withTrailingSlash']);
    expect(plan).toMatchObject({ nextVersion: '1.6.0', disagreements: [] });
  });
});

const PARSE_V1 = `export function parseFilename(input = '', { strict }: { strict: any }): string | undefined {
  const name = input.split('/').pop();
  return strict && !name?.includes('.') ? undefined : name;
}
export function size(input: string | number): number {
  return String(input).length;
}
`;
const PARSE_V2 = `export function parseFilename(input = '', opts?: { strict?: boolean }): string | undefined {
  const name = input.split('/').pop();
  return opts?.strict && !name?.includes('.') ? undefined : name;
}
export function size(input: string | number): number {
  return String(input).length;
}
`;
const PARSE_V3 = PARSE_V2.replace('input: string | number', 'input: string').replace('String(input)', 'input');

describe('scout checker pass', () => {
  let upstream: UpstreamRepo;
  let plan: Plan;

  beforeAll(async () => {
    upstream = createUpstream();
    const tagSha = upstream.commit('chore: v1.5.4', { 'src/index.ts': PARSE_V1 });
    const optional = upstream.commit('fix(parseFilename): use optional chaining to access `opts.strict`', { 'src/index.ts': PARSE_V2 });
    const narrowed = upstream.commit('fix: size takes strings', { 'src/index.ts': PARSE_V3 });
    const github = new FakeGitHub();
    github.tags = [{ name: 'v1.5.4', sha: tagSha }];
    github.merged = [
      mergedPr(1, 'fix(parseFilename): use optional chaining to access `opts.strict`', optional),
      mergedPr(2, 'fix: size takes strings', narrowed),
    ];
    const git = createGit();
    const repoDir = join(upstream.root, 'clone');
    await git.ensureClone(upstream.dir, repoDir);
    plan = await scout({ github, git, repoDir, run: { runsDir: join(upstream.root, 'runs'), runId: 'run-1' } });
  });

  afterAll(() => rmSync(upstream.root, { recursive: true, force: true }));

  it('keeps a fix a fix when every old call still compiles (the parseFilename false positive)', () => {
    expect(plan.prs[0]).toMatchObject({ label: 'fix', evidence: 'chore', final: 'fix', disagreement: false });
    expect(plan.prs[0]?.apiDiff.changed).toEqual([
      expect.objectContaining({ name: 'parseFilename', compatible: true, decidedBy: 'checker' }),
    ]);
  });

  it('still catches a narrowed parameter as breaking, decided by the checker', () => {
    expect(plan.prs[1]).toMatchObject({ label: 'fix', evidence: 'breaking', final: 'breaking' });
    expect(plan.prs[1]?.apiDiff.changed).toEqual([
      expect.objectContaining({ name: 'size', compatible: false, decidedBy: 'checker' }),
    ]);
  });

  it('plans a major only because of the narrowing', () => {
    expect(plan).toMatchObject({ currentVersion: '1.5.4', nextVersion: '2.0.0', disagreements: [expect.objectContaining({ number: 2 })] });
  });
});
