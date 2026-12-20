import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeTask } from '../src/agents/code-worker.js';
import type { TestRunner } from '../src/agents/prover.js';
import { Crew, WORKFLOW_ID, type CrewPorts } from '../src/crew.js';
import { GitError } from '../src/git/repo.js';
import { findEffect } from '../src/ledger/effects.js';
import { EFFECT } from '../src/github/context.js';
import { openLedger, type Ledger } from '../src/ledger/store.js';
import { openLogger, type Logger } from '../src/log/logger.js';
import type { AnalysisWait } from '../src/sonar/client.js';
import { FakeGit } from './fakes/git.js';
import { FakeGitHub, SimulatedCrash } from './fakes/github.js';
import { FakeSonar } from './fakes/sonar.js';
import { ScriptedWorker } from './fakes/worker.js';

const REPO = 'acme/widgets';
const VERSION = '1.4.1';
const RELEASE_ID = `${REPO}@v${VERSION}`;

/** SonarQube that is unreachable for its first `failures` waits. */
class FlakySonar extends FakeSonar {
  constructor(private failures: number) {
    super([{ gate: 'OK', issues: [] }]);
  }

  override async waitForPullRequestAnalysis(projectKey: string, pr: number, headSha: string): Promise<AnalysisWait> {
    if (this.failures > 0) {
      this.failures--;
      throw new SimulatedCrash('SonarQube unreachable');
    }
    return super.waitForPullRequestAnalysis(projectKey, pr, headSha);
  }
}

const passingTests: TestRunner = async (_cwd, command) => ({ ok: true, command, exitCode: 0, outputTail: '' });

/** Tirion's part: writes the bump and the changelog section into the worktree. */
function bumpingStep(git: FakeGit) {
  return (task: CodeTask) => {
    const version = /release v(\S+) of/.exec(task.prompt)?.[1] ?? 'unknown';
    mkdirSync(task.cwd, { recursive: true });
    writeFileSync(join(task.cwd, 'package.json'), JSON.stringify({ name: 'widgets', version }));
    writeFileSync(join(task.cwd, 'CHANGELOG.md'), `# Changelog\n\n## v${version}\n\n- fix: handle empty base\n`);
    git.touch('package.json', 'CHANGELOG.md');
    return { summary: `bumped to ${version}` };
  };
}

