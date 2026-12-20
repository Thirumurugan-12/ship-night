import { existsSync, readFileSync } from 'node:fs';
import type { Draft } from '../agents/drafter.js';
import type { Proof } from '../agents/prover.js';
import type { Plan, PlanPr } from '../agents/scout.js';
import type { OpenedPr, ShipOutcome } from '../agents/shipper.js';
import { writeFileAtomic } from '../fs/atomic.js';
import { REFUSED_LABEL } from '../github/prs.js';
import { isRecord, stringField } from '../json.js';
import type { Ledger, ReleaseStatus, Step } from '../ledger/store.js';
import { formatTimestamp } from '../log/logger.js';

/** One release as the brief sees it. Agent outputs come from the ledger's step details. */
export interface BriefRelease {
  version: string;
  status: ReleaseStatus;
  createdAt: string;
  updatedAt: string;
  plan?: Plan;
  draft?: Draft;
  pr?: OpenedPr;
  proof?: Proof;
  outcome?: ShipOutcome;
  /** Why it was refused, when a step was refused. */
  refusal?: string;
  /** The first unfinished step of an active release. */
  currentStep?: string;
}

export interface BriefData {
  repo: string;
  generatedAt: Date;
  releases: BriefRelease[];
  /** How many times the crew was restarted (killed or stopped) and carried on. */
  restarts: number;
}

const bullets = (items: readonly string[], empty: string): readonly string[] => (items.length > 0 ? items : [empty]);

function link(text: string, url: string | undefined): string {
  return url ? `[${text}](${url})` : text;
}

