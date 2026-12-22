import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type JsonValue,
} from '@future-agi/omega-core';
import type { RunContext } from './agents/artifacts.js';
import { writeArtifact } from './agents/artifacts.js';
import type { CodeResult, CodeTask, CodeWorker } from './agents/code-worker.js';
import { prepareBranch, pushBranch, writeChangelog, type BranchCheckout, type Draft, type DrafterDeps, type TirionRun } from './agents/drafter.js';
import { prover, type Proof, type TestRunner } from './agents/prover.js';
import { scout, type Plan } from './agents/scout.js';
import { openReleasePr, shipRelease, type OpenedPr, type ShipOutcome, type ShipperDeps } from './agents/shipper.js';
import { deliverBriefOnce, type FetchLike } from './brief/deliver.js';
import { loadBriefData, writeMorningBrief } from './brief/morning.js';
import { RefusedError } from './errors.js';
import { writeJsonAtomic } from './fs/atomic.js';
import type { GitHubPort } from './github/client.js';
import { EFFECT } from './github/context.js';
import { ensureSuperseded } from './github/prs.js';
import type { Git } from './git/repo.js';
import { isRecord } from './json.js';
import { findEffect } from './ledger/effects.js';
import { RELEASE_STEPS, releaseIdFor, type Ledger, type Release, type ReleaseBasis, type ReleaseStatus, type StepName } from './ledger/store.js';
import { JSON_LOG_FILE, type Logger } from './log/logger.js';
import type { SonarPort } from './sonar/client.js';

export const WORKFLOW_ID = 'ship-night-release';
const TOTAL_STEPS = RELEASE_STEPS.length;
/** Prefix of a tool failure that must not be retried: the crew refused on purpose. */
const REFUSED_PREFIX = 'refused: ';

export interface RetryPolicy {
  maxAttempts: number;
  backoffMs: number;
}

export interface CrewConfig {
  /** `owner/name` of the target. */
  repo: string;
  /** The local clone of the target, usually `~/.ship-night/work/<owner>_<name>/target` (see WORK_DIR). */
  repoDir: string;
  /** Usually `~/.ship-night/work/<owner>_<name>/worktrees`, outside Ship Night's repository. */
  worktreesDir: string;
  /** Usually `runs`: handoff artifacts and both logs. */
  runsDir: string;
  /** Usually `state`: checkpoints live in `<stateDir>/checkpoints/`. */
  stateDir: string;
  /** Usually `reports/morning.md`. */
  briefPath: string;
  sonarProjectKey: string;
  baseBranch?: string;
  testCommand?: string;
  /** Retry policy of the steps that touch the network. */
  networkRetry?: RetryPolicy;
  analysisTimeoutMs?: number;
  pollMs?: number;
  /** MORNING_WEBHOOK_URL: the brief is POSTed here once per release. A secret, never logged. */
  morningWebhookUrl?: string;
}

export interface CrewPorts {
  github: GitHubPort;
  git: Git;
  sonar: SonarPort;
  /** Tirion (or a stand-in in tests). */
  worker: CodeWorker;
  ledger: Ledger;
  logger: Logger;
  runTests?: TestRunner;
  now?: () => Date;
  /** Delivers the morning brief (default: the global `fetch`). */
  fetch?: FetchLike;
  /** Pause before the one retry of a failed delivery (default 1 s). */
  deliveryRetryDelayMs?: number;
}

export type CycleResult =
  | { status: 'nothing'; reason: string }
  | { status: 'shipped' | 'refused'; version: string }
  | { status: 'failed'; version?: string; step?: string; error: string };

/** What `state/checkpoints/<release>.json` holds. */
export interface SavedCheckpoint {
  releaseId: string;
  version: string;
  workflowId: string;
  workflowRunId: string;
  savedAt: string;
  checkpoint: AgentWorkflowCheckpoint;
}

interface StepOutcome {
  detail: unknown;
  summary: string;
}

const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 3, backoffMs: 5_000 };

/** The workflow node (and tool) name of a ledger step: `scout.plan` becomes `scout_plan`. */
export const nodeIdOf = (step: StepName): string => step.replace('.', '_');

const stepNo = (step: StepName): number => RELEASE_STEPS.indexOf(step) + 1;
const agentOf = (step: string): string => step.split('.')[0] ?? 'crew';

