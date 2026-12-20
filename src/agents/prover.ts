import { execFile } from 'node:child_process';
import type { Git } from '../git/repo.js';
import type { QualityGate, SonarIssue, SonarPort } from '../sonar/client.js';
import { writeArtifact, type RunContext } from './artifacts.js';
import { describeOutside, runScoped, type CodeWorker } from './code-worker.js';
import type { Draft } from './drafter.js';

export const DEFAULT_TEST_COMMAND = 'pnpm install --frozen-lockfile && pnpm vitest run';
export const MAX_REPAIR_ROUNDS = 3;
const OUTPUT_TAIL_CHARS = 4000;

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
}

interface Observation {
  headSha: string;
  gate: QualityGate;
  issues: SonarIssue[];
  tests: TestResult;
}

type Observed = Observation | { timedOut: string };

const passes = (observation: Observation): boolean => observation.gate.status === 'OK' && observation.tests.ok;

export function formatIssue(issue: SonarIssue): string {
  return `- [${issue.rule}] ${issue.file}:${issue.line ?? '?'} ${issue.message} (${issue.severity.toLowerCase()})`;
}

export function repairFiles(issues: readonly SonarIssue[]): string[] {
  return [...new Set(issues.map((issue) => issue.file).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b),
  );
}

/** One scoped repair prompt: the exact issues and the exact files Tirion may touch. */
export function buildRepairPrompt(issues: readonly SonarIssue[], allowedFiles: readonly string[], round: number): string {
  return [
    `SonarQube reports new issues on this release branch (repair round ${round} of ${MAX_REPAIR_ROUNDS}). Fix them.`,
    '',
    'Issues (rule, file:line, message):',
    ...issues.map(formatIssue),
    '',
    'You may change exactly these files and no others:',
    ...allowedFiles.map((file) => `- ${file}`),
    '',
    'Keep behaviour and the public API unchanged. Do not run git commands, install packages, or edit tests.',
  ].join('\n');
}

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

  async observe(headSha: string): Promise<Observed> {
    const { sonar, projectKey, git } = this.deps;
    const wait = await sonar.waitForPullRequestAnalysis(projectKey, this.input.prNumber, headSha, {
      timeoutMs: this.deps.analysisTimeoutMs ?? 30 * 60_000,
      pollMs: this.deps.pollMs ?? 30_000,
      headCommittedAt: await git.commitTime(this.worktree, headSha),
    });
    if (!wait.analysed) {
      return { timedOut: wait.reason };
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

  async prove(): Promise<Proof> {
    const maxRounds = this.deps.maxRounds ?? MAX_REPAIR_ROUNDS;
    const first = await this.observe(await this.deps.git.headSha(this.worktree));
    if ('timedOut' in first) {
      return this.verdict(null, [], [], first.timedOut);
    }
    let current = first;
    const rounds: RepairRound[] = [];
    while (!passes(current) && rounds.length < maxRounds) {
      const blocker = unrepairable(current);
      if (blocker) {
        return this.verdict(current, first.issues, rounds, blocker);
      }
      const round = await this.repair(rounds.length + 1, current);
      const next = round.commitSha === null ? null : await this.observe(round.commitSha);
      if (next === null || 'timedOut' in next) {
        rounds.push(round);
        if (next !== null) {
          return this.verdict(current, first.issues, rounds, next.timedOut);
        }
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

  private verdict(current: Observation | null, issuesBefore: SonarIssue[], rounds: RepairRound[], reason: string): Proof {
    return {
      prNumber: this.input.prNumber,
      headSha: current?.headSha ?? this.input.draft.commitSha,
      gate: current?.gate ?? { status: 'NONE', conditions: [] },
      issuesBefore,
      issuesAfter: current?.issues ?? [],
      tests: current?.tests ?? null,
      rounds,
      verdict: current !== null && passes(current) ? 'pass' : 'refused',
      reason,
    };
  }
}

/**
 * Step 6: waits for SonarQube's analysis of the release PR, reads the gate and new issues, runs
 * the tests, and sends issues back to Tirion for at most `maxRounds` repair rounds. Passes only
 * on gate OK with passing tests. Writes `proof.json`.
 */
export async function prover(deps: ProverDeps, input: ProverInput): Promise<Proof> {
  const proof = await new ProverRun(deps, input).prove();
  writeArtifact(deps.run, 'proof.json', proof);
  return proof;
}
