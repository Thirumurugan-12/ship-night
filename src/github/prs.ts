import { EFFECT, ensureScopedEffect, type EffectContext, type Ensured } from './context.js';

export interface ReleasePrInput {
  head: string;
  base: string;
  title: string;
  body: string;
}

/** Opens the release PR as a draft, unless any PR (in any state) already has this head branch. */
export async function ensureReleasePr(ctx: EffectContext, input: ReleasePrInput): Promise<Ensured<number>> {
  const { value, source } = await ensureScopedEffect(ctx, EFFECT.releasePr, {
    find: async () => {
      const existing = await ctx.github.findPrByHead(input.head);
      return existing ? String(existing.number) : null;
    },
    create: async () => String((await ctx.github.createPr({ ...input, draft: true })).number),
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
