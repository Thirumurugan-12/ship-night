import type { NewRelease } from './client.js';
import { EFFECT, ensureScopedEffect, type EffectContext, type Ensured } from './context.js';

/** Creates the draft release for the tag unless a release (draft or not) already exists; returns its URL. */
export function ensureDraftRelease(ctx: EffectContext, input: NewRelease): Promise<Ensured<string>> {
  return ensureScopedEffect(ctx, EFFECT.draftRelease, {
    find: async () => (await ctx.github.findReleaseByTag(input.tag))?.url ?? null,
    create: async () => (await ctx.github.createDraftRelease(input)).url,
  });
}
