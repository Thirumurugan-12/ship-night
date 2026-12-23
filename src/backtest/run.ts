import { levelRank, type ChangeLevel } from '../classification.js';
import { compareSemver, parseSemver } from '../semver.js';

/**
 * The real-history backtest: Scout's API verdict over two real release tags against the bump the
 * maintainers shipped. Pure functions only; the git work lives in `repo.ts`.
 *
 * Levels: `breaking` = major, `feature` = minor, `fix` (or the API's `chore`) = patch. Before 1.0
 * the minor number carries breaking changes, so a 0.x minor bump counts as major, and a 0.x patch
 * bump counts as minor-or-patch (many 0.x libraries ship features in patches).
 */

export type Verdict = 'agree' | 'api-stricter' | 'api-looser';

export interface BacktestRow {
  repo: string;
  from: string;
  to: string;
  /** The strongest level the shipped bump allows. */
  shipped: ChangeLevel;
  /** Scout's API evidence level; null when the pair was skipped or failed. */
  api: ChangeLevel | null;
  verdict: Verdict | 'error' | 'skipped';
  removed: string[];
  /** Changed names whose change is incompatible. */
  changed: string[];
  added: string[];
  /** Why the pair was skipped or failed. */
  reason?: string;
}

export interface BacktestSummary {
  total: number;
  agree: number;
  apiStricter: number;
  apiLooser: number;
  error: number;
  skipped: number;
}

export const ZERO_MAJOR_NOTE =
  'pre-1.0 rule: a 0.x minor bump counts as major (breaking allowed); a 0.x patch bump counts as minor-or-patch';

/** Release tags only: `vX.Y.Z`, no prereleases. Simple anchored pattern (no nested quantifiers). */
const RELEASE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

/** The newest `pairs + 1` release tags among `tags`, oldest first. */
export function releaseTags(tags: readonly string[], pairs: number): string[] {
  const releases = tags.filter((tag) => RELEASE_TAG.test(tag)).sort(compareSemver);
  return releases.slice(Math.max(0, releases.length - pairs - 1));
}

/** Consecutive (previous, next) pairs of an ascending tag list. */
export function consecutivePairs(tags: readonly string[]): [string, string][] {
  return tags.slice(1).map((tag, index): [string, string] => [tags[index] ?? tag, tag]);
}

type Bump = 'major' | 'minor' | 'patch';

function bumpBetween(prev: string, next: string): Bump {
  const before = parseSemver(prev);
  const after = parseSemver(next);
  if (after.major !== before.major) {
    return 'major';
  }
  return after.minor === before.minor ? 'patch' : 'minor';
}

const BUMP_LEVEL: Record<Bump, ChangeLevel> = { major: 'breaking', minor: 'feature', patch: 'fix' };
/** In 0.x every bump moves one place up: minor allows breaking, patch allows a feature. */
const ZERO_MAJOR_LEVEL: Record<Bump, ChangeLevel> = { major: 'breaking', minor: 'breaking', patch: 'feature' };

const isZeroMajor = (prev: string): boolean => parseSemver(prev).major === 0;

/** The strongest change level the shipped bump allows (with the 0.x rule). */
export function shippedLevel(prev: string, next: string): ChangeLevel {
  const table = isZeroMajor(prev) ? ZERO_MAJOR_LEVEL : BUMP_LEVEL;
  return table[bumpBetween(prev, next)];
}

/**
 * The weakest change level consistent with the shipped bump. Equal to `shippedLevel` except for a
 * 0.x patch, which is minor-or-patch: an unchanged API agrees with it as much as a feature does.
 */
export function shippedFloor(prev: string, next: string): ChangeLevel {
  const bump = bumpBetween(prev, next);
  return isZeroMajor(prev) && bump === 'patch' ? 'fix' : shippedLevel(prev, next);
}

/** The API cannot tell a fix from a chore (both are a patch), so they share one rank. */
const bumpRank = (level: ChangeLevel): number => Math.max(levelRank(level), levelRank('fix'));

/**
 * `api-stricter`: the API shows a bigger change than shipped (a possible unlabelled breaking change
 * or a missed feature). `api-looser`: shipped a bigger bump than the API shows (behaviour, runtime
 * or packaging changes the type-level API cannot see).
 */
export function compareLevels(api: ChangeLevel, shipped: ChangeLevel, floor: ChangeLevel = shipped): Verdict {
  if (bumpRank(api) > bumpRank(shipped)) {
    return 'api-stricter';
  }
  return bumpRank(api) < bumpRank(floor) ? 'api-looser' : 'agree';
}

export function summarize(rows: readonly BacktestRow[]): BacktestSummary {
  const count = (verdict: BacktestRow['verdict']): number => rows.filter((row) => row.verdict === verdict).length;
  return {
    total: rows.length,
    agree: count('agree'),
    apiStricter: count('api-stricter'),
    apiLooser: count('api-looser'),
    error: count('error'),
    skipped: count('skipped'),
  };
}

function evidenceText(row: BacktestRow): string {
  const parts = [
    row.removed.length > 0 ? `removed ${row.removed.join(', ')}` : '',
    row.changed.length > 0 ? `incompatible ${row.changed.join(', ')}` : '',
    row.added.length > 0 ? `added ${row.added.length}` : '',
  ].filter(Boolean);
  return parts.join('; ');
}

/** One line per pair, e.g. `lib  v1.0.0 -> v1.0.1  shipped fix, api breaking: api-stricter (removed b)`. */
export function formatRow(row: BacktestRow): string {
  const head = `${row.repo}  ${row.from} -> ${row.to}  shipped ${row.shipped}`;
  if (row.api === null) {
    return `${head}: ${row.verdict} (${row.reason ?? 'no reason recorded'})`;
  }
  const evidence = evidenceText(row);
  return `${head}, api ${row.api}: ${row.verdict}${evidence ? ` (${evidence})` : ''}`;
}

export function formatSummary(label: string, summary: BacktestSummary): string {
  return `${label}: ${summary.total} pair(s), ${summary.agree} agree, ${summary.apiStricter} api-stricter, ${summary.apiLooser} api-looser, ${summary.error} error, ${summary.skipped} skipped`;
}
