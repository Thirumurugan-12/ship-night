import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Draft } from '../../src/agents/drafter.js';
import { AnalysisMissingError, nudgeMessage, prover, SONAR_NUDGE_EFFECT, type ProverDeps, type TestResult } from '../../src/agents/prover.js';
import { findEffect } from '../../src/ledger/effects.js';
import { openLedger, type Ledger } from '../../src/ledger/store.js';
import { FakeGit } from '../fakes/git.js';
import { FakeSonar, issue, type FakeAnalysis } from '../fakes/sonar.js';
import { ScriptedWorker } from '../fakes/worker.js';

const draft: Draft = { version: '2.0.0', branch: 'release/v2.0.0', worktree: '/work/v2.0.0', commitSha: 'commit-0', tirion: null };
const green: FakeAnalysis = { gate: 'OK', issues: [] };
const red: FakeAnalysis = { gate: 'ERROR', issues: [issue()], conditions: [{ metricKey: 'new_code_smells', status: 'ERROR' }] };
const passingTests: TestResult = { ok: true, command: 'pnpm vitest run', exitCode: 0, outputTail: 'all good' };

describe('prover', () => {
  let root: string;
  let git: FakeGit;

  const deps = (sonar: FakeSonar, worker: ScriptedWorker, tests: TestResult = passingTests): ProverDeps => ({
    sonar,
    git,
    worker,
    projectKey: 'acme_widgets',
    run: { runsDir: root, runId: 'run-1' },
    runTests: vi.fn(async () => tests),
  });

  const fixQuery = (): void => git.touch('src/query.ts');

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ship-night-prover-'));
    git = new FakeGit();
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('passes when the gate is OK and the tests pass, without asking Tirion, and writes proof.json', async () => {
    const proof = await prover(deps(new FakeSonar([green]), new ScriptedWorker()), { draft, prNumber: 101 });
    expect(proof).toMatchObject({ verdict: 'pass', headSha: 'commit-0', rounds: [], issuesBefore: [], issuesAfter: [] });
    expect(proof.gate.status).toBe('OK');
    expect(JSON.parse(readFileSync(join(root, 'run-1', 'proof.json'), 'utf8'))).toEqual(proof);
  });

  it('sends the exact issues to Tirion, pushes the repair and passes after one round', async () => {
    const sonar = new FakeSonar([red, green]);
    const worker = new ScriptedWorker(fixQuery);
    const proof = await prover(deps(sonar, worker), { draft, prNumber: 101 });

    expect(proof.verdict).toBe('pass');
    expect(proof.issuesBefore).toHaveLength(1);
    expect(proof.issuesAfter).toEqual([]);
    expect(proof.rounds).toEqual([
      expect.objectContaining({ round: 1, commitSha: 'commit-1', gate: 'OK', issuesAfter: 0, testsOk: true, changedFiles: ['src/query.ts'] }),
    ]);
    expect(sonar.waitedFor).toEqual(['commit-0', 'commit-1']);
    expect(git.pushes).toEqual(['release/v2.0.0']);
    const [task] = worker.tasks;
    expect(task?.allowedFiles).toEqual(['src/query.ts']);
    expect(task?.prompt).toContain('- [typescript:S1854] src/query.ts:12 Remove this useless assignment to variable "x". (major)');
    expect(task?.prompt).toContain('You may change exactly these files and no others:\n- src/query.ts');
  });

  it('refuses after three failed repair rounds', async () => {
    const worker = new ScriptedWorker(fixQuery, fixQuery, fixQuery);
    const proof = await prover(deps(new FakeSonar([red]), worker), { draft, prNumber: 101 });
    expect(proof.verdict).toBe('refused');
    expect(proof.rounds.map((round) => round.commitSha)).toEqual(['commit-1', 'commit-2', 'commit-3']);
    expect(proof.reason).toBe('still failing after 3 repair rounds: gate ERROR, 1 issue(s), tests pass');
    expect(worker.tasks).toHaveLength(3);
  });

  it('discards a round in which Tirion strayed outside the allowed files', async () => {
    const worker = new ScriptedWorker(() => git.touch('src/query.ts', 'package.json'), fixQuery);
    const proof = await prover(deps(new FakeSonar([red, green]), worker), { draft, prNumber: 101 });
    expect(proof.rounds[0]).toMatchObject({ commitSha: null, note: expect.stringContaining('package.json') });
    expect(git.reverted).toEqual(['package.json', 'src/query.ts']);
    expect(proof).toMatchObject({ verdict: 'pass', rounds: [expect.anything(), expect.objectContaining({ commitSha: 'commit-1' })] });
  });

  it('fails (does not refuse) when SonarQube never analyses the PR, and writes no proof', async () => {
    const run = prover({ ...deps(new FakeSonar([green], 1), new ScriptedWorker()), analysisTimeoutMs: 10 * 60_000 }, { draft, prNumber: 40 });
    await expect(run).rejects.toThrow(AnalysisMissingError);
    await expect(run).rejects.toThrow('SonarQube has not analysed PR #40 at commit- after 10 min');
    expect(existsSync(join(root, 'run-1', 'proof.json'))).toBe(false);
  });

  it('fails, not refuses, when the analysis of a repair push never comes', async () => {
    const sonar = new FakeSonar([red], 2);
    await expect(prover(deps(sonar, new ScriptedWorker(fixQuery)), { draft, prNumber: 101 })).rejects.toThrow(AnalysisMissingError);
    expect(sonar.waitedFor).toEqual(['commit-0', 'commit-1']);
  });

  describe('nudging SonarQube on a resumed attempt', () => {
    let ledger: Ledger;
    const nudgeType = `${SONAR_NUDGE_EFFECT}:first`;
    const nudges = (): string[] => git.commits.filter((commit) => commit.message === nudgeMessage('2.0.0')).map((commit) => commit.sha);
    const resumed = (sonar: FakeSonar): ProverDeps => ({ ...deps(sonar, new ScriptedWorker()), nudge: { ledger, repo: 'acme/widgets', releaseAttempt: 'first' } });

    beforeEach(() => {
      ledger = openLedger(join(root, 'ledger.db'));
    });

    afterEach(() => ledger.close());

    it('pushes one empty commit when the head is still unanalysed, records it, and waits on the new head', async () => {
      const sonar = new FakeSonar([green]);
      sonar.unanalysed.add('commit-0');
      const proof = await prover(resumed(sonar), { draft, prNumber: 40 });

      expect(nudges()).toEqual(['commit-1']);
      expect(git.commits[0]).toMatchObject({ message: 'chore(release): re-trigger SonarQube analysis for v2.0.0', files: [] });
      expect(git.remote.get('release/v2.0.0')).toBe('commit-1');
      expect(sonar.waitedFor).toEqual(['commit-0', 'commit-1']);
      expect(proof).toMatchObject({ verdict: 'pass', headSha: 'commit-1', nudge: { commitSha: 'commit-1', source: 'created' } });
      expect(findEffect(ledger, { repo: 'acme/widgets', version: '2.0.0', type: nudgeType })?.externalId).toBe('commit-1');
    });

    it('does not nudge when SonarQube has analysed the head by now', async () => {
      const proof = await prover(resumed(new FakeSonar([green])), { draft, prNumber: 40 });
      expect(nudges()).toEqual([]);
      expect(proof.nudge).toBeUndefined();
    });

    it('never pushes a second empty commit in the same release attempt', async () => {
      const sonar = new FakeSonar([green]);
      sonar.unanalysed.add('commit-0').add('commit-1');
      await expect(prover(resumed(sonar), { draft, prNumber: 40 })).rejects.toThrow('SonarQube has not analysed PR #40 at commit-');
      await expect(prover(resumed(sonar), { draft, prNumber: 40 })).rejects.toThrow(AnalysisMissingError);
      expect(nudges()).toEqual(['commit-1']);
    });

    it('reuses the empty commit after a crash between its push and the ledger record', async () => {
      git.head = await git.commitEmpty('/work/v2.0.0', nudgeMessage('2.0.0'));
      git.remote.set('release/v2.0.0', git.head);
      const sonar = new FakeSonar([green]);
      sonar.unanalysed.add('commit-1');
      await expect(prover(resumed(sonar), { draft, prNumber: 40 })).rejects.toThrow(AnalysisMissingError);
      expect(nudges()).toEqual(['commit-1']);
      expect(git.pushes).toEqual([]);
      expect(findEffect(ledger, { repo: 'acme/widgets', version: '2.0.0', type: nudgeType })?.externalId).toBe('commit-1');
    });

    it('finishes the push of an empty commit that was committed but not pushed', async () => {
      git.head = await git.commitEmpty('/work/v2.0.0', nudgeMessage('2.0.0'));
      git.remote.set('release/v2.0.0', 'commit-0');
      const sonar = new FakeSonar([green]);
      sonar.unanalysed.add('commit-1');
      await expect(prover(resumed(sonar), { draft, prNumber: 40 })).rejects.toThrow(AnalysisMissingError);
      expect(nudges()).toEqual(['commit-1']);
      expect(git.remote.get('release/v2.0.0')).toBe('commit-1');
    });
  });

  it('refuses failing tests that SonarQube gives Tirion nothing to repair', async () => {
    const failing: TestResult = { ok: false, command: 'pnpm vitest run', exitCode: 1, outputTail: '1 failed' };
    const worker = new ScriptedWorker();
    const proof = await prover(deps(new FakeSonar([green]), worker, failing), { draft, prNumber: 101 });
    expect(proof).toMatchObject({ verdict: 'refused', reason: 'tests fail (`pnpm vitest run`, exit 1) and SonarQube reports nothing to repair' });
    expect(worker.tasks).toEqual([]);
  });

  it('refuses a red gate with no issues to repair', async () => {
    const proof = await prover(deps(new FakeSonar([{ ...red, issues: [] }]), new ScriptedWorker()), { draft, prNumber: 101 });
    expect(proof.reason).toBe('quality gate ERROR (new_code_smells) with no new issue to repair');
  });
});
