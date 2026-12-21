import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { checkChanges, decideByText } from '../api-diff/check.js';
import { classifyPr, compareApi, withChanges, type ApiDiff } from '../api-diff/compare.js';
import { DEFAULT_ENTRY, extractApi, type ApiEntry } from '../api-diff/extract.js';
import { strongestLevel, type ChangeLevel } from '../classification.js';
import type { GitHubPort, MergedPr, Tag } from '../github/client.js';
import type { Git } from '../git/repo.js';
import { formatSemver, nextVersion, parseSemver } from '../semver.js';
import { writeArtifact, type RunContext } from './artifacts.js';

/** The API evidence for one PR, by export name. */
export interface ApiDiffSummary {
  classification: ApiDiff['classification'];
  removed: string[];
  added: string[];
  changed: {
    name: string;
    compatible: boolean;
    /** Whether the type checker or the signature-text rule decided `compatible`. */
    decidedBy: 'checker' | 'text';
    reason?: string;
    before: string;
    after: string;
  }[];
}

export interface PlanPr {
  number: number;
  title: string;
  url: string;
  /** What the title (or a BREAKING CHANGE body) claims. */
  label: ChangeLevel;
  /** What the public API diff shows. */
  evidence: ChangeLevel;
  final: ChangeLevel;
  disagreement: boolean;
  /** The two commits the API was compared at. */
  beforeSha: string;
  afterSha: string;
  apiDiff: ApiDiffSummary;
}

export interface Disagreement {
  number: number;
  title: string;
  label: ChangeLevel;
  evidence: ChangeLevel;
  explanation: string;
}

export interface Plan {
  baseTag: string | null;
  currentVersion: string;
  /** Null when nothing worth releasing was merged. */
  nextVersion: string | null;
  prs: PlanPr[];
  disagreements: Disagreement[];
  /** The crew's own release PRs merged since the tag, left out of `prs` (and so of the changelog). */
  excludedReleasePrs?: number[];
  /**
   * PRs merged after the tag's date whose merge commit is not in `baseTag..main`, e.g. PRs of a
   * history since rewound (GitHub keeps them as merged), left out of `prs`.
   */
  notOnMainPrs?: number[];
  reason: string;
}

export interface ScoutDeps {
  github: GitHubPort;
  git: Git;
  /** The local clone of the target. */
  repoDir: string;
  /** The branch releases are cut from; default `main`. */
  baseBranch?: string;
  apiEntry?: string;
  run: RunContext;
  /** Release PRs the ledger records as the crew's own (effect `release_pr`). */
  releasePrNumbers?: ReadonlySet<number>;
}

const EPOCH = new Date(0).toISOString();
/** The crew's release branches: `release/vX.Y.Z`, optionally with a pre-release or build suffix. */
const RELEASE_BRANCH = /^release\/v\d+\.\d+\.\d+(?:[-+][\w.]+)?$/;

/** Whether a merged PR is one of the crew's own release PRs, which never belong in a release. */
export function isCrewReleasePr(pr: MergedPr, recorded: ReadonlySet<number> = new Set()): boolean {
  return recorded.has(pr.number) || RELEASE_BRANCH.test(pr.head);
}

function summarize(diff: ApiDiff): ApiDiffSummary {
  return {
    classification: diff.classification,
    removed: diff.removed.map((entry) => entry.name),
    added: diff.added.map((entry) => entry.name),
    changed: diff.changed.map((change) => ({
      name: change.name,
      compatible: change.compatible,
      decidedBy: change.decidedBy,
      ...(change.reason === undefined ? {} : { reason: change.reason }),
      before: change.before.signature,
      after: change.after.signature,
    })),
  };
}

/** Human words for what the API diff found, e.g. "removes `a`, changes `b`". */
export function describeEvidence(diff: ApiDiffSummary): string {
  const code = (names: readonly string[]): string => names.map((name) => `\`${name}\``).join(', ');
  const parts = [
    diff.removed.length > 0 ? `removes ${code(diff.removed)}` : '',
    diff.changed.length > 0 ? `changes ${code(diff.changed.map((change) => change.name))}` : '',
    diff.added.length > 0 ? `adds ${code(diff.added)}` : '',
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : 'no public API change';
}

/** Reads the public API at commits, checking each commit out at most once. */
class ApiReader {
  private readonly cache = new Map<string, Promise<ApiEntry[]>>();

  constructor(private readonly deps: ScoutDeps) {}

  at(sha: string): Promise<ApiEntry[]> {
    const cached = this.cache.get(sha);
    if (cached) {
      return cached;
    }
    const entry = this.deps.apiEntry ?? DEFAULT_ENTRY;
    const reading = this.deps.git.withDetachedWorktree(this.deps.repoDir, sha, (path) =>
      existsSync(join(path, entry)) ? extractApi(path, entry) : [],
    );
    this.cache.set(sha, reading);
    return reading;
  }
}

/**
 * The API before a PR is its merge commit's first parent (main just before it landed). The
 * PR's recorded base sha can be older, which would pin other PRs' changes on this one.
 */
async function beforeShaOf(deps: ScoutDeps, pr: MergedPr): Promise<string> {
  return (await deps.git.revParse(deps.repoDir, `${pr.mergeCommitSha}^1`)) ?? pr.baseSha;
}

/**
 * The checker pass, run only when the text diff reports changed entries: both commits are checked
 * out side by side and one program decides every changed name (see `api-diff/check.ts`).
 */
async function checkDiff(deps: ScoutDeps, beforeSha: string, afterSha: string, diff: ApiDiff): Promise<ApiDiff> {
  const entry = deps.apiEntry ?? DEFAULT_ENTRY;
  try {
    const changed = await deps.git.withDetachedWorktree(deps.repoDir, beforeSha, (beforeDir) =>
      deps.git.withDetachedWorktree(deps.repoDir, afterSha, (afterDir) =>
        checkChanges({ beforeDir, afterDir, entry, changes: diff.changed }),
      ),
    );
    return withChanges(diff, changed);
  } catch (error) {
    const reason = `checker pass failed: ${error instanceof Error ? error.message : String(error)}`;
    return withChanges(diff, diff.changed.map((change) => decideByText(change, reason)));
  }
}

async function examinePr(deps: ScoutDeps, api: ApiReader, pr: MergedPr): Promise<PlanPr> {
  const beforeSha = await beforeShaOf(deps, pr);
  const textDiff = compareApi(await api.at(beforeSha), await api.at(pr.mergeCommitSha));
  const diff = textDiff.changed.length > 0 ? await checkDiff(deps, beforeSha, pr.mergeCommitSha, textDiff) : textDiff;
  const classification = classifyPr({ title: pr.title, body: pr.body, apiDiff: diff });
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    ...classification,
    beforeSha,
    afterSha: pr.mergeCommitSha,
    apiDiff: summarize(diff),
  };
}

