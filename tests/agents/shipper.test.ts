import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Draft } from '../../src/agents/drafter.js';
import type { Proof } from '../../src/agents/prover.js';
import { buildReleaseNotes, openReleasePr, shipRelease, type ShipperDeps } from '../../src/agents/shipper.js';
import { RefusedError } from '../../src/errors.js';
import { REFUSED_LABEL } from '../../src/github/prs.js';
import { openLedger, type Ledger } from '../../src/ledger/store.js';
import { FakeGitHub, SimulatedCrash } from '../fakes/github.js';
import { samplePlan } from '../helpers/plan.js';

const draft: Draft = { version: '2.0.0', branch: 'release/v2.0.0', worktree: '/work/v2.0.0', commitSha: 'commit-1', tirion: null };

function proof(verdict: Proof['verdict'], reason = 'quality gate OK and tests pass after 0 repair round(s)'): Proof {
  return {
    prNumber: 100,
    headSha: 'commit-1',
    gate: { status: verdict === 'pass' ? 'OK' : 'ERROR', conditions: [] },
    issuesBefore: [],
    issuesAfter: [],
    tests: { ok: true, command: 'pnpm vitest run', exitCode: 0, outputTail: '' },
    rounds: [],
    verdict,
    reason,
  };
}

describe('shipper', () => {
  let root: string;
  let ledger: Ledger;
  let github: FakeGitHub;
  let deps: ShipperDeps;
  const plan = samplePlan();

  const openPr = async (): Promise<number> => (await openReleasePr(deps, plan, draft)).number;
  const artifact = (name: string): unknown => JSON.parse(readFileSync(join(root, 'run-1', name), 'utf8'));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ship-night-shipper-'));
    ledger = openLedger(':memory:');
    github = new FakeGitHub();
    github.branches.set('release/v2.0.0', 'commit-1');
    deps = { github, ledger, repo: 'acme/widgets', run: { runsDir: root, runId: 'run-1' } };
  });

  afterEach(() => {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('opens the release PR as a draft, once, and writes pr.json', async () => {
    github.crashAfterWrite('createPr');
    await expect(openPr()).rejects.toThrow(SimulatedCrash);
    const opened = await openReleasePr(deps, plan, draft);
    expect(github.writes.createPr).toBe(1);
    expect(github.prs[0]).toMatchObject({ draft: true, head: 'release/v2.0.0', title: 'chore(release): v2.0.0' });
    expect(artifact('pr.json')).toEqual(opened);
  });

  it('after a pass, merges at the proven sha, tags the merge commit and drafts the release', async () => {
    const prNumber = await openPr();
    const outcome = await shipRelease(deps, { plan, proof: proof('pass'), prNumber });
    expect(outcome).toEqual({
      verdict: 'shipped',
      prNumber,
      mergeSha: `merge-of-${prNumber}`,
      tag: 'v2.0.0',
      releaseUrl: 'https://github.com/acme/widgets/releases/tag/v2.0.0',
    });
    expect(github.tags).toEqual([{ name: 'v2.0.0', sha: `merge-of-${prNumber}` }]);
    expect(github.releases).toEqual([expect.objectContaining({ tagName: 'v2.0.0', draft: true })]);
    expect(artifact('ship.json')).toEqual(outcome);

    await shipRelease(deps, { plan, proof: proof('pass'), prNumber });
    expect(github.writes).toMatchObject({ markReadyAndMerge: 1, createTag: 1, createDraftRelease: 1 });
  });

  it.each(['markReadyAndMerge', 'createTag', 'createDraftRelease'] as const)(
    'killed right after %s, the next run does not repeat any effect',
    async (method) => {
      const prNumber = await openPr();
      github.crashAfterWrite(method);
      await expect(shipRelease(deps, { plan, proof: proof('pass'), prNumber })).rejects.toThrow(SimulatedCrash);
      await expect(shipRelease(deps, { plan, proof: proof('pass'), prNumber })).resolves.toMatchObject({ verdict: 'shipped' });
      expect(github.writes).toMatchObject({ createPr: 1, markReadyAndMerge: 1, createTag: 1, createDraftRelease: 1 });
    },
  );

  it('refuses when the tag already exists on a different commit, and drafts no release', async () => {
    const prNumber = await openPr();
    github.tags.push({ name: 'v2.0.0', sha: 'elsewhere' });
    await expect(shipRelease(deps, { plan, proof: proof('pass'), prNumber })).rejects.toThrow(RefusedError);
    expect(github.releases).toEqual([]);
  });

  it('after a refusal, leaves the PR open, labels it and explains once', async () => {
    const prNumber = await openPr();
    const refused = proof('refused', 'still failing after 3 repair rounds: gate ERROR, 2 issue(s), tests pass');
    const outcome = await shipRelease(deps, { plan, proof: refused, prNumber });
    await shipRelease(deps, { plan, proof: refused, prNumber });
    expect(outcome).toEqual({ verdict: 'refused', prNumber, reason: refused.reason });
    expect(github.prs[0]).toMatchObject({ state: 'open', merged: false, labels: [REFUSED_LABEL] });
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]?.body).toContain('still failing after 3 repair rounds');
    expect(github.writes.markReadyAndMerge).toBe(0);
  });

  it('builds release notes grouped by level, calling out overruled labels', () => {
    expect(buildReleaseNotes(plan)).toBe(
      [
        'Changes since v1.4.0. The version comes from the public API diff, not from PR titles.',
        '',
        '### ⚠️ Breaking Changes',
        '',
        '- fix: tidy query helpers ([#12](https://github.com/acme/widgets/pull/12)): removes `tidyQuery`. Labelled fix; the API says breaking.',
        '',
        '### 🚀 Enhancements',
        '',
        '- feat: add withTrailingSlash ([#13](https://github.com/acme/widgets/pull/13)): adds `withTrailingSlash`.',
        '',
        '### 🩹 Fixes',
        '',
        '- fix: handle empty base ([#14](https://github.com/acme/widgets/pull/14)).',
      ].join('\n'),
    );
  });
});