/** A JSON copy, which is what Omega keeps in its checkpoints. */
function toJson(value: unknown): JsonValue {
  return value === undefined ? null : (JSON.parse(JSON.stringify(value)) as JsonValue);
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const sha7 = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : 'unknown');

/**
 * Whether main has moved since a release was planned: different merged PRs, or a different head.
 * A release without a recorded basis (an older ledger row) counts as moved.
 */
export function hasMoved(before: ReleaseBasis | null, now: ReleaseBasis): boolean {
  if (!before) {
    return true;
  }
  const samePrs = before.prs.length === now.prs.length && now.prs.every((pr) => before.prs.includes(pr));
  const headMoved = before.headSha !== null && now.headSha !== null && before.headSha !== now.headSha;
  return !samePrs || headMoved;
}

function describeNewMerges(before: ReleaseBasis | null, now: ReleaseBasis): string {
  if (!before) {
    return 'basis unknown';
  }
  const added = now.prs.filter((pr) => !before.prs.includes(pr)).length;
  return added === 0 ? 'no new merged PRs' : `+${added} merged PR${added === 1 ? '' : 's'}`;
}

export function checkpointFileName(releaseId: string): string {
  return `${releaseId.replace(/[^\w.@-]/g, '_')}.json`;
}

function isSavedCheckpoint(value: unknown): value is SavedCheckpoint {
  return isRecord(value) && typeof value.releaseId === 'string' && isRecord(value.checkpoint) && Array.isArray(value.checkpoint.completedNodeIds);
}

/**
 * The crew: one Omega workflow per release (`ship-night-release`), eight tool steps backed by the
 * agents. The ledger is the source of truth for what is done; Omega's checkpoints say where the
 * workflow stopped, and are persisted atomically before the next superstep runs.
 */
export class Crew {
  readonly workflow: AgentWorkflow;
  private readonly runner: AgentWorkflowRunner;
  private readonly now: () => Date;
  private readonly worker: CodeWorker;
  /** The release the current cycle works on, once Scout (or the ledger) has named it. */
  private currentReleaseId: string | null = null;
  private currentStep: StepName | null = null;

