import { execFile } from 'node:child_process';
import type { Git } from '../git/repo.js';
import { ensureEffect, type EffectSource, type EnsuredEffect } from '../ledger/effects.js';
import type { Ledger } from '../ledger/store.js';
import type { AnalysisWait, QualityGate, SonarIssue, SonarPort } from '../sonar/client.js';
import { buildRepairPrompt, MAX_REPAIR_ROUNDS, repairFiles } from '../tirion/repair.js';
import { writeArtifact, type RunContext } from './artifacts.js';
import { describeOutside, runScoped, type CodeWorker } from './code-worker.js';
import type { Draft } from './drafter.js';

export const DEFAULT_TEST_COMMAND = 'pnpm install --frozen-lockfile && pnpm vitest run';
export { buildRepairPrompt, formatIssue, MAX_REPAIR_ROUNDS, repairFiles } from '../tirion/repair.js';
const OUTPUT_TAIL_CHARS = 4000;
/** SonarQube Cloud usually analyses a PR within seconds; a wait this long means it missed the push. */
export const DEFAULT_ANALYSIS_TIMEOUT_MS = 10 * 60_000;
/** Effect type of the empty commit that re-triggers SonarQube's automatic analysis. */
export const SONAR_NUDGE_EFFECT = 'sonar_nudge';

export const nudgeMessage = (version: string): string => `chore(release): re-trigger SonarQube analysis for v${version}`;

/**
 * SonarQube never analysed the release head. Transient, not a refusal: the step fails, the release
 * stays active and the next attempt nudges SonarQube with an empty commit.
 */
export class AnalysisMissingError extends Error {
  override readonly name = 'AnalysisMissingError';
}