function toDisagreement(pr: PlanPr): Disagreement {
  return {
    number: pr.number,
    title: pr.title,
    label: pr.label,
    evidence: pr.evidence,
    explanation: `labelled ${pr.label}, but the code ${describeEvidence(pr.apiDiff)}: ${pr.evidence}`,
  };
}

/**
 * Whether a PR's merge commit is in `tagSha..main` of the local clone. Listing by merge date is
 * only a pre-filter: after a rewind, GitHub still lists PRs merged into the old history.
 */
async function isOnMainSinceTag(deps: ScoutDeps, pr: MergedPr, tagSha: string | null): Promise<boolean> {
  const main = `origin/${deps.baseBranch ?? 'main'}`;
  if (!(await deps.git.isAncestor(deps.repoDir, pr.mergeCommitSha, main))) {
    return false;
  }
  return tagSha === null || !(await deps.git.isAncestor(deps.repoDir, pr.mergeCommitSha, tagSha));
}

function explainPlan(plan: Omit<Plan, 'reason'>): string {
  const count = plan.excludedReleasePrs?.length ?? 0;
  const dropped = plan.notOnMainPrs?.length ?? 0;
  const excluded =
    (count > 0 ? `; ${count} crew release PR(s) excluded (${plan.excludedReleasePrs?.map((pr) => `#${pr}`).join(', ')})` : '') +
    (dropped > 0 ? `; ${dropped} PR(s) not on main dropped` : '');
  if (plan.prs.length === 0) {
    return `nothing merged since ${plan.baseTag ?? 'the beginning'}${excluded}`;
  }
  if (plan.nextVersion === null) {
    return `${plan.prs.length} PR(s) since ${plan.baseTag ?? 'the beginning'}, all chores: nothing to release${excluded}`;
  }
  const strongest = strongestLevel(plan.prs.map((pr) => pr.final));
  const drivers = plan.prs.filter((pr) => pr.final === strongest).map((pr) => `#${pr.number}`);
  const overruled = plan.disagreements.length > 0 ? `; ${plan.disagreements.length} label(s) overruled by API evidence` : '';
  return `${plan.currentVersion} -> ${plan.nextVersion}: ${strongest} from ${drivers.join(', ')}${overruled}${excluded}`;
}

function currentVersionOf(tag: Tag | null): string {
  return tag ? formatSemver(parseSemver(tag.name)) : '0.0.0';
}

/** Builds the release plan from API evidence and writes `plan.json`. Side effects: none remote. */
export async function scout(deps: ScoutDeps): Promise<Plan> {
  await deps.git.fetch(deps.repoDir);
  const tag = await deps.github.getLatestTag();
  const merged = await deps.github.listMergedPrsSince(tag ? { sha: tag.sha } : { date: EPOCH });
  const excludedReleasePrs = merged.filter((pr) => isCrewReleasePr(pr, deps.releasePrNumbers)).map((pr) => pr.number);
  const notOnMainPrs: number[] = [];
  const onMain: MergedPr[] = [];
  for (const pr of merged.filter((candidate) => !excludedReleasePrs.includes(candidate.number))) {
    if (await isOnMainSinceTag(deps, pr, tag?.sha ?? null)) {
      onMain.push(pr);
    } else {
      notOnMainPrs.push(pr.number);
    }
  }
  const api = new ApiReader(deps);
  const prs: PlanPr[] = [];
  for (const pr of onMain) {
    prs.push(await examinePr(deps, api, pr));
  }
  const currentVersion = currentVersionOf(tag);
  const draft = {
    baseTag: tag?.name ?? null,
    currentVersion,
    nextVersion: nextVersion(currentVersion, prs.map((pr) => pr.final)),
    prs,
    disagreements: prs.filter((pr) => pr.disagreement).map(toDisagreement),
    excludedReleasePrs,
    notOnMainPrs,
  };
  const plan: Plan = { ...draft, reason: explainPlan(draft) };
  writeArtifact(deps.run, 'plan.json', plan);
  return plan;
}
