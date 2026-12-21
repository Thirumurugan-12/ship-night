/**
 * The feeder's pure rules: argument parsing, which upstream commits count, and how far one batch
 * goes. Kept apart from scripts/feeder.ts so tests can import them without touching GitHub.
 *
 * Runs with Node's type stripping (imported by feeder.ts by its .ts name): erasable syntax only,
 * no imports.
 */

export const DEFAULT_COUNT = 6;

export interface FeederArgs {
  reset?: string;
  plant: boolean;
  /** At most this many commits per batch (upstream release commits excluded). */
  count?: number;
  /** Replay until this many releasable commits (and the chores before them) are in. */
  releasable?: number;
  /** Loop mode: repeat the replay every this many minutes until upstream is exhausted. */
  every?: number;
}

/** What limits one batch. Neither given means the default count. */
export interface BatchLimits {
  count?: number;
  releasable?: number;
}

function positiveInteger(value: string | undefined, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} needs a positive whole number`);
  }
  return parsed;
}

/** Parses the feeder's command line. `FEEDER_COUNT` replaces the default count when no limit is given. */
export function parseFeederArgs(argv: readonly string[], env: Record<string, string | undefined> = {}): FeederArgs {
  const args: FeederArgs = { plant: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--reset') {
      args.reset = argv[++index];
      if (!args.reset) {
        throw new Error('--reset needs an upstream tag, e.g. --reset v1.5.4');
      }
    } else if (arg === '--plant') {
      args.plant = true;
    } else if (arg === '--count' || arg === '-n') {
      args.count = positiveInteger(argv[++index], '--count');
    } else if (arg === '--releasable') {
      args.releasable = positiveInteger(argv[++index], '--releasable');
    } else if (arg === '--every') {
      const minutes = Number(argv[++index]);
      if (!Number.isFinite(minutes) || minutes <= 0) {
        throw new Error('--every needs a positive number of minutes');
      }
      args.every = minutes;
    } else if (arg !== undefined && /^\d+$/.test(arg)) {
      args.count = positiveInteger(arg, 'The count');
    } else {
      throw new Error(`Unknown argument "${arg}"`);
    }
  }
  if (args.every !== undefined && (args.reset !== undefined || args.plant)) {
    throw new Error('--every repeats the replay; it cannot be combined with --reset or --plant');
  }
  if (args.count === undefined && args.releasable === undefined && env.FEEDER_COUNT !== undefined) {
    args.count = positiveInteger(env.FEEDER_COUNT, 'FEEDER_COUNT');
  }
  return args;
}

/** Upstream cutting its own release (CHANGELOG and version bump): the crew cuts its own, so skip it. */
export function isUpstreamRelease(subject: string): boolean {
  return subject.trim().toLowerCase().startsWith('chore(release)');
}

const CONVENTIONAL = /^(\w+)(?:\([^)]*\))?(!)?:/;
const RELEASABLE_TYPES: ReadonlySet<string> = new Set(['feat', 'fix', 'perf', 'refactor']);

/** A commit worth a release: conventional type feat, fix, perf or refactor, or any type marked `!`. */
export function isReleasable(subject: string): boolean {
  const match = CONVENTIONAL.exec(subject.trim());
  if (!match?.[1]) {
    return false;
  }
  return match[2] === '!' || RELEASABLE_TYPES.has(match[1].toLowerCase());
}

/**
 * A fresh id for one `--reset`: `r` and the compact UTC time, e.g. `r20261221T031500Z`. It goes into
 * every branch name, so a replay after a rewind never finds the PRs of the history it replaced.
 */
export function newResetId(now: Date = new Date()): string {
  return `r${now.toISOString().replaceAll(/[-:]/g, '').replace(/\.\d+/, '')}`;
}

/**
 * The feeder's branch for `leaf` (a short upstream sha or `plant-tidy-query`): `feeder/<resetId>/<leaf>`,
 * or the old `feeder/<leaf>` for a state file written before reset ids existed.
 */
export function feederBranch(resetId: string | undefined, leaf: string): string {
  if (resetId === undefined) {
    return `feeder/${leaf}`;
  }
  if (!/^[\w-]+$/.test(resetId)) {
    throw new Error(`Unusual reset id "${resetId}" in state/feeder.json`);
  }
  return `feeder/${resetId}/${leaf}`;
}

/** The fields of a GitHub pull request the feeder decides on. */
export interface FoundPr {
  number: number;
  state: string;
  merged_at: string | null;
  merge_commit_sha: string | null;
}

/**
 * The PR to reuse for a branch, newest first as GitHub lists them: an open one, or a merged one
 * whose merge commit is on the fork's main. A merged PR of a rewound history (its merge commit gone
 * from main) and a PR closed without merging do not count: the branch is pushed again and a new
 * PR opened.
 */
export function usablePr<T extends FoundPr>(prs: readonly T[], isOnMain: (sha: string) => boolean): T | null {
  return (
    prs.find((pr) => {
      if (pr.merged_at === null) {
        return pr.state === 'open';
      }
      return pr.merge_commit_sha !== null && isOnMain(pr.merge_commit_sha);
    }) ?? null
  );
}

export interface UpstreamCommit {
  sha: string;
  subject: string;
}

export interface BatchHooks {
  /** Replays one commit; true when it was merged, false when it was skipped (e.g. a conflict). */
  replay: (commit: UpstreamCommit) => Promise<boolean>;
  /** Records an upstream release commit as skipped. */
  skipRelease: (commit: UpstreamCommit) => void | Promise<void>;
}

export interface BatchResult {
  /** Commits taken towards the count: replayed or skipped by a conflict, never upstream releases. */
  commits: number;
  /** Of those, releasable commits that were actually replayed. */
  releasable: number;
  skippedReleases: number;
  /** Nothing upstream is left after this batch. */
  exhausted: boolean;
}

function batchFull(result: BatchResult, limits: BatchLimits): boolean {
  const count = limits.count ?? (limits.releasable === undefined ? DEFAULT_COUNT : Number.POSITIVE_INFINITY);
  return result.commits >= count || (limits.releasable !== undefined && result.releasable >= limits.releasable);
}

/**
 * Walks `pending` (oldest first) until the batch is full: upstream release commits are skipped and
 * not counted; every other commit counts towards `count`; `releasable` stops the batch once that
 * many releasable commits have been replayed, so the chores before them come along.
 */
export async function runBatch(pending: readonly UpstreamCommit[], limits: BatchLimits, hooks: BatchHooks): Promise<BatchResult> {
  const result: BatchResult = { commits: 0, releasable: 0, skippedReleases: 0, exhausted: false };
  let next = 0;
  while (next < pending.length && !batchFull(result, limits)) {
    const commit = pending[next++];
    if (!commit) {
      break;
    }
    if (isUpstreamRelease(commit.subject)) {
      await hooks.skipRelease(commit);
      result.skippedReleases++;
      continue;
    }
    const replayed = await hooks.replay(commit);
    result.commits++;
    if (replayed && isReleasable(commit.subject)) {
      result.releasable++;
    }
  }
  result.exhausted = next >= pending.length;
  return result;
}