function duration(from: string, to: string): string {
  const minutes = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 60_000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function headline(pr: PlanPr): string {
  return `  - ${pr.final === 'breaking' ? '⚠️ ' : ''}${pr.title} (${link(`#${pr.number}`, pr.url)})`;
}

function shippingLines(release: BriefRelease): string[] {
  if (release.status === 'active') {
    return [`- **v${release.version}** is still in progress (next: ${release.currentStep ?? 'unknown'}).`];
  }
  if (release.outcome?.verdict !== 'shipped') {
    return [];
  }
  const prs = release.plan?.prs ?? [];
  const from = release.plan?.baseTag ? ` from ${release.plan.baseTag}` : '';
  const links = [link(`PR #${release.outcome.prNumber}`, release.pr?.url), link('draft release', release.outcome.releaseUrl)];
  const headlines = prs.filter((pr) => pr.final === 'breaking' || pr.final === 'feature').slice(0, 5).map(headline);
  return [`- **v${release.version}**${from}, ${prs.length} PR(s): ${links.join(' · ')}`, ...headlines];
}

function riskyLines(release: BriefRelease): string[] {
  const prs = release.plan?.prs ?? [];
  const disagreements = (release.plan?.disagreements ?? []).map(
    (item) => `- **v${release.version}** #${item.number} \`${item.title}\`: ${item.explanation}. Released as ${item.evidence}, whatever the label says.`,
  );
  const titleOnly = prs.filter((pr) => pr.apiDiff.classification === 'none' && (pr.label === 'fix' || pr.label === 'feature'));
  const trusted = titleOnly.length > 0
    ? [`- **v${release.version}**: ${titleOnly.length} PR(s) changed no public API, so their level rests on their titles alone (${titleOnly.map((pr) => `#${pr.number}`).join(', ')}).`]
    : [];
  const textDecided = prs.flatMap((pr) =>
    pr.apiDiff.changed
      .filter((change) => change.decidedBy === 'text')
      .map((change) => `#${pr.number} \`${change.name}\` (${change.reason ?? 'text rule'})`),
  );
  const guessed = textDecided.length > 0
    ? [`- **v${release.version}**: the type checker could not judge ${textDecided.length} changed export(s), so the strict text rule did: ${textDecided.join('; ')}.`]
    : [];
  const rounds = release.proof?.verdict === 'pass' && release.proof.rounds.length > 0
    ? [`- **v${release.version}** needed ${release.proof.rounds.length} Tirion repair round(s) before SonarQube was happy. The fixes are in the release PR; worth a glance.`]
    : [];
  return [...disagreements, ...trusted, ...guessed, ...rounds];
}

function refusedLines(release: BriefRelease): string[] {
  if (release.status !== 'refused') {
    return [];
  }
  const reason = release.outcome?.verdict === 'refused' ? release.outcome.reason : (release.refusal ?? release.proof?.reason ?? 'no reason recorded');
  const pr = release.pr ? ` ${link(`PR #${release.pr.number}`, release.pr.url)} stays open, labelled \`${REFUSED_LABEL}\`.` : '';
  return [`- **v${release.version}**: ${reason}.${pr}`];
}

function numbersRow(release: BriefRelease): string {
  const proof = release.proof;
  const issues = proof ? `${proof.issuesBefore.length} → ${proof.issuesAfter.length}` : 'n/a';
  const tests = proof?.tests ? (proof.tests.ok ? 'pass' : 'fail') : 'not run';
  const rounds = proof ? String(proof.rounds.length) : 'n/a';
  return `| v${release.version} | ${proof?.gate.status ?? 'n/a'} | ${issues} | ${tests} | ${rounds} | ${duration(release.createdAt, release.updatedAt)} |`;
}

function needsYouLines(release: BriefRelease): string[] {
  if (release.outcome?.verdict === 'shipped') {
    return [`- Publish the draft release ${link(release.outcome.tag, release.outcome.releaseUrl)}. I tagged it; I did not announce it.`];
  }
  if (release.status === 'refused' && release.pr) {
    return [`- Decide what to do with ${link(`PR #${release.pr.number}`, release.pr.url)} (v${release.version}), which I refused.`];
  }
  return [];
}

/** Renders `reports/morning.md`. Pure: the same data always gives the same text. */
export function renderMorningBrief(data: BriefData): string {
  const each = (render: (release: BriefRelease) => string[]): string[] => data.releases.flatMap(render);
  return [
    '# Morning brief',
    '',
    `_${data.repo}, written ${formatTimestamp(data.generatedAt)} UTC by Ship Night._`,
    '',
    '## Shipping',
    '',
    ...bullets(each(shippingLines), '- Nothing shipped. Either nobody merged anything or I was being careful.'),
    '',
    '## Risky',
    '',
    ...bullets(each(riskyLines), '- Nothing I am unsure about. Labels and code agreed, which is rarer than it should be.'),
    '',
    '## Refused',
    '',
    ...bullets(each(refusedLines), '- Nothing refused.'),
    '',
    '## Numbers',
    '',
    '| Release | Gate | Issues before → after | Tests | Repair rounds | Time |',
    '|---|---|---|---|---|---|',
    ...data.releases.map(numbersRow),
    '',
    `Restarts survived: ${data.restarts}.`,
    '',
    '## Needs you',
    '',
    ...bullets(each(needsYouLines), '- Nothing. Go back to sleep.'),
    '',
  ].join('\n');
}

/** Ledger step whose `detail` holds each agent's output artifact. */
const DETAIL_STEPS = {
  plan: 'scout.plan',
  draft: 'drafter.push',
  pr: 'shipper.open_pr',
  proof: 'prover.verify',
  outcome: 'shipper.merge_tag_release',
} as const;

function detailOf(steps: readonly Step[], name: string, requiredKey: string): Record<string, unknown> | undefined {
  const detail = steps.find((step) => step.step === name)?.detail;
  return isRecord(detail) && requiredKey in detail ? detail : undefined;
}

function refusalOf(steps: readonly Step[]): string | undefined {
  const refused = steps.find((step) => step.status === 'refused');
  return refused && isRecord(refused.detail) ? stringField(refused.detail, 'reason') : undefined;
}

function toBriefRelease(ledger: Ledger, release: ReturnType<Ledger['listReleases']>[number]): BriefRelease {
  const steps = ledger.getSteps(release.releaseId);
  return {
    version: release.version,
    status: release.status,
    createdAt: release.createdAt,
    updatedAt: release.updatedAt,
    plan: detailOf(steps, DETAIL_STEPS.plan, 'prs') as Plan | undefined,
    draft: detailOf(steps, DETAIL_STEPS.draft, 'branch') as Draft | undefined,
    pr: detailOf(steps, DETAIL_STEPS.pr, 'number') as OpenedPr | undefined,
    proof: detailOf(steps, DETAIL_STEPS.proof, 'verdict') as Proof | undefined,
    outcome: detailOf(steps, DETAIL_STEPS.outcome, 'verdict') as ShipOutcome | undefined,
    refusal: refusalOf(steps),
    currentStep: release.status === 'active' ? steps.find((step) => step.status !== 'done')?.step : undefined,
  };
}

/** Process starts in the jsonl log, minus the first one. */
export function countRestarts(jsonl: string): number {
  const starts = jsonl.split('\n').filter((line) => {
    try {
      const event: unknown = JSON.parse(line);
      return isRecord(event) && event.agent === 'system' && event.message === 'process started';
    } catch {
      return false;
    }
  }).length;
  return Math.max(0, starts - 1);
}

export interface LoadBriefOptions {
  ledger: Ledger;
  repo: string;
  jsonlPath: string;
  now?: Date;
  /** Only releases touched in this window are tonight's news. */
  windowHours?: number;
}

export function loadBriefData(options: LoadBriefOptions): BriefData {
  const generatedAt = options.now ?? new Date();
  const since = generatedAt.getTime() - (options.windowHours ?? 24) * 3_600_000;
  const releases = options.ledger
    .listReleases(options.repo)
    .filter((release) => Date.parse(release.updatedAt) >= since)
    .map((release) => toBriefRelease(options.ledger, release));
  const jsonl = existsSync(options.jsonlPath) ? readFileSync(options.jsonlPath, 'utf8') : '';
  return { repo: options.repo, generatedAt, releases, restarts: countRestarts(jsonl) };
}

export function writeMorningBrief(path: string, data: BriefData): string {
  const markdown = renderMorningBrief(data);
  writeFileAtomic(path, markdown);
  return markdown;
}
