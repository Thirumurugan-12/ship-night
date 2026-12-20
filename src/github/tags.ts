import { RefusedError } from '../errors.js';
import { EFFECT, ensureScopedEffect, type EffectContext, type Ensured } from './context.js';

/**
 * Creates the lightweight tag `name` at `sha`. Skips when the tag already points there; refuses
 * (never moves a tag) when it points anywhere else.
 */
export async function ensureTag(ctx: EffectContext, name: string, sha: string): Promise<Ensured<string>> {
  const ensured = await ensureScopedEffect(ctx, EFFECT.tag, {
    find: async () => (await ctx.github.getTag(name))?.sha ?? null,
    create: async () => (await ctx.github.createTag(name, sha)).sha,
  });
  if (ensured.value !== sha) {
    throw new RefusedError(`Tag ${name} already exists on ${ensured.value}, not on the merge commit ${sha}`);
  }
  return ensured;
}
