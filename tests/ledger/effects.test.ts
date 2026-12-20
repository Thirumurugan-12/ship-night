import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureEffect, findEffect, recordEffect, type EffectTarget } from '../../src/ledger/effects.js';
import { openLedger, type Ledger } from '../../src/ledger/store.js';
import { TimeoutError } from '../../src/net/retry.js';

const target: EffectTarget = { repo: 'Thirumurugan-12/ufo', version: '1.6.0', type: 'release_pr' };

const timeout = (): TimeoutError => new TimeoutError('POST /pulls timed out after 60 s');

/** A fake remote that can hold one effect, counting how often it is written. */
function fakeRemote(initial: string | null = null) {
  let stored = initial;
  const findRemote = vi.fn(async () => stored);
  const createRemote = vi.fn(async () => {
    stored = 'pr-42';
    return stored;
  });
  return { findRemote, createRemote };
}

describe('effects', () => {
  let ledger: Ledger;

  beforeEach(() => {
    ledger = openLedger(':memory:');
  });

  afterEach(() => ledger.close());

  it('records an effect once; the first record wins', () => {
    expect(findEffect(ledger, target)).toBeUndefined();
    recordEffect(ledger, target, 'pr-42');
    expect(recordEffect(ledger, target, 'pr-99').externalId).toBe('pr-42');
    expect(findEffect(ledger, target)).toMatchObject({ effectType: 'release_pr', externalId: 'pr-42' });
  });

  it('keeps effects of different types and versions apart', () => {
    recordEffect(ledger, target, 'pr-42');
    expect(findEffect(ledger, { ...target, type: 'tag' })).toBeUndefined();
    expect(findEffect(ledger, { ...target, version: '1.7.0' })).toBeUndefined();
  });

  describe('ensureEffect', () => {
    it('(a) uses the ledger record without touching the remote', async () => {
      recordEffect(ledger, target, 'pr-42');
      const remote = fakeRemote();
      await expect(ensureEffect({ ledger, ...target, ...remote })).resolves.toEqual({
        externalId: 'pr-42',
        source: 'ledger',
      });
      expect(remote.findRemote).not.toHaveBeenCalled();
      expect(remote.createRemote).not.toHaveBeenCalled();
    });

    it('(b) after a crash between remote write and ledger write, reuses the remote and never creates again', async () => {
      const remote = fakeRemote('pr-42');
      await expect(ensureEffect({ ledger, ...target, ...remote })).resolves.toEqual({
        externalId: 'pr-42',
        source: 'remote',
      });
      expect(remote.createRemote).not.toHaveBeenCalled();
      expect(findEffect(ledger, target)?.externalId).toBe('pr-42');
    });

    it('(c) creates once when neither knows the effect, then stays on the fast path', async () => {
      const remote = fakeRemote();
      await expect(ensureEffect({ ledger, ...target, ...remote })).resolves.toEqual({
        externalId: 'pr-42',
        source: 'created',
      });
      await expect(ensureEffect({ ledger, ...target, ...remote })).resolves.toMatchObject({ source: 'ledger' });
      expect(remote.createRemote).toHaveBeenCalledTimes(1);
      expect(remote.findRemote).toHaveBeenCalledTimes(1);
    });

    it('records nothing when the remote write fails, so the next run retries', async () => {
      const createRemote = vi.fn(async (): Promise<string> => {
        throw new Error('GitHub is down');
      });
      const findRemote = vi.fn(async () => null);
      await expect(ensureEffect({ ledger, ...target, findRemote, createRemote })).rejects.toThrow('GitHub is down');
      expect(findEffect(ledger, target)).toBeUndefined();
      // A definite failure: no second look, no second write.
      expect(findRemote).toHaveBeenCalledTimes(1);
      expect(createRemote).toHaveBeenCalledTimes(1);
    });

    it('after a create that timed out and did not land, re-checks once and fails without creating again', async () => {
      const findRemote = vi.fn(async () => null);
      const createRemote = vi.fn(async (): Promise<string> => {
        throw timeout();
      });
      await expect(ensureEffect({ ledger, ...target, findRemote, createRemote })).rejects.toThrow('timed out');
      expect(findRemote).toHaveBeenCalledTimes(2);
      expect(createRemote).toHaveBeenCalledTimes(1);
      expect(findEffect(ledger, target)).toBeUndefined();
    });

    it('re-checks the remote after a create that timed out, and reuses what landed instead of creating again', async () => {
      let stored: string | null = null;
      const findRemote = vi.fn(async () => stored);
      const createRemote = vi.fn(async (): Promise<string> => {
        stored = 'pr-42'; // the write landed on GitHub...
        throw timeout(); // ...but the answer never came
      });
      await expect(ensureEffect({ ledger, ...target, findRemote, createRemote })).resolves.toEqual({ externalId: 'pr-42', source: 'remote' });
      expect(createRemote).toHaveBeenCalledTimes(1);
      expect(findRemote).toHaveBeenCalledTimes(2);
      expect(findEffect(ledger, target)?.externalId).toBe('pr-42');
    });

    it('keeps the create error when the re-check itself fails', async () => {
      const findRemote = vi.fn<() => Promise<string | null>>().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('offline'));
      const createRemote = vi.fn(async (): Promise<string> => {
        throw Object.assign(new Error('Server Error'), { status: 502 });
      });
      await expect(ensureEffect({ ledger, ...target, findRemote, createRemote })).rejects.toThrow('Server Error');
      expect(findRemote).toHaveBeenCalledTimes(2);
      expect(createRemote).toHaveBeenCalledTimes(1);
    });
  });
});
