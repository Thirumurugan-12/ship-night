import { afterRemoteCreate, createOrFindLanded, findEffect, replaceEffect } from '../ledger/effects.js';
import { RefusedError } from '../errors.js';
import { isClosedUnmerged, type PullRequest } from './client.js';
import { EFFECT, ensureScopedEffect, type EffectContext, type Ensured } from './context.js';

export interface ReleasePrInput {
  head: string;
  base: string;
  title: string;
  body: string;
}

/**
 * Whether a merged PR's merge commit is still on the base branch. A force-reset of the base
 * branch (e.g. `feeder --reset`) leaves merged PRs whose merge commits are gone from it; such a
 * PR must never stand in for the release PR, or the tag would land on a commit off the branch.
 */
async function isMergeOnBase(ctx: EffectContext, pull: PullRequest): Promise<boolean> {
  return pull.mergeCommitSha !== null && (await ctx.github.isOnBaseBranch(pull.mergeCommitSha));
}

function warnRewritten(ctx: EffectContext, pull: PullRequest, base: string): void {
  ctx.warn?.(`ignoring merged PR #${pull.number}: its merge commit is no longer on ${base} (history was rewritten)`);
}

/**
 * Whether a PR can stand for the release PR: an open one, or a merged one whose merge commit is
 * still on the base branch. A PR closed without merging never counts. Warns about an ignored
 * merged PR unless it is `reported` (the caller already warned about it).
 */
async function isUsablePr(ctx: EffectContext, pull: PullRequest, base: string, reported?: number): Promise<boolean> {
  if (isClosedUnmerged(pull)) {
    return false;
  }
  if (!pull.merged || (await isMergeOnBase(ctx, pull))) {
    return true;
  }
  if (pull.number !== reported) {
    warnRewritten(ctx, pull, base);
  }
  return false;
}

/** The open or merged PR with this head, or null; see `isUsablePr`. */
async function findUsablePr(ctx: EffectContext, input: ReleasePrInput, reported?: number): Promise<number | null> {
  const existing = await ctx.github.findPrByHead(input.head);
  return existing && (await isUsablePr(ctx, existing, input.base, reported)) ? existing.number : null;
}

async function createReleasePr(ctx: EffectContext, input: ReleasePrInput): Promise<number> {
  return (await ctx.github.createPr({ ...input, draft: true })).number;
}

/**
 * The ledger's PR, unless a human has since closed it without merging or it was merged into a
 * history the base branch no longer has. Then a fresh PR replaces it (a usable one with the same
 * head if a crashed run already opened it, else a new one) and the ledger row is pointed at the
 * replacement.
 */
async function reuseRecordedPr(ctx: EffectContext, input: ReleasePrInput, recorded: number): Promise<Ensured<number>> {
  const pull = await ctx.github.getPr(recorded);
  if (isClosedUnmerged(pull)) {
    ctx.warn?.(`release PR #${recorded} was closed without merging; opening a fresh PR for ${input.head}`);
  } else if (pull.merged && !(await isMergeOnBase(ctx, pull))) {
    warnRewritten(ctx, pull, input.base);
  } else {
    return { value: recorded, source: 'ledger' };
  }
  const found = await findUsablePr(ctx, input, recorded);
  const { id: number, source } =
    found === null
      ? await createOrFindLanded(() => createReleasePr(ctx, input), () => findUsablePr(ctx, input, recorded))
      : { id: found, source: 'remote' as const };
  const target = { repo: ctx.repo, version: ctx.version, type: EFFECT.releasePr };
  if (found === null) {
    afterRemoteCreate(target, String(number));
  }
  replaceEffect(ctx.ledger, target, String(number));
  return { value: number, source };
}

/**
 * Opens the release PR as a draft, unless an open or merged PR already has this head branch. A PR
 * closed without merging (by the operator) is never reused, whether found remotely or in the ledger.
 */
export async function ensureReleasePr(ctx: EffectContext, input: ReleasePrInput): Promise<Ensured<number>> {
  const recorded = findEffect(ctx.ledger, { repo: ctx.repo, version: ctx.version, type: EFFECT.releasePr });
  if (recorded) {
    return reuseRecordedPr(ctx, input, Number(recorded.externalId));
  }
  const { value, source } = await ensureScopedEffect(ctx, EFFECT.releasePr, {
    find: async () => {
      const found = await findUsablePr(ctx, input);
      return found === null ? null : String(found);
    },
    create: async () => String(await createReleasePr(ctx, input)),
  });
  return { value: Number(value), source };
}

/**
 * Merges the PR at exactly `headSha`, unless it is already merged; returns the merge commit sha.
 * Refuses a PR merged into a history the base branch no longer has: tagging its merge commit
 * would release a commit that is not on the base branch, and a merged PR cannot be merged again.
 */
export function ensureMerged(ctx: EffectContext, prNumber: number, headSha: string): Promise<Ensured<string>> {
  return ensureScopedEffect(ctx, EFFECT.merge, {
    find: async () => {
      const pull = await ctx.github.getPr(prNumber);
      if (!pull.merged) {
        return null;
      }
      if (!(await isMergeOnBase(ctx, pull))) {
        throw new RefusedError(
          `PR #${prNumber} is merged, but its merge commit ${pull.mergeCommitSha ?? '(none)'} is no longer on the base branch (history was rewritten)`,
        );
      }
      return pull.mergeCommitSha;
    },
    create: () => ctx.github.markReadyAndMerge(prNumber, headSha),
  });
}

/**
 * Closes the release PR of a refused release that a newer version superseded, once: comment, then
 * close. A PR already closed or merged is left alone; a crash between the two can at worst repeat
 * the comment, never the close.
 */
export function ensureSuperseded(ctx: EffectContext, prNumber: number, comment: string): Promise<Ensured<string>> {
  return ensureScopedEffect(ctx, EFFECT.superseded, {
    find: async () => ((await ctx.github.getPr(prNumber)).state === 'closed' ? String(prNumber) : null),
    create: async () => {
      await ctx.github.comment(prNumber, comment);
      await ctx.github.closePr(prNumber);
      return String(prNumber);
    },
  });
}

export const REFUSED_LABEL = 'ship-night:refused';

/**
 * Explains a refusal on the PR once: comment, then label. The label is the remote marker, so
 * a crash between the two can at worst repeat the comment, never the label.
 */
export function ensureRefusalNotice(ctx: EffectContext, prNumber: number, reason: string): Promise<Ensured<string>> {
  return ensureScopedEffect(ctx, EFFECT.refusal, {
    find: async () => ((await ctx.github.getPr(prNumber)).labels.includes(REFUSED_LABEL) ? REFUSED_LABEL : null),
    create: async () => {
      await ctx.github.comment(prNumber, reason);
      await ctx.github.addLabel(prNumber, REFUSED_LABEL);
      return REFUSED_LABEL;
    },
  });
}
