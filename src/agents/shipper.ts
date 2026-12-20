import type { ChangeLevel } from '../classification.js';
import type { GitHubPort } from '../github/client.js';
import { ensureMerged, ensureRefusalNotice, ensureReleasePr } from '../github/prs.js';
import { ensureDraftRelease } from '../github/releases.js';
import { ensureTag } from '../github/tags.js';
import type { EffectContext } from '../github/context.js';
import type { Ledger } from '../ledger/store.js';
import { writeArtifact, type RunContext } from './artifacts.js';
import type { Draft } from './drafter.js';
import type { Proof } from './prover.js';
import { describeEvidence, type Plan, type PlanPr } from './scout.js';

export interface ShipperDeps {
  github: GitHubPort;
  ledger: Ledger;
  /** `owner/name` of the target. */
  repo: string;
  run: RunContext;
  baseBranch?: string;
  /** Reports a surprise worth a human's attention, such as a release PR closed by hand. */
  warn?: (message: string) => void;
}

export interface OpenedPr {
  number: number;
  url: string;
}

export type ShipOutcome =
  | { verdict: 'shipped'; prNumber: number; mergeSha: string; tag: string; releaseUrl: string }
  | { verdict: 'refused'; prNumber: number; reason: string };

const SECTIONS: readonly [ChangeLevel, string][] = [
  ['breaking', '### ⚠️ Breaking Changes'],
  ['feature', '### 🚀 Enhancements'],
  ['fix', '### 🩹 Fixes'],
  ['chore', '### 🏡 Chore'],
];

function noteLine(pr: PlanPr): string {
  const evidence = pr.apiDiff.classification === 'none' ? '' : `: ${describeEvidence(pr.apiDiff)}`;
  const overruled = pr.disagreement ? ` Labelled ${pr.label}; the API says ${pr.evidence}.` : '';
  return `- ${pr.title} ([#${pr.number}](${pr.url}))${evidence}.${overruled}`;
}

/** Release notes from the plan: one group per change level, API evidence and overruled labels called out. */
export function buildReleaseNotes(plan: Plan): string {
  const groups = SECTIONS.flatMap(([level, heading]) => {
    const prs = plan.prs.filter((pr) => pr.final === level);
    return prs.length > 0 ? ['', heading, '', ...prs.map(noteLine)] : [];
  });
  const since = plan.baseTag ? `Changes since ${plan.baseTag}.` : 'First release.';
  return [`${since} The version comes from the public API diff, not from PR titles.`, ...groups].join('\n');
}

function versionOf(plan: Plan): string {
  if (plan.nextVersion === null) {
    throw new Error('The plan has no next version: nothing to ship');
  }
  return plan.nextVersion;
}

function effectContext(deps: ShipperDeps, version: string): EffectContext {
  return { ledger: deps.ledger, github: deps.github, repo: deps.repo, version, ...(deps.warn ? { warn: deps.warn } : {}) };
}

/** Step 5: opens the release PR as a draft (so SonarQube analyses it) or reuses the one already open. */
export async function openReleasePr(deps: ShipperDeps, plan: Plan, draft: Draft): Promise<OpenedPr> {
  const version = versionOf(plan);
  const { value: number } = await ensureReleasePr(effectContext(deps, version), {
    head: draft.branch,
    base: deps.baseBranch ?? 'main',
    title: `chore(release): v${version}`,
    body: `${buildReleaseNotes(plan)}\n\n---\nOpened by Ship Night as a draft. It merges only after the SonarQube quality gate and the tests pass.`,
  });
  const opened: OpenedPr = { number, url: (await deps.github.getPr(number)).url };
  writeArtifact(deps.run, 'pr.json', opened);
  return opened;
}

export interface ShipInput {
  plan: Plan;
  proof: Proof;
  prNumber: number;
}

async function ship(ctx: EffectContext, input: ShipInput, version: string): Promise<ShipOutcome> {
  const tag = `v${version}`;
  const { value: mergeSha } = await ensureMerged(ctx, input.prNumber, input.proof.headSha);
  await ensureTag(ctx, tag, mergeSha);
  const { value: releaseUrl } = await ensureDraftRelease(ctx, {
    tag,
    name: tag,
    body: buildReleaseNotes(input.plan),
    targetSha: mergeSha,
  });
  return { verdict: 'shipped', prNumber: input.prNumber, mergeSha, tag, releaseUrl };
}

export function refusalComment(proof: Proof): string {
  return [
    `Ship Night refused to merge this release: ${proof.reason}.`,
    '',
    `Quality gate: ${proof.gate.status}. New issues: ${proof.issuesAfter.length}. Tests: ${proof.tests?.ok ? 'pass' : 'fail or not run'}. Repair rounds: ${proof.rounds.length}.`,
    '',
    'The PR stays open for a human.',
  ].join('\n');
}

/**
 * Step 7: after a passing proof, merge, tag the merge commit and create the draft release; after
 * a refusal, label the PR and explain. Every effect is idempotent. Writes `ship.json`.
 */
export async function shipRelease(deps: ShipperDeps, input: ShipInput): Promise<ShipOutcome> {
  const version = versionOf(input.plan);
  const ctx = effectContext(deps, version);
  let outcome: ShipOutcome;
  if (input.proof.verdict === 'pass') {
    outcome = await ship(ctx, input, version);
  } else {
    await ensureRefusalNotice(ctx, input.prNumber, refusalComment(input.proof));
    outcome = { verdict: 'refused', prNumber: input.prNumber, reason: input.proof.reason };
  }
  writeArtifact(deps.run, 'ship.json', outcome);
  return outcome;
}
