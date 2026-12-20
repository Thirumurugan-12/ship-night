import { ensureEffect, type EffectSource } from '../ledger/effects.js';
import type { Ledger } from '../ledger/store.js';
import type { GitHubPort } from './client.js';

/** Effect types recorded in the ledger's `effects` table, one per row of the SPEC table. */
export const EFFECT = {
  branchPush: 'branch_push',
  releasePr: 'release_pr',
  merge: 'merge',
  tag: 'tag',
  draftRelease: 'draft_release',
  refusal: 'refusal_notice',
  superseded: 'superseded_notice',
} as const;

export type EffectType = (typeof EFFECT)[keyof typeof EFFECT];

/** Which release an effect belongs to and where it is recorded. */
export interface EffectScope {
  ledger: Ledger;
  /** `owner/name`, as used in the ledger keys. */
  repo: string;
  version: string;
}

/** What an idempotent GitHub operation needs. */
export interface EffectContext extends EffectScope {
  github: GitHubPort;
  /** Where to report a surprise worth a human's attention (e.g. a release PR closed by hand). */
  warn?: (message: string) => void;
}

export interface Ensured<T> {
  value: T;
  source: EffectSource;
}

export interface RemoteEffect {
  /** The remote check: the existing effect's id, or null. */
  find: () => Promise<string | null>;
  /** The external write; returns the new effect's id. */
  create: () => Promise<string>;
}

/** `ensureEffect` for one effect of the scoped release. */
export async function ensureScopedEffect(scope: EffectScope, type: EffectType, remote: RemoteEffect): Promise<Ensured<string>> {
  const { externalId, source } = await ensureEffect({
    ledger: scope.ledger,
    repo: scope.repo,
    version: scope.version,
    type,
    findRemote: remote.find,
    createRemote: remote.create,
  });
  return { value: externalId, source };
}