describe('crew (Omega workflow + ledger)', () => {
  let root: string;
  let github: FakeGitHub;
  let git: FakeGit;
  let worker: ScriptedWorker;
  let open: { ledger: Ledger; logger: Logger }[];

  const logText = (): string => readFileSync(join(root, 'runs', 'night-shift.log'), 'utf8');

  /** A fresh "process": new ledger handle, logger and crew over the same disk state and remote fakes. */
  function startProcess(sonar: FakeSonar, overrides: Partial<CrewPorts> = {}): { crew: Crew; ledger: Ledger } {
    const ledger = openLedger(join(root, 'state', 'ledger.db'));
    const logger = openLogger({ dir: join(root, 'runs'), runId: `process-${open.length + 1}` });
    open.push({ ledger, logger });
    logger.log({ agent: 'system', message: 'process started' });
    const crew = new Crew(
      {
        repo: REPO,
        repoDir: join(root, 'work', 'target'),
        worktreesDir: join(root, 'work', 'worktrees'),
        runsDir: join(root, 'runs'),
        stateDir: join(root, 'state'),
        briefPath: join(root, 'reports', 'morning.md'),
        sonarProjectKey: 'acme_widgets',
        networkRetry: { maxAttempts: 1, backoffMs: 0 },
        pollMs: 1,
      },
      { github, git, sonar, worker, ledger, logger, runTests: passingTests, ...overrides },
    );
    return { crew, ledger };
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ship-night-crew-'));
    open = [];
    github = new FakeGitHub();
    github.tags = [{ name: 'v1.4.0', sha: 'tag-sha' }];
    github.merged = [
      {
        number: 14,
        title: 'fix: handle empty base',
        body: '',
        mergeCommitSha: 'merge-14',
        baseSha: 'base-14',
        mergedAt: '2026-12-20T00:30:00Z',
        labels: [],
        url: 'https://github.com/acme/widgets/pull/14',
      },
    ];
    // The release branch head the PR will report; FakeGit's first commit is `commit-1`.
    github.branches.set(`release/v${VERSION}`, 'commit-1');
    git = new FakeGit();
    worker = new ScriptedWorker(bumpingStep(git));
  });

  afterEach(() => {
    open.forEach(({ ledger, logger }) => {
      ledger.close();
      logger.close();
    });
    rmSync(root, { recursive: true, force: true });
  });

  it('runs the eight steps of ship-night-release, persisting a checkpoint per superstep', async () => {
    const { crew, ledger } = startProcess(new FakeSonar([{ gate: 'OK', issues: [] }]));
    await expect(crew.runCycle()).resolves.toEqual({ status: 'shipped', version: VERSION });

    expect(ledger.getRelease(RELEASE_ID)?.status).toBe('shipped');
    expect(ledger.getSteps(RELEASE_ID).map((step) => step.status)).toEqual(Array(8).fill('done'));
    expect(github.tags.map((tag) => tag.name)).toContain(`v${VERSION}`);
    expect(readFileSync(join(root, 'reports', 'morning.md'), 'utf8')).toContain(`**v${VERSION}**`);

    const saved = crew.readCheckpoint(RELEASE_ID);
    expect(saved?.workflowId).toBe(WORKFLOW_ID);
    expect(saved?.checkpoint.completedNodeIds).toEqual(expect.arrayContaining(['scout_plan', 'shipper_brief']));
    const history = readFileSync(join(root, 'state', 'checkpoints.jsonl'), 'utf8').trim().split('\n');
    expect(history.length).toBeGreaterThanOrEqual(8);
    expect(logText()).toMatch(/scout {2}scout\.plan {2}1 of 8 started/);
    expect(logText()).toMatch(/shipper {2}shipper\.brief {2}8 of 8 done/);
  });

  it('logs "nothing to release" and creates no release when nothing was merged', async () => {
    github.merged = [];
    const { crew, ledger } = startProcess(new FakeSonar([{ gate: 'OK', issues: [] }]));
    await expect(crew.runCycle()).resolves.toMatchObject({ status: 'nothing' });
    expect(ledger.listReleases(REPO)).toEqual([]);
    expect(logText()).toContain('scout  nothing to release');
  });

  it('resumes from the saved checkpoint without re-running completed steps', async () => {
    const first = startProcess(new FlakySonar(1));
    await expect(first.crew.runCycle()).resolves.toMatchObject({ status: 'failed', step: 'prover.verify' });
    const saved = first.crew.readCheckpoint(RELEASE_ID);
    expect(saved?.checkpoint.completedNodeIds).toEqual(expect.arrayContaining(['scout_plan', 'drafter_push', 'shipper_open_pr']));
    expect(saved?.checkpoint.completedNodeIds).not.toContain('prover_verify');

    const listMerged = vi.spyOn(github, 'listMergedPrsSince');
    const logBefore = logText().length;
    const second = startProcess(new FakeSonar([{ gate: 'OK', issues: [] }]));
    await expect(second.crew.runCycle()).resolves.toEqual({ status: 'shipped', version: VERSION });

    const resumedLog = logText().slice(logBefore);
    expect(resumedLog).toContain(`system  resumed v${VERSION} at step 6 of 8 (prover.verify)`);
    // Omega did not even call the finished steps: no "started" and no "already done" lines for them.
    expect(resumedLog).not.toMatch(/scout\.plan|drafter\.|shipper\.open_pr/);
    expect(listMerged).not.toHaveBeenCalled();
    expect(worker.tasks).toHaveLength(1);
    expect(git.worktrees).toHaveLength(1);
    expect(git.pushes).toHaveLength(1);
    expect(github.writes.createPr).toBe(1);
    expect(second.ledger.getSteps(RELEASE_ID).find((step) => step.step === 'prover.verify')?.attempt).toBe(2);
  });

  it('a git call that timed out after its retries fails the step with a clear log line, and the next cycle resumes', async () => {
    const remoteBranchSha = vi
      .spyOn(git, 'remoteBranchSha')
      .mockRejectedValueOnce(
        new GitError('git ls-remote --heads origin refs/heads/release/v1.4.1 timed out after 120 s and was killed (gave up after 3 attempts)', ['ls-remote'], '', true),
      );
    const first = startProcess(new FakeSonar([{ gate: 'OK', issues: [] }]));
    await expect(first.crew.runCycle()).resolves.toMatchObject({ status: 'failed', step: 'drafter.branch', error: expect.stringContaining('timed out') });
    expect(logText()).toMatch(/drafter\.branch {2}2 of 8 failed: git ls-remote .* timed out after 120 s and was killed \(gave up after 3 attempts\)/);

    const second = startProcess(new FakeSonar([{ gate: 'OK', issues: [] }]));
    await expect(second.crew.runCycle()).resolves.toEqual({ status: 'shipped', version: VERSION });
    expect(logText()).toContain(`system  resumed v${VERSION} at step 2 of 8 (drafter.branch)`);
    expect(remoteBranchSha.mock.calls.length).toBeGreaterThan(1);
  });

  it('killed between the release PR write and its ledger write, the restart opens no second PR', async () => {
    github.crashAfterWrite('createPr');
    const first = startProcess(new FakeSonar([{ gate: 'OK', issues: [] }]));
    await expect(first.crew.runCycle()).resolves.toMatchObject({ status: 'failed', step: 'shipper.open_pr' });
    expect(github.prs).toHaveLength(1);
    expect(findEffect(first.ledger, { repo: REPO, version: VERSION, type: EFFECT.releasePr })).toBeUndefined();

    const second = startProcess(new FakeSonar([{ gate: 'OK', issues: [] }]));
    await expect(second.crew.runCycle()).resolves.toEqual({ status: 'shipped', version: VERSION });

    expect(github.writes.createPr).toBe(1);
    expect(github.prs).toHaveLength(1);
    const prNumber = github.prs[0]?.number;
    expect(findEffect(second.ledger, { repo: REPO, version: VERSION, type: EFFECT.releasePr })?.externalId).toBe(String(prNumber));
    expect(second.ledger.getSteps(RELEASE_ID).find((step) => step.step === 'shipper.open_pr')?.detail).toMatchObject({ number: prNumber });
    expect(logText()).toContain(`system  resumed v${VERSION} at step 5 of 8 (shipper.open_pr)`);
  });

  it('without a checkpoint file, an active release still resumes from the ledger and skips done steps', async () => {
    const first = startProcess(new FlakySonar(1));
    await first.crew.runCycle();
    rmSync(first.crew.checkpointPath(RELEASE_ID));

    const second = startProcess(new FakeSonar([{ gate: 'OK', issues: [] }]));
    await expect(second.crew.runCycle()).resolves.toEqual({ status: 'shipped', version: VERSION });
    expect(logText()).toMatch(/drafter\.changelog {2}3 of 8 already done, skipped/);
    expect(worker.tasks).toHaveLength(1);
    expect(github.writes.createPr).toBe(1);
  });

  it('a refusal marks the release refused, is not retried, and still writes the morning brief', async () => {
    worker = new ScriptedWorker((task) => {
      bumpingStep(git)(task);
      git.touch('src/index.ts');
    });
    const { crew, ledger } = startProcess(new FakeSonar([{ gate: 'OK', issues: [] }]), { worker });
    await expect(crew.runCycle()).resolves.toEqual({ status: 'refused', version: VERSION });
    expect(ledger.getRelease(RELEASE_ID)?.status).toBe('refused');
    expect(worker.tasks).toHaveLength(1);
    expect(existsSync(join(root, 'reports', 'morning.md'))).toBe(true);
    expect(readFileSync(join(root, 'reports', 'morning.md'), 'utf8')).toContain('outside the allowed list');
  });
});
