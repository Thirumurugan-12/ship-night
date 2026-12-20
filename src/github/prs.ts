import { afterRemoteCreate, createOrFindLanded, findEffect, replaceEffect } from '../ledger/effects.js';
import { isClosedUnmerged } from './client.js';
import { EFFECT, ensureScopedEffect, type EffectContext, type Ensured } from './context.js';

export interface ReleasePrInput {
  head: string;
  base: string;
  title: string;
  body: string;
}

/** The open or merged PR with this head, or null; a PR closed without merging never counts. */
async function findUsablePr(ctx: EffectContext, head: string): Promise<number | null> {
  const existing = await ctx.github.findPrByHead(head);
  return existing && !isClosedUnmerged(existing) ? existing.number : null;
}

async function createReleasePr(ctx: EffectContext, input: ReleasePrInput): Promise<number> {
  return (await ctx.github.createPr({ ...input, draft: true })).number;
}

/**
 * The ledger's PR, unless a human has since closed it without merging. Then a fresh PR replaces
 * it (an open or merged one with the same head if a crashed run already opened it, else a new
 * one) and the ledger row is pointed at the replacement.
 */
async function reuseRecordedPr(ctx: EffectContext, input: ReleasePrInput, recorded: number): Promise<Ensured<number>> {
  const pull = await ctx.github.getPr(recorded);
  if (!isClosedUnmerged(pull)) {
    return { value: recorded, source: 'ledger' };
  }
  ctx.warn?.(`release PR #${recorded} was closed without merging; opening a fresh PR for ${input.head}`);
  const found = await findUsablePr(ctx, input.head);
  const { id: number, source } =
    found === null
      ? await createOrFindLanded(() => createReleasePr(ctx, input), () => findUsablePr(ctx, input.head))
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
      const found = await findUsablePr(ctx, input.head);
      return found === null ? null : String(found);
    },
    create: async () => String(await createReleasePr(ctx, input)),
  });
  return { value: Number(value), source };
}

/** Merges the PR at exactly `headSha`, unless it is already merged; returns the merge commit sha. */
export function ensureMerged(ctx: EffectContext, prNumber: number, headSha: string): Promise<Ensured<string>> {
  return ensureScopedEffect(ctx, EFFECT.merge, {
    find: async () => {
      const pull = await ctx.github.getPr(prNumber);
      return pull.merged ? pull.mergeCommitSha : null;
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