function describeWait(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`;
}

/** What a resumed attempt needs to push the re-trigger commit at most once (an effect in the ledger). */
export interface NudgeContext {
  ledger: Ledger;
  repo: string;
  /** Names the release attempt (a re-opened release rebuilds its branch and may nudge once more). */
  releaseAttempt: string;
}

export interface TestResult {
  ok: boolean;
  command: string;
  exitCode: number | null;
  outputTail: string;
}

export type TestRunner = (cwd: string, command: string) => Promise<TestResult>;

/** Runs the configured test command through `sh -c` (it is operator configuration and needs `&&`). */
export const shellTestRunner: TestRunner = (cwd, command) =>
  new Promise((resolve) => {
    execFile('/bin/sh', ['-c', command], { cwd, timeout: 30 * 60_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const exitCode = error ? (typeof error.code === 'number' ? error.code : null) : 0;
      resolve({ ok: !error, command, exitCode, outputTail: `${stdout}${stderr}`.slice(-OUTPUT_TAIL_CHARS) });
    });
  });

export interface ProverDeps {
  sonar: SonarPort;
  git: Git;
  worker: CodeWorker;
  projectKey: string;
  run: RunContext;
  runTests?: TestRunner;
  testCommand?: string;
  maxRounds?: number;
  analysisTimeoutMs?: number;
  pollMs?: number;
  /** Set on a resumed attempt: if SonarQube still has not analysed the head, push one empty commit. */
  nudge?: NudgeContext;
}

export interface ProverInput {
  draft: Draft;
  prNumber: number;
}

export interface RepairRound {
  round: number;
  issues: SonarIssue[];
  allowedFiles: string[];
  sessionId?: string;
  summary: string;
  changedFiles: string[];
  commitSha: string | null;
  /** Gate and issue count after this round's push; null when nothing was pushed. */
  gate: QualityGate['status'] | null;
  issuesAfter: number | null;
  testsOk: boolean | null;
  note?: string;
}

export interface Proof {
  prNumber: number;
  headSha: string;
  gate: QualityGate;
  issuesBefore: SonarIssue[];
  issuesAfter: SonarIssue[];
  tests: TestResult | null;
  rounds: RepairRound[];
  verdict: 'pass' | 'refused';
  reason: string;
  /** The empty commit pushed to re-trigger SonarQube on this attempt, if any. */
  nudge?: { commitSha: string; source: EffectSource };
}

interface Observation {
  headSha: string;
  gate: QualityGate;
  issues: SonarIssue[];
  tests: TestResult;
}

const passes = (observation: Observation): boolean => observation.gate.status === 'OK' && observation.tests.ok;

/** Why the remaining failure is not something a repair round can fix, or null if it is. */
function unrepairable(observation: Observation): string | null {
  if (observation.issues.length > 0) {
    return null;
  }
  if (observation.gate.status !== 'OK') {
    const failing = observation.gate.conditions.filter((condition) => condition.status === 'ERROR').map((condition) => condition.metricKey);
    return `quality gate ${observation.gate.status} (${failing.join(', ') || 'no failing condition reported'}) with no new issue to repair`;
  }
  return `tests fail (\`${observation.tests.command}\`, exit ${observation.tests.exitCode ?? 'n/a'}) and SonarQube reports nothing to repair`;
}

class ProverRun {
  private readonly runTests: TestRunner;
  private readonly testCommand: string;
  private nudged: Proof['nudge'];

  constructor(
    private readonly deps: ProverDeps,
    private readonly input: ProverInput,
  ) {
    this.runTests = deps.runTests ?? shellTestRunner;
    this.testCommand = deps.testCommand ?? DEFAULT_TEST_COMMAND;
  }

  private get worktree(): string {
    return this.input.draft.worktree;
  }

  private async waitFor(headSha: string, timeoutMs: number): Promise<AnalysisWait> {
    const { sonar, projectKey, git } = this.deps;
    return sonar.waitForPullRequestAnalysis(projectKey, this.input.prNumber, headSha, {
      timeoutMs,
      pollMs: this.deps.pollMs ?? 30_000,
      headCommittedAt: await git.commitTime(this.worktree, headSha),
    });
  }

  /** Waits for SonarQube's analysis of `headSha`; one that never comes fails the step (transient). */
  async observe(headSha: string): Promise<Observation> {
    const { sonar, projectKey } = this.deps;
    const timeoutMs = this.deps.analysisTimeoutMs ?? DEFAULT_ANALYSIS_TIMEOUT_MS;
    const wait = await this.waitFor(headSha, timeoutMs);
    if (!wait.analysed) {
      throw new AnalysisMissingError(`SonarQube has not analysed PR #${this.input.prNumber} at ${headSha.slice(0, 7)} after ${describeWait(timeoutMs)}`);
    }
    const scope = { pullRequest: this.input.prNumber };
    const gate = await sonar.projectStatus(projectKey, scope);
    const issues = await sonar.searchNewIssues(projectKey, scope);
    const tests = await this.runTests(this.worktree, this.testCommand);
    return { headSha, gate, issues, tests };
  }

  async repair(round: number, observation: Observation): Promise<RepairRound> {
    const allowedFiles = repairFiles(observation.issues);
    const { git, worker } = this.deps;
    const { result, changed, outside } = await runScoped(worker, git, {
      cwd: this.worktree,
      prompt: buildRepairPrompt(observation.issues, allowedFiles, round),
      allowedFiles,
    });
    const base = { round, issues: observation.issues, allowedFiles, sessionId: result.sessionId, summary: result.summary, changedFiles: changed };
    const unpushed = { commitSha: null, gate: null, issuesAfter: null, testsOk: null };
    if (outside.length > 0) {
      // A round that broke scope is discarded whole, allowed edits included.
      await git.revertPaths(this.worktree, changed);
      return { ...base, ...unpushed, note: describeOutside(outside) };
    }
    const commitSha = result.ok ? await git.commitAll(this.worktree, `fix: address SonarQube issues (round ${round})`, allowedFiles) : null;
    if (commitSha === null) {
      return { ...base, ...unpushed, note: result.ok ? 'Tirion changed nothing' : `Tirion failed: ${result.summary}` };
    }
    await git.push(this.worktree, this.input.draft.branch);
    return { ...base, commitSha, gate: null, issuesAfter: null, testsOk: null };
  }

  /**
   * The head to observe. On a resumed attempt whose head SonarQube still has not analysed (one
   * probe, no waiting), pushes one empty commit to the crew's release branch so SonarQube's
   * automatic analysis runs again, and observes that commit instead.
   */
  private async startingHead(): Promise<string> {
    const { git, nudge } = this.deps;
    const head = await git.headSha(this.worktree);
    if (!nudge || (await this.waitFor(head, 0)).analysed) {
      return head;
    }
    const { externalId, source } = await this.ensureNudge(nudge);
    this.nudged = { commitSha: externalId, source };
    return git.headSha(this.worktree);
  }

  private ensureNudge(context: NudgeContext): Promise<EnsuredEffect> {
    const { git } = this.deps;
    const { branch, version } = this.input.draft;
    const message = nudgeMessage(version);
    const pushHead = async (): Promise<void> => {
      if ((await git.remoteBranchSha(this.worktree, branch)) !== (await git.headSha(this.worktree))) {
        await git.push(this.worktree, branch);
      }
    };
    return ensureEffect({
      ledger: context.ledger,
      repo: context.repo,
      version,
      type: `${SONAR_NUDGE_EFFECT}:${context.releaseAttempt}`,
      // A kill after the commit (pushed or not) left it on the branch: finish its push and reuse it.
      findRemote: async () => {
        const sha = await git.findCommitBySubject(this.worktree, message);
        if (sha !== null) {
          await pushHead();
        }
        return sha;
      },
      createRemote: async () => {
        const sha = await git.commitEmpty(this.worktree, message);
        await git.push(this.worktree, branch);
        return sha;
      },
    });
  }

  async prove(): Promise<Proof> {
    const maxRounds = this.deps.maxRounds ?? MAX_REPAIR_ROUNDS;
    const first = await this.observe(await this.startingHead());
    let current = first;
    const rounds: RepairRound[] = [];
    while (!passes(current) && rounds.length < maxRounds) {
      const blocker = unrepairable(current);
      if (blocker) {
        return this.verdict(current, first.issues, rounds, blocker);
      }
      const round = await this.repair(rounds.length + 1, current);
      const next = round.commitSha === null ? null : await this.observe(round.commitSha);
      if (next === null) {
        rounds.push(round);
        continue;
      }
      rounds.push({ ...round, gate: next.gate.status, issuesAfter: next.issues.length, testsOk: next.tests.ok });
      current = next;
    }
    const reason = passes(current)
      ? `quality gate OK and tests pass after ${rounds.length} repair round(s)`
      : `still failing after ${rounds.length} repair rounds: gate ${current.gate.status}, ${current.issues.length} issue(s), tests ${current.tests.ok ? 'pass' : 'fail'}`;
    return this.verdict(current, first.issues, rounds, reason);
  }

  private verdict(current: Observation, issuesBefore: SonarIssue[], rounds: RepairRound[], reason: string): Proof {
    return {
      prNumber: this.input.prNumber,
      headSha: current.headSha,
      gate: current.gate,
      issuesBefore,
      issuesAfter: current.issues,
      tests: current.tests,
      rounds,
      verdict: passes(current) ? 'pass' : 'refused',
      reason,
      ...(this.nudged ? { nudge: this.nudged } : {}),
    };
  }
}

/**
 * Step 6: waits for SonarQube's analysis of the release PR, reads the gate and new issues, runs
 * the tests, and sends issues back to Tirion for at most `maxRounds` repair rounds. Passes only
 * on gate OK with passing tests. Writes `proof.json`. An analysis that never comes throws
 * `AnalysisMissingError` (the step fails and is retried; the release is not refused).
 */
export async function prover(deps: ProverDeps, input: ProverInput): Promise<Proof> {
  const proof = await new ProverRun(deps, input).prove();
  writeArtifact(deps.run, 'proof.json', proof);
  return proof;
}
