import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeTask } from '../src/agents/code-worker.js';
import type { TestRunner } from '../src/agents/prover.js';
import type { FetchLike } from '../src/brief/deliver.js';
import { Crew, WORKFLOW_ID, type CrewConfig, type CrewPorts } from '../src/crew.js';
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
  function startProcess(sonar: FakeSonar, overrides: Partial<CrewPorts> = {}, config: Partial<CrewConfig> = {}): { crew: Crew; ledger: Ledger } {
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
        ...config,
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
        head: 'fix-empty-base',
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

  describe('morning brief delivery', () => {
    const HOOK = 'https://hooks.slack.com/services/T1/B1/sekrit-token';

    it('POSTs the written brief once and logs where it went, never the URL', async () => {
      const bodies: string[] = [];
      const fetch: FetchLike = async (_url, init) => {
        bodies.push(init.body);
        return { status: 200 };
      };
      const { crew } = startProcess(new FakeSonar([{ gate: 'OK', issues: [] }]), { fetch }, { morningWebhookUrl: HOOK });
      await expect(crew.runCycle()).resolves.toEqual({ status: 'shipped', version: VERSION });
      expect(bodies).toHaveLength(1);
      expect((JSON.parse(bodies[0] ?? '{}') as { text: string }).text).toContain(`*v${VERSION}*`);
      expect(logText()).toContain('shipper.brief  brief delivered to Slack (HTTP 200)');
      const logs = `${logText()}${readFileSync(join(root, 'runs', 'night-shift.jsonl'), 'utf8')}`;
      expect(logs).not.toContain('sekrit');
    });

    it('a failed delivery is a warning: the release still ships, and nothing is retried later', async () => {
      let calls = 0;
      const fetch: FetchLike = async () => {
        calls++;
        return { status: 503 };
      };
      const { crew, ledger } = startProcess(new FakeSonar([{ gate: 'OK', issues: [] }]), { fetch, deliveryRetryDelayMs: 0 }, { morningWebhookUrl: HOOK });
      await expect(crew.runCycle()).resolves.toEqual({ status: 'shipped', version: VERSION });
      expect(calls).toBe(2);
      expect(ledger.getSteps(RELEASE_ID).find((step) => step.step === 'shipper.brief')?.detail).toMatchObject({ delivery: 'brief delivery failed: HTTP 503' });
      expect(logText()).toContain('brief delivery failed: HTTP 503 (Slack); the release is not affected');
    });

    it('a delivery that throws is reported, not raised', async () => {
      const { crew, ledger } = startProcess(new FakeSonar([{ gate: 'OK', issues: [] }]), { fetch: () => { throw new RangeError(HOOK); } }, { morningWebhookUrl: HOOK });
      await expect(crew.runCycle()).resolves.toEqual({ status: 'shipped', version: VERSION });
      expect(ledger.getSteps(RELEASE_ID).find((step) => step.step === 'shipper.brief')?.detail).toMatchObject({ delivery: 'brief delivery failed: RangeError' });
      expect(logText()).not.toContain('sekrit');
    });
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

  it("does not count its own merged release PR (recorded in the ledger) in the next release", async () => {
    const { crew } = startProcess(new FakeSonar([{ gate: 'OK', issues: [] }]));
    await expect(crew.runCycle()).resolves.toEqual({ status: 'shipped', version: VERSION });
    const released = github.prs[0];
    // The merged release PR, under a head name the branch pattern would not catch.
    github.merged = [{ ...github.merged[0]!, number: released?.number ?? -1, title: `chore(release): v${VERSION}`, head: 'renamed' }];

    const next = startProcess(new FakeSonar([{ gate: 'OK', issues: [] }]));
    await expect(next.crew.runCycle()).resolves.toMatchObject({ status: 'nothing' });
    const scouted = readFileSync(join(root, 'runs', 'night-shift.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { message: string; detail?: unknown }).findLast((event) => event.message === 'nothing to release');
    expect(scouted?.detail).toMatchObject({ prs: [], excludedReleasePrs: [released?.number], reason: `nothing merged since v${VERSION}; 1 crew release PR(s) excluded (#${released?.number})` });
  });

  describe('a missed SonarQube analysis', () => {
    const NUDGE = `chore(release): re-trigger SonarQube analysis for v${VERSION}`;
    const nudges = (): string[] => git.commits.filter((commit) => commit.message === NUDGE).map((commit) => commit.sha);
    const nudgeEffect = (ledger: Ledger): string | undefined => findEffect(ledger, { repo: REPO, version: VERSION, type: 'sonar_nudge:first' })?.externalId;

    /** SonarQube that never analyses the given heads. */
    function missing(...shas: string[]): FakeSonar {
      const sonar = new FakeSonar([{ gate: 'OK', issues: [] }]);
      shas.forEach((sha) => sonar.unanalysed.add(sha));
      return sonar;
    }

    beforeEach(() => {
      // Like GitHub: a pushed branch moves its head, and the head of every PR from that branch.
      const push = git.push.bind(git);
      vi.spyOn(git, 'push').mockImplementation(async (cwd, branch, options) => {
        await push(cwd, branch, options);
        github.branches.set(branch, git.head);
        github.prs.filter((pr) => pr.head === branch).forEach((pr) => (pr.headSha = git.head));
      });
    });

    it('fails step 6 without refusing; the next cycle nudges SonarQube once, waits on the new head and ships', async () => {
      const first = startProcess(missing('commit-1'));
      await expect(first.crew.runCycle()).resolves.toMatchObject({
        status: 'failed',
        step: 'prover.verify',
        error: 'SonarQube has not analysed PR #100 at commit- after 10 min',
      });
      expect(first.ledger.getRelease(RELEASE_ID)?.status).toBe('active');
      expect(first.ledger.getSteps(RELEASE_ID).find((step) => step.step === 'prover.verify')?.status).toBe('failed');
      expect(github.prs[0]?.labels).toEqual([]);
      expect(nudges()).toEqual([]);

      const second = startProcess(missing('commit-1'));
      await expect(second.crew.runCycle()).resolves.toEqual({ status: 'shipped', version: VERSION });
      expect(logText()).toContain(`system  resumed v${VERSION} at step 6 of 8 (prover.verify)`);
      expect(nudges()).toEqual(['commit-2']);
      expect(nudgeEffect(second.ledger)).toBe('commit-2');
      expect(second.ledger.getSteps(RELEASE_ID).find((step) => step.step === 'prover.verify')?.detail).toMatchObject({ headSha: 'commit-2', verdict: 'pass' });
      expect(github.prs[0]).toMatchObject({ merged: true, headSha: 'commit-2' });
      expect(logText()).toContain('re-triggered SonarQube with commit-2');
    });

    it('a crash between the nudge push and its ledger record does not push a second nudge', async () => {
      await startProcess(missing('commit-1')).crew.runCycle();
      const second = startProcess(missing('commit-1', 'commit-2'));
      await expect(second.crew.runCycle()).resolves.toMatchObject({ status: 'failed', step: 'prover.verify' });
      expect(nudges()).toEqual(['commit-2']);
      // The push landed, the ledger write did not.
      second.ledger.db.prepare('delete from effects where effect_type = ?').run('sonar_nudge:first');

      const third = startProcess(missing('commit-1', 'commit-2'));
      await expect(third.crew.runCycle()).resolves.toMatchObject({ status: 'failed', step: 'prover.verify' });
      expect(nudges()).toEqual(['commit-2']);
      expect(nudgeEffect(third.ledger)).toBe('commit-2');

      const fourth = startProcess(missing('commit-1'));
      await expect(fourth.crew.runCycle()).resolves.toEqual({ status: 'shipped', version: VERSION });
      expect(nudges()).toEqual(['commit-2']);
      expect(fourth.ledger.getRelease(RELEASE_ID)?.status).toBe('shipped');
    });
  });

  describe('a refused release and new merges', () => {
    const BRANCH = `release/v${VERSION}`;
    const failingTests: TestRunner = async (_cwd, command) => ({ ok: false, command, exitCode: 1, outputTail: 'ENOSPC' });
    const gateOk = (): FakeSonar => new FakeSonar([{ gate: 'OK', issues: [] }]);

    function merge(number: number, title: string): void {
      github.merged.push({
        number,
        title,
        body: '',
        mergeCommitSha: `merge-${number}`,
        baseSha: `base-${number}`,
        head: `topic-${number}`,
        mergedAt: '2026-12-20T02:00:00Z',
        labels: [],
        url: `https://github.com/acme/widgets/pull/${number}`,
      });
    }

    /** Like GitHub: a pushed branch moves its head, and the head of every PR from that branch. */
    function trackPushes(): void {
      const push = git.push.bind(git);
      vi.spyOn(git, 'push').mockImplementation(async (cwd, branch, options) => {
        await push(cwd, branch, options);
        github.branches.set(branch, git.head);
        github.prs.filter((pr) => pr.head === branch).forEach((pr) => (pr.headSha = git.head));
      });
    }

    /** First cycle: v1.4.1 planned at main `aaaaaaa…`, refused because the tests fail; its PR stays open. */
    async function refuseFirst(): Promise<number> {
      git.refs.set('origin/main', 'aaaaaaa0000');
      trackPushes();
      // Tirion is scripted for this release and for a second changelog after a re-open or a new version.
      worker = new ScriptedWorker(bumpingStep(git), bumpingStep(git));
      const first = startProcess(gateOk(), { runTests: failingTests });
      await expect(first.crew.runCycle()).resolves.toEqual({ status: 'refused', version: VERSION });
      expect(first.ledger.getRelease(RELEASE_ID)).toMatchObject({ status: 'refused', basis: { headSha: 'aaaaaaa0000', prs: [14] }, reopenedAt: null });
      expect(github.prs).toHaveLength(1);
      return github.prs[0]?.number ?? -1;
    }

    it('waits while main has not moved since the refusal', async () => {
      await refuseFirst();
      const second = startProcess(gateOk());
      await expect(second.crew.runCycle()).resolves.toMatchObject({ status: 'nothing' });

      expect(logText()).toContain(`v${VERSION} is already refused; waiting for new merges`);
      expect(logText()).not.toContain('re-opening');
      expect(second.ledger.getRelease(RELEASE_ID)?.status).toBe('refused');
      expect(worker.tasks).toHaveLength(1);
      expect(git.forcePushes).toEqual([]);
    });

    it('re-opens it after a new merge: all eight steps run again, the same PR is reused, the branch is force-updated', async () => {
      const prNumber = await refuseFirst();
      merge(15, 'fix(query): keep the trailing slash');
      git.refs.set('origin/main', 'bbbbbbb1111');

      const second = startProcess(gateOk());
      await expect(second.crew.runCycle()).resolves.toEqual({ status: 'shipped', version: VERSION });

      expect(logText()).toContain(`re-opening v${VERSION}: refused at aaaaaaa, main is now bbbbbbb (+1 merged PR)`);
      const steps = second.ledger.getSteps(RELEASE_ID);
      expect(steps.map((step) => [step.status, step.attempt])).toEqual(Array(8).fill(['done', 1]));
      expect(second.ledger.getRelease(RELEASE_ID)).toMatchObject({ status: 'shipped', basis: { headSha: 'bbbbbbb1111', prs: [14, 15] } });
      expect(second.ledger.getRelease(RELEASE_ID)?.reopenedAt).not.toBeNull();

      // The changelog was regenerated by Tirion, in a fresh worktree, for the new PR set.
      expect(worker.tasks).toHaveLength(2);
      expect(worker.tasks[1]?.prompt).toContain('#15');
      expect(git.freshWorktrees).toEqual([join(root, 'work', 'worktrees', `v${VERSION}`)]);
      expect(git.worktrees.at(-1)?.startPoint).toBe('origin/main');

      // The crew's own branch was force-updated to the new bump, and the same PR was merged.
      expect(git.forcePushes).toEqual([BRANCH]);
      expect(git.remote.get(BRANCH)).toBe('commit-2');
      expect(findEffect(second.ledger, { repo: REPO, version: VERSION, type: EFFECT.branchPush })?.externalId).toBe('commit-2');
      expect(github.writes.createPr).toBe(1);
      expect(github.prs).toHaveLength(1);
      expect(github.prs[0]).toMatchObject({ number: prNumber, merged: true, mergeCommitSha: `merge-of-${prNumber}` });
      expect(second.ledger.getSteps(RELEASE_ID).find((step) => step.step === 'shipper.open_pr')?.detail).toMatchObject({ number: prNumber });
    });

    it('re-opens a refused row written before the basis was recorded (unknown counts as stale)', async () => {
      await refuseFirst();
      const ledger = open[0]?.ledger;
      ledger?.db.prepare('update releases set basis_sha = null, basis_prs = null where release_id = ?').run(RELEASE_ID);

      const second = startProcess(gateOk());
      await expect(second.crew.runCycle()).resolves.toEqual({ status: 'shipped', version: VERSION });
      expect(logText()).toContain(`re-opening v${VERSION}: refused at unknown, main is now aaaaaaa (basis unknown)`);
    });

    it('never re-opens a shipped release', async () => {
      const setup = startProcess(gateOk());
      setup.ledger.upsertRelease({ repo: REPO, version: VERSION, baseTag: 'v1.4.0', basis: { headSha: 'aaaaaaa0000', prs: [14] } });
      setup.ledger.setReleaseStatus(RELEASE_ID, 'shipped');
      merge(15, 'fix(query): keep the trailing slash');
      git.refs.set('origin/main', 'bbbbbbb1111');

      await expect(setup.crew.runCycle()).resolves.toMatchObject({ status: 'nothing' });
      expect(logText()).toContain(`v${VERSION} is already shipped; waiting for new merges`);
      expect(setup.ledger.getRelease(RELEASE_ID)?.status).toBe('shipped');
      expect(setup.ledger.getSteps(RELEASE_ID).every((step) => step.status === 'pending')).toBe(true);
      expect(worker.tasks).toHaveLength(0);
    });

    it('when the version changes, starts a new release and closes the old PR with a comment; the old release stays refused', async () => {
      const oldPr = await refuseFirst();
      const oldSteps = open[0]?.ledger.getSteps(RELEASE_ID);
      merge(16, 'feat: add parseHost');
      git.refs.set('origin/main', 'ccccccc2222');

      const second = startProcess(gateOk());
      await expect(second.crew.runCycle()).resolves.toEqual({ status: 'shipped', version: '1.5.0' });

      expect(second.ledger.getRelease(RELEASE_ID)?.status).toBe('refused');
      expect(second.ledger.getSteps(RELEASE_ID)).toEqual(oldSteps);
      expect(logText()).not.toContain('re-opening');
      expect(github.prs).toHaveLength(2);
      expect(github.prs.find((pr) => pr.number === oldPr)).toMatchObject({ state: 'closed', merged: false });
      expect(github.comments.filter((comment) => comment.prNumber === oldPr).at(-1)?.body).toContain('Superseded by v1.5.0');
      expect(github.writes.closePr).toBe(1);
      expect(findEffect(second.ledger, { repo: REPO, version: VERSION, type: EFFECT.superseded })?.externalId).toBe(String(oldPr));
      expect(logText()).toContain(`closed PR #${oldPr} of refused v${VERSION}: superseded by v1.5.0`);
    });
  });
});