  constructor(
    private readonly config: CrewConfig,
    private readonly ports: CrewPorts,
  ) {
    this.now = ports.now ?? (() => new Date());
    this.worker = { run: (task) => this.runTirion(task) };
    const tools = new ToolRegistry();
    for (const step of RELEASE_STEPS) {
      tools.register(this.toolFor(step));
    }
    this.workflow = this.defineReleaseWorkflow();
    this.runner = new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ tools, providers: new ProviderRegistry() }),
      agents: [],
      // Re-entered steps rely on the ledger and the remote checks, not on Omega's tool journal.
      journal: false,
      onEvent: (event) => this.onWorkflowEvent(event),
    });
  }

  get checkpointDir(): string {
    return join(this.config.stateDir, 'checkpoints');
  }

  checkpointPath(releaseId: string): string {
    return join(this.checkpointDir, checkpointFileName(releaseId));
  }

  readCheckpoint(releaseId: string): SavedCheckpoint | null {
    const path = this.checkpointPath(releaseId);
    if (!existsSync(path)) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
      return isSavedCheckpoint(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  /** One cycle: resume the active release, or ask Scout for a new one. */
  async runCycle(): Promise<CycleResult> {
    const active = this.ports.ledger.getActiveRelease(this.config.repo);
    this.currentReleaseId = active?.releaseId ?? null;
    let output: AgentWorkflowRunOutput;
    if (active) {
      this.logResume(active);
      const saved = this.readCheckpoint(active.releaseId);
      output = saved
        ? await this.runner.resume(this.workflow, { input: saved.checkpoint.state.input ?? this.freshInput() }, { checkpoint: saved.checkpoint })
        : await this.runner.run(this.workflow, { input: this.freshInput() });
    } else {
      output = await this.runner.run(this.workflow, { input: this.freshInput() });
    }
    return this.finishCycle(output);
  }

  private freshInput(): JsonValue {
    const stamp = this.now().toISOString().replace(/[:.]/g, '-');
    return { repo: this.config.repo, runId: `run-${stamp}` };
  }

  private logResume(release: Release): void {
    const next = this.ports.ledger.firstUnfinishedStep(release.releaseId);
    const where = next ? `step ${next.stepNo} of ${TOTAL_STEPS} (${next.step})` : `step ${TOTAL_STEPS} of ${TOTAL_STEPS} (done)`;
    this.ports.logger.log({ agent: 'system', message: `resumed v${release.version} at ${where}`, releaseId: release.releaseId, stepNo: next?.stepNo });
  }

  private async finishCycle(output: AgentWorkflowRunOutput): Promise<CycleResult> {
    const release = this.currentReleaseId ? this.ports.ledger.getRelease(this.currentReleaseId) : undefined;
    if (output.status === 'succeeded') {
      if (!release) {
        const reason = isRecord(output.output) && typeof output.output.reason === 'string' ? output.output.reason : 'nothing to release';
        return { status: 'nothing', reason };
      }
      return { status: release.status === 'refused' ? 'refused' : 'shipped', version: release.version };
    }
    const failed = [...output.steps].reverse().find((step) => step.status === 'failed');
    const error = failed?.error ?? `workflow ${output.status}`;
    if (release?.status === 'refused') {
      // A refusal mid-release (scope breach, tag conflict) still belongs in the morning brief.
      this.writeBrief();
      return { status: 'refused', version: release.version };
    }
    return { status: 'failed', version: release?.version, step: failed?.nodeId.replace('_', '.'), error: error.replace(REFUSED_PREFIX, '') };
  }

  // --- workflow -------------------------------------------------------------------------------

  private defineReleaseWorkflow(): AgentWorkflow {
    const retry = this.config.networkRetry ?? DEFAULT_RETRY;
    const networkRetry = {
      maxAttempts: retry.maxAttempts,
      backoffMs: retry.backoffMs,
      retryOn: (error: unknown) => !errorMessage(error).startsWith(REFUSED_PREFIX),
    };
    const network = new Set<StepName>(['scout.plan', 'drafter.branch', 'drafter.push', 'shipper.open_pr', 'prover.verify', 'shipper.merge_tag_release']);
    const steps = RELEASE_STEPS.map((step) =>
      toolStep(nodeIdOf(step), nodeIdOf(step), {
        label: `${stepNo(step)} of ${TOTAL_STEPS} ${step}`,
        arguments: { runId: '{{input.runId}}' },
        ...(network.has(step) ? { retry: networkRetry } : {}),
      }),
    );
    return defineWorkflow({
      id: WORKFLOW_ID,
      name: 'Ship Night release',
      description: 'Scout -> Drafter -> Shipper (open PR) -> Prover (+ Tirion repairs) -> Shipper (merge, tag, release, brief)',
      steps: [inputStep(), ...steps, outputStep('final', { inputFrom: `nodes.${nodeIdOf('shipper.brief')}.content` })],
    }).workflow;
  }

  /** Persists every checkpoint before the runner starts the next superstep (the handler is awaited). */
  private onWorkflowEvent(event: AgentWorkflowStreamEvent): void {
    if (event.kind !== 'workflow.checkpointed' || !event.checkpoint || !this.currentReleaseId) {
      return;
    }
    const release = this.ports.ledger.getRelease(this.currentReleaseId);
    if (!release) {
      return;
    }
    const saved: SavedCheckpoint = {
      releaseId: release.releaseId,
      version: release.version,
      workflowId: event.workflowId,
      workflowRunId: event.workflowRunId,
      savedAt: this.now().toISOString(),
      checkpoint: event.checkpoint,
    };
    writeJsonAtomic(this.checkpointPath(release.releaseId), saved);
    mkdirSync(this.config.stateDir, { recursive: true });
    appendFileSync(join(this.config.stateDir, 'checkpoints.jsonl'), `${JSON.stringify(saved)}\n`);
  }

  private toolFor(step: StepName) {
    return tool({
      name: nodeIdOf(step),
      description: `Ship Night step ${stepNo(step)} of ${TOTAL_STEPS}: ${step}`,
      inputSchema: { runId: 'string' },
      execute: (input: { runId: string }) => this.executeStep(step, input.runId),
    });
  }

  private async executeStep(step: StepName, runId: string): Promise<JsonValue> {
    const run: RunContext = { runsDir: this.config.runsDir, runId };
    if (step === 'scout.plan') {
      return this.scoutStep(run);
    }
    if (!this.currentReleaseId) {
      return { skipped: 'nothing to release' };
    }
    return this.runStep(step, () => this.stepWork(step, run));
  }

  private stepWork(step: Exclude<StepName, 'scout.plan'>, run: RunContext): Promise<StepOutcome> {
    switch (step) {
      case 'drafter.branch':
        return this.branchStep(run);
      case 'drafter.changelog':
        return this.changelogStep(run);
      case 'drafter.push':
        return this.pushStep(run);
      case 'shipper.open_pr':
        return this.openPrStep(run);
      case 'prover.verify':
        return this.verifyStep(run);
      case 'shipper.merge_tag_release':
        return this.shipStep(run);
      case 'shipper.brief':
        return this.briefStep();
    }
  }

  /**
   * The ledger around one step: skip it if done, mark it running, run it, record its detail.
   * A refusal marks the release refused and fails the workflow without retries.
   */
  private async runStep(step: StepName, work: () => Promise<StepOutcome>, announce = true): Promise<JsonValue> {
    const { ledger, logger } = this.ports;
    const release = this.requireRelease();
    const base = { agent: agentOf(step), step, stepNo: stepNo(step), releaseId: release.releaseId };
    const recorded = ledger.getSteps(release.releaseId).find((candidate) => candidate.step === step);
    if (recorded?.status === 'done') {
      logger.log({ ...base, status: 'done', message: `${stepNo(step)} of ${TOTAL_STEPS} already done, skipped` });
      return toJson(recorded.detail);
    }
    if (release.status === 'refused') {
      throw new Error(`${REFUSED_PREFIX}v${release.version} was refused earlier`);
    }
    const attempt = ledger.beginStep(release.releaseId, step, stepNo(step));
    if (announce) {
      logger.log({ ...base, status: 'running', message: `${stepNo(step)} of ${TOTAL_STEPS} started${attempt > 1 ? ` (attempt ${attempt})` : ''}` });
    }
    const started = Date.now();
    this.currentStep = step;
    try {
      const { detail, summary } = await work();
      ledger.completeStep(release.releaseId, step, detail);
      logger.log({ ...base, status: 'done', durationMs: Date.now() - started, detail, message: `${stepNo(step)} of ${TOTAL_STEPS} done: ${summary}` });
      return toJson(detail);
    } catch (error) {
      const message = errorMessage(error);
      const durationMs = Date.now() - started;
      if (error instanceof RefusedError) {
        ledger.refuseStep(release.releaseId, step, { reason: message });
        logger.log({ ...base, status: 'refused', durationMs, detail: { reason: message }, message: `${stepNo(step)} of ${TOTAL_STEPS} refused: ${message}` });
        throw new Error(`${REFUSED_PREFIX}${message}`, { cause: error });
      }
      ledger.failStep(release.releaseId, step, { error: message });
      logger.log({ ...base, status: 'failed', durationMs, detail: { error: message }, message: `${stepNo(step)} of ${TOTAL_STEPS} failed: ${message}` });
      throw error;
    } finally {
      this.currentStep = null;
    }
  }

  private requireRelease(): Release {
    const release = this.currentReleaseId ? this.ports.ledger.getRelease(this.currentReleaseId) : undefined;
    if (!release) {
      throw new Error('No release in progress');
    }
    return release;
  }

  private detail<T>(step: StepName): T {
    const recorded = this.ports.ledger.getSteps(this.requireRelease().releaseId).find((candidate) => candidate.step === step);
    if (recorded?.status !== 'done' || recorded.detail === null) {
      throw new Error(`${step} has no recorded output yet`);
    }
    return recorded.detail as T;
  }

  /** Tirion runs go through here so each one lands in the logs with its session, cost and tokens. */
  private async runTirion(task: CodeTask): Promise<CodeResult> {
    const step = this.currentStep ?? undefined;
    const started = Date.now();
    const result = await this.ports.worker.run(task);
    this.ports.logger.log({
      agent: 'tirion',
      step,
      stepNo: step ? stepNo(step) : undefined,
      releaseId: this.currentReleaseId ?? undefined,
      status: result.ok ? 'done' : 'failed',
      durationMs: Date.now() - started,
      detail: { ...result, allowedFiles: task.allowedFiles },
      message: `${result.ok ? 'finished' : 'failed'}${result.sessionId ? ` (session ${result.sessionId})` : ''}: ${result.summary.split('\n')[0]?.slice(0, 160) ?? ''}`,
    });
    return result;
  }

  // --- the eight steps ------------------------------------------------------------------------

  private async scoutStep(run: RunContext): Promise<JsonValue> {
    const { ledger, logger } = this.ports;
    if (this.currentReleaseId) {
      return this.runStep('scout.plan', async () => {
        const plan = await this.runScout(run);
        const release = this.requireRelease();
        if (plan.nextVersion === release.version) {
          ledger.upsertRelease({ repo: release.repo, version: release.version, baseTag: plan.baseTag ?? '', basis: await this.basisOf(plan) });
          await this.supersedeOlderRefusals(release.version);
        }
        return { detail: plan, summary: plan.reason };
      });
    }
    logger.log({ agent: 'scout', step: 'scout.plan', stepNo: 1, status: 'running', message: `1 of ${TOTAL_STEPS} started` });
    const plan = await this.runScout(run);
    const version = plan.nextVersion;
    if (version === null) {
      logger.log({ agent: 'scout', status: 'done', detail: plan, message: 'nothing to release' });
      return { release: false, reason: plan.reason };
    }
    const basis = await this.basisOf(plan);
    const existing = ledger.getRelease(releaseIdFor(this.config.repo, version));
    if (existing && existing.status !== 'active') {
      // A shipped release is never re-opened (its tag exists); a refused one only once main has moved.
      if (existing.status === 'shipped' || !hasMoved(existing.basis, basis)) {
        const reason = `v${version} is already ${existing.status}; waiting for new merges`;
        logger.log({ agent: 'scout', status: 'done', releaseId: existing.releaseId, message: reason });
        return { release: false, reason };
      }
      this.reopen(existing, basis);
    } else {
      const release = ledger.upsertRelease({ repo: this.config.repo, version, baseTag: plan.baseTag ?? '', basis });
      this.currentReleaseId = release.releaseId;
    }
    return this.runStep(
      'scout.plan',
      async () => {
        await this.supersedeOlderRefusals(version);
        return { detail: plan, summary: plan.reason };
      },
      false,
    );
  }

  private runScout(run: RunContext): Promise<Plan> {
    return scout({
      ...this.ports,
      repoDir: this.config.repoDir,
      baseBranch: this.config.baseBranch,
      run,
      releasePrNumbers: this.recordedReleasePrs(),
    });
  }

  /** Every release PR the ledger records for this repository: the crew's own, never release content. */
  private recordedReleasePrs(): Set<number> {
    const { ledger } = this.ports;
    const numbers = ledger.listReleases(this.config.repo).flatMap((release) => {
      const effect = findEffect(ledger, { repo: this.config.repo, version: release.version, type: EFFECT.releasePr });
      return effect ? [Number(effect.externalId)] : [];
    });
    return new Set(numbers);
  }

  /** Main's head (as fetched by Scout) and the merged PRs the plan covers. */
  private async basisOf(plan: Plan): Promise<ReleaseBasis> {
    const headSha = await this.ports.git.revParse(this.config.repoDir, `origin/${this.config.baseBranch ?? 'main'}`);
    return { headSha, prs: plan.prs.map((pr) => pr.number) };
  }

  /**
   * Makes a refused release active again on the new basis: its checkpoint is dropped first (so a
   * kill right after cannot resume a finished workflow), then every step goes back to pending.
   */
  private reopen(release: Release, basis: ReleaseBasis): void {
    rmSync(this.checkpointPath(release.releaseId), { force: true });
    const reopened = this.ports.ledger.reopenRelease(release.releaseId, basis);
    this.currentReleaseId = reopened.releaseId;
    this.ports.logger.log({
      agent: 'scout',
      step: 'scout.plan',
      stepNo: 1,
      releaseId: reopened.releaseId,
      status: 'running',
      detail: { before: release.basis, after: basis },
      message: `re-opening v${release.version}: ${release.status} at ${sha7(release.basis?.headSha)}, main is now ${sha7(basis.headSha)} (${describeNewMerges(release.basis, basis)})`,
    });
  }

  /**
   * Closes the still-open release PRs of refused releases that `version` supersedes, each with a
   * comment naming the new release. Idempotent (an effect per old release); old releases stay refused.
   */
  private async supersedeOlderRefusals(version: string): Promise<void> {
    const { ledger, github, logger } = this.ports;
    const older = ledger.listReleases(this.config.repo).filter((release) => release.status === 'refused' && release.version !== version);
    for (const old of older) {
      const pr = findEffect(ledger, { repo: this.config.repo, version: old.version, type: EFFECT.releasePr });
      if (!pr) {
        continue;
      }
      const prNumber = Number(pr.externalId);
      const comment = `Superseded by v${version}: new merges into ${this.config.baseBranch ?? 'main'} changed the next release from v${old.version} to v${version}. Ship Night is closing this PR; the v${version} release PR replaces it.`;
      const { source } = await ensureSuperseded({ ledger, github, repo: this.config.repo, version: old.version }, prNumber, comment);
      if (source !== 'ledger') {
        logger.log({ agent: 'shipper', step: 'scout.plan', releaseId: old.releaseId, status: 'done', message: `closed PR #${prNumber} of refused v${old.version}: superseded by v${version}` });
      }
    }
  }

  private drafterDeps(run: RunContext): DrafterDeps {
    return {
      git: this.ports.git,
      worker: this.worker,
      ledger: this.ports.ledger,
      repo: this.config.repo,
      repoDir: this.config.repoDir,
      worktreesDir: this.config.worktreesDir,
      run,
      baseBranch: this.config.baseBranch,
    };
  }

  private shipperDeps(run: RunContext): ShipperDeps {
    return {
      github: this.ports.github,
      ledger: this.ports.ledger,
      repo: this.config.repo,
      run,
      baseBranch: this.config.baseBranch,
      warn: (message) => this.ports.logger.log({ agent: 'shipper', status: 'warning', releaseId: this.currentReleaseId ?? undefined, message }),
    };
  }

  private version(): string {
    return this.requireRelease().version;
  }

  /** A re-opened release rebuilds its branch from main and force-updates the crew's own remote branch. */
  private rebuild(): boolean {
    return this.requireRelease().reopenedAt !== null;
  }

  private async branchStep(run: RunContext): Promise<StepOutcome> {
    const checkout = await prepareBranch(this.drafterDeps(run), this.version(), { rebuild: this.rebuild() });
    return { detail: checkout, summary: `${checkout.branch} at ${checkout.worktree}` };
  }

  private async changelogStep(run: RunContext): Promise<StepOutcome> {
    const plan = this.detail<Plan>('scout.plan');
    const checkout = this.detail<BranchCheckout>('drafter.branch');
    const written = await writeChangelog(this.drafterDeps(run), plan, this.version(), checkout.worktree);
    const how = written.tirion ? `Tirion wrote it${written.tirion.sessionId ? ` (session ${written.tirion.sessionId})` : ''}` : 'already in the worktree, Tirion skipped';
    return { detail: written, summary: `changelog and bump committed as ${written.commitSha.slice(0, 12)}; ${how}` };
  }

  private async pushStep(run: RunContext): Promise<StepOutcome> {
    const checkout = this.detail<BranchCheckout>('drafter.branch');
    const written = this.detail<{ commitSha: string; tirion: TirionRun | null }>('drafter.changelog');
    const version = this.version();
    await pushBranch(this.drafterDeps(run), version, checkout, written.commitSha, { rebuild: this.rebuild() });
    const draft: Draft = { version, ...checkout, commitSha: written.commitSha, tirion: written.tirion };
    writeArtifact(run, 'draft.json', draft);
    return { detail: draft, summary: `pushed ${draft.branch} at ${draft.commitSha.slice(0, 12)}` };
  }

  private async openPrStep(run: RunContext): Promise<StepOutcome> {
    const opened = await openReleasePr(this.shipperDeps(run), this.detail<Plan>('scout.plan'), this.detail<Draft>('drafter.push'));
    return { detail: opened, summary: `release PR #${opened.number} ${opened.url}` };
  }

  private async verifyStep(run: RunContext): Promise<StepOutcome> {
    const draft = this.detail<Draft>('drafter.push');
    const pr = this.detail<OpenedPr>('shipper.open_pr');
    const { git } = this.ports;
    // A kill between a repair commit and its push leaves the branch behind the worktree: catch up (never forced).
    const head = await git.headSha(draft.worktree);
    if ((await git.remoteBranchSha(draft.worktree, draft.branch)) !== head) {
      await git.push(draft.worktree, draft.branch);
    }
    const release = this.requireRelease();
    const attempt = this.ports.ledger.getSteps(release.releaseId).find((step) => step.step === 'prover.verify')?.attempt ?? 1;
    const proof: Proof = await prover(
      {
        sonar: this.ports.sonar,
        git,
        worker: this.worker,
        projectKey: this.config.sonarProjectKey,
        run,
        runTests: this.ports.runTests,
        testCommand: this.config.testCommand,
        analysisTimeoutMs: this.config.analysisTimeoutMs,
        pollMs: this.config.pollMs,
        // A resumed attempt (e.g. after SonarQube missed the push) may re-trigger the analysis once.
        ...(attempt > 1 ? { nudge: { ledger: this.ports.ledger, repo: this.config.repo, releaseAttempt: release.reopenedAt ?? 'first' } } : {}),
      },
      { draft, prNumber: pr.number },
    );
    const nudged = proof.nudge ? `; re-triggered SonarQube with ${proof.nudge.commitSha.slice(0, 12)}` : '';
    return { detail: proof, summary: `${proof.verdict}: ${proof.reason}${nudged}` };
  }

  private async shipStep(run: RunContext): Promise<StepOutcome> {
    const outcome: ShipOutcome = await shipRelease(this.shipperDeps(run), {
      plan: this.detail<Plan>('scout.plan'),
      proof: this.detail<Proof>('prover.verify'),
      prNumber: this.detail<OpenedPr>('shipper.open_pr').number,
    });
    const summary = outcome.verdict === 'shipped' ? `merged, tagged ${outcome.tag}, draft release ${outcome.releaseUrl}` : `refused, PR #${outcome.prNumber} left open: ${outcome.reason}`;
    return { detail: outcome, summary };
  }

  private async briefStep(): Promise<StepOutcome> {
    const release = this.requireRelease();
    const outcome = this.detail<ShipOutcome>('shipper.merge_tag_release');
    const status: ReleaseStatus = outcome.verdict === 'shipped' ? 'shipped' : 'refused';
    // Written with the final status first, so a kill before the status write only means writing it again.
    const markdown = this.writeBrief({ releaseId: release.releaseId, status });
    this.ports.ledger.setReleaseStatus(release.releaseId, status);
    const delivery = await this.deliverBrief(release, markdown);
    const delivered = delivery ? `; ${delivery}` : '';
    return {
      detail: { path: this.config.briefPath, status, ...(delivery ? { delivery } : {}) },
      summary: `v${release.version} ${status}; morning brief at ${this.config.briefPath}${delivered}`,
    };
  }

  /** POSTs the brief to MORNING_WEBHOOK_URL once per release; never throws, never logs the URL. */
  private async deliverBrief(release: Release, markdown: string): Promise<string | undefined> {
    const fetchImpl = this.ports.fetch ?? (globalThis.fetch as FetchLike);
    const base = { agent: 'shipper', step: 'shipper.brief', stepNo: stepNo('shipper.brief'), releaseId: release.releaseId };
    try {
      return await deliverBriefOnce({
        ledger: this.ports.ledger,
        repo: this.config.repo,
        version: release.version,
        url: this.config.morningWebhookUrl,
        markdown,
        fetch: fetchImpl,
        retryDelayMs: this.ports.deliveryRetryDelayMs,
        log: (message, warning) => this.ports.logger.log({ ...base, message, ...(warning ? { status: 'warning' } : {}) }),
      });
    } catch (error) {
      // Only the class: a message could carry the URL.
      const outcome = `brief delivery failed: ${error instanceof Error ? error.name : 'error'}`;
      this.ports.logger.log({ ...base, status: 'warning', message: `${outcome}; the release is not affected` });
      return outcome;
    }
  }

  private writeBrief(override?: { releaseId: string; status: ReleaseStatus }): string {
    const data = loadBriefData({
      ledger: this.ports.ledger,
      repo: this.config.repo,
      jsonlPath: join(this.config.runsDir, JSON_LOG_FILE),
      now: this.now(),
    });
    if (override) {
      const version = this.ports.ledger.getRelease(override.releaseId)?.version;
      data.releases = data.releases.map((release) => (release.version === version ? { ...release, status: override.status, currentStep: undefined } : release));
    }
    return writeMorningBrief(this.config.briefPath, data);
  }
}
