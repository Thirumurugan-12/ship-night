import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { classifyPr, compareApi, type ApiDiff } from '../api-diff/compare.js';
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
  changed: { name: string; compatible: boolean; before: string; after: string }[];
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
  reason: string;
}

export interface ScoutDeps {
  github: GitHubPort;
  git: Git;
  /** The local clone of the target. */
  repoDir: string;
  apiEntry?: string;
  run: RunContext;
}

const EPOCH = new Date(0).toISOString();

function summarize(diff: ApiDiff): ApiDiffSummary {
  return {
    classification: diff.classification,
    removed: diff.removed.map((entry) => entry.name),
    added: diff.added.map((entry) => entry.name),
    changed: diff.changed.map((change) => ({
      name: change.name,
      compatible: change.compatible,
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

async function examinePr(deps: ScoutDeps, api: ApiReader, pr: MergedPr): Promise<PlanPr> {
  const beforeSha = await beforeShaOf(deps, pr);
  const diff = compareApi(await api.at(beforeSha), await api.at(pr.mergeCommitSha));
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

function explainPlan(plan: Omit<Plan, 'reason'>): string {
  if (plan.prs.length === 0) {
    return `nothing merged since ${plan.baseTag ?? 'the beginning'}`;
  }
  if (plan.nextVersion === null) {
    return `${plan.prs.length} PR(s) since ${plan.baseTag ?? 'the beginning'}, all chores: nothing to release`;
  }
  const strongest = strongestLevel(plan.prs.map((pr) => pr.final));
  const drivers = plan.prs.filter((pr) => pr.final === strongest).map((pr) => `#${pr.number}`);
  const overruled = plan.disagreements.length > 0 ? `; ${plan.disagreements.length} label(s) overruled by API evidence` : '';
  return `${plan.currentVersion} -> ${plan.nextVersion}: ${strongest} from ${drivers.join(', ')}${overruled}`;
}

function currentVersionOf(tag: Tag | null): string {
  return tag ? formatSemver(parseSemver(tag.name)) : '0.0.0';
}

/** Builds the release plan from API evidence and writes `plan.json`. Side effects: none remote. */
export async function scout(deps: ScoutDeps): Promise<Plan> {
  await deps.git.fetch(deps.repoDir);
  const tag = await deps.github.getLatestTag();
  const merged = await deps.github.listMergedPrsSince(tag ? { sha: tag.sha } : { date: EPOCH });
  const api = new ApiReader(deps);
  const prs: PlanPr[] = [];
  for (const pr of merged) {
    prs.push(await examinePr(deps, api, pr));
  }
  const currentVersion = currentVersionOf(tag);
  const draft = {
    baseTag: tag?.name ?? null,
    currentVersion,
    nextVersion: nextVersion(currentVersion, prs.map((pr) => pr.final)),
    prs,
    disagreements: prs.filter((pr) => pr.disagreement).map(toDisagreement),
  };
  const plan: Plan = { ...draft, reason: explainPlan(draft) };
  writeArtifact(deps.run, 'plan.json', plan);
  return plan;
}
