import type { SQLOutputValue } from 'node:sqlite';
import { idemKey, type Ledger } from './store.js';

/** One external write Ship Night has made (or found already made) for a release. */
export interface EffectRecord {
  effectKey: string;
  effectType: string;
  externalId: string;
  createdAt: string;
}

export interface EffectTarget {
  repo: string;
  version: string;
  /** e.g. `branch_push`, `release_pr`, `tag`, `draft_release`. */
  type: string;
}

function toEffect(row: Record<string, SQLOutputValue>): EffectRecord {
  return {
    effectKey: String(row.effect_key),
    effectType: String(row.effect_type),
    externalId: String(row.external_id),
    createdAt: String(row.created_at),
  };
}

export function findEffect(ledger: Ledger, target: EffectTarget): EffectRecord | undefined {
  const row = ledger.db
    .prepare('select * from effects where effect_key = ?')
    .get(idemKey(target.repo, target.version, target.type));
  return row ? toEffect(row) : undefined;
}

/**
 * Records that the effect exists remotely as `externalId`. The first record wins: recording
 * the same effect again keeps the original row and returns it.
 */
export function recordEffect(ledger: Ledger, target: EffectTarget, externalId: string): EffectRecord {
  ledger.transaction(() => {
    ledger.db
      .prepare(
        `insert into effects (effect_key, effect_type, external_id, created_at)
         values (?, ?, ?, ?)
         on conflict (effect_key) do nothing`,
      )
      .run(idemKey(target.repo, target.version, target.type), target.type, externalId, ledger.timestamp());
  });
  const stored = findEffect(ledger, target);
  if (!stored) {
    throw new Error(`Effect ${target.type} for ${target.repo}@${target.version} was not recorded`);
  }
  return stored;
}

export type EffectSource = 'ledger' | 'remote' | 'created';

export interface EnsureEffectInput extends EffectTarget {
  ledger: Ledger;
  /** Looks for the effect on the remote; returns its external id, or null if it is not there. */
  findRemote: () => Promise<string | null>;
  /** Performs the external write; returns the external id of what it created. */
  createRemote: () => Promise<string>;
}

export interface EnsuredEffect {
  externalId: string;
  /** Where the id came from: our own table, a remote that already had it, or a fresh write. */
  source: EffectSource;
}

/**
 * Makes an external effect happen exactly once, however many times the crew is killed.
 *
 * 1. Local `effects` table: the fast path. A recorded effect is never re-checked or redone.
 * 2. The remote itself: the real check. A crash can land after the remote write and before
 *    step 3's record, so the table alone cannot be trusted to say "not done yet". If the
 *    remote has it, record it and reuse it.
 * 3. Only when neither knows of it: create it, then record its id immediately.
 *
 * A crash between create and record leaves the remote ahead of the table, which step 2
 * repairs on the next run. The remote check must therefore find anything `createRemote`
 * could have made.
 */
export async function ensureEffect(input: EnsureEffectInput): Promise<EnsuredEffect> {
  const { ledger, findRemote, createRemote, ...target } = input;

  const recorded = findEffect(ledger, target);
  if (recorded) {
    return { externalId: recorded.externalId, source: 'ledger' };
  }

  const existingId = await findRemote();
  if (existingId !== null) {
    return { externalId: recordEffect(ledger, target, existingId).externalId, source: 'remote' };
  }

  const createdId = await createRemote();
  return { externalId: recordEffect(ledger, target, createdId).externalId, source: 'created' };
}
