import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffectContext } from '../../src/github/context.js';
import { ensureMerged, ensureReleasePr } from '../../src/github/prs.js';
import { ensureTag } from '../../src/github/tags.js';
import { ensureEffect, findEffect, setAfterRemoteCreateHook, type EffectTarget } from '../../src/ledger/effects.js';
import { CRASH_MARKER_FILE, createFaultInjector, parseCrashAfter, type FaultInjector } from '../../src/ledger/fault-injection.js';
import { idemKey, openLedger, type Ledger } from '../../src/ledger/store.js';
import { FakeGitHub } from '../fakes/github.js';

/** Stands in for SIGKILL: stops the running code at the kill, like the real one. */
class InjectedKill extends Error {}

const target: EffectTarget = { repo: 'acme/widgets', version: '2.0.0', type: 'merge' };
const armed = (crashAfter: string) => ({ SHIP_NIGHT_FAULT_INJECTION: '1', SHIP_NIGHT_CRASH_AFTER: crashAfter });

describe('fault injection', () => {
  let stateDir: string;
  let ledger: Ledger;
  let events: string[];

  /** One process lifetime: a fresh injector over the same state dir, as after a restart. */
  function start(env: NodeJS.ProcessEnv): FaultInjector | null {
    const injector = createFaultInjector({
      env,
      stateDir,
      knownTypes: ['branch_push', 'release_pr', 'merge', 'tag', 'draft_release', 'sonar_nudge'],
      announce: (message) => events.push(`announce: ${message}`),
      kill: () => {
        events.push('kill');
        throw new InjectedKill('SIGKILL');
      },
    });
    setAfterRemoteCreateHook(injector ? injector.afterRemoteCreate : null);
    return injector;
  }

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'ship-night-fault-'));
    ledger = openLedger(':memory:');
    events = [];
  });

  afterEach(() => {
    setAfterRemoteCreateHook(null);
    ledger.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('parses a comma-separated list of effect types', () => {
    expect(parseCrashAfter(' merge, tag,,merge ')).toEqual(['merge', 'tag']);
    expect(parseCrashAfter(undefined)).toEqual([]);
  });

  it('is inert without SHIP_NIGHT_FAULT_INJECTION=1', async () => {
    for (const flag of [undefined, '0', 'true', 'yes']) {
      expect(start({ SHIP_NIGHT_FAULT_INJECTION: flag, SHIP_NIGHT_CRASH_AFTER: 'merge' })).toBeNull();
    }
    expect(start({ SHIP_NIGHT_FAULT_INJECTION: '1' })).toBeNull();
    const createRemote = vi.fn(async () => 'merge-sha');
    await expect(ensureEffect({ ledger, ...target, findRemote: async () => null, createRemote })).resolves.toEqual({
      externalId: 'merge-sha',
      source: 'created',
    });
    expect(events).toEqual([]);
    expect(existsSync(join(stateDir, CRASH_MARKER_FILE))).toBe(false);
  });

  it('refuses effect types it does not know, so a typo cannot silently never fire', () => {
    expect(() => start(armed('merge,merged'))).toThrow(/unknown effect types: merged/);
  });

  it('kills after the remote create and before the ledger write, announcing it first', async () => {
    start(armed('merge'));
    let remote: string | null = null;
    const createRemote = vi.fn(async () => {
      remote = 'merge-sha';
      return remote;
    });
    await expect(ensureEffect({ ledger, ...target, findRemote: async () => remote, createRemote })).rejects.toThrow(InjectedKill);
    expect(createRemote).toHaveBeenCalledTimes(1);
    expect(remote).toBe('merge-sha');
    expect(findEffect(ledger, target)).toBeUndefined();
    expect(events).toEqual(['announce: fault injection: SIGKILL after remote merge, before the ledger write', 'kill']);
    const marker = JSON.parse(readFileSync(join(stateDir, CRASH_MARKER_FILE), 'utf8')) as { fired: { effectKey: string }[] };
    expect(marker.fired.map((crash) => crash.effectKey)).toEqual([idemKey(target.repo, target.version, 'merge')]);
  });

  it('leaves other effect types alone', async () => {
    start(armed('tag'));
    await expect(ensureEffect({ ledger, ...target, findRemote: async () => null, createRemote: async () => 'merge-sha' })).resolves.toMatchObject({
      source: 'created',
    });
    expect(events).toEqual([]);
  });

  it('fires at most once per effect key, across restarts with the same environment', () => {
    const first = start(armed('merge'));
    expect(() => first?.afterRemoteCreate(target, 'merge-sha')).toThrow(InjectedKill);
    const restarted = start(armed('merge'));
    expect(() => restarted?.afterRemoteCreate(target, 'merge-sha')).not.toThrow();
    // A different version is a different key and crashes once of its own.
    expect(() => restarted?.afterRemoteCreate({ ...target, version: '2.1.0' }, 'other-sha')).toThrow(InjectedKill);
    expect(events.filter((event) => event === 'kill')).toHaveLength(2);
  });

  it('matches qualified effect types by their base type', () => {
    const injector = start(armed('sonar_nudge'));
    expect(() => injector?.afterRemoteCreate({ ...target, type: 'sonar_nudge:2' }, 'sha')).toThrow(InjectedKill);
  });

  describe('resume after the injected kill', () => {
    let github: FakeGitHub;
    let ctx: EffectContext;

    beforeEach(() => {
      github = new FakeGitHub();
      ctx = { ledger, github, repo: target.repo, version: target.version };
    });

    it('adopts the merged PR instead of merging again', async () => {
      const pr = github.seedPr('release/v2.0.0', 'head-sha');
      start(armed('merge'));
      await expect(ensureMerged(ctx, pr.number, 'head-sha')).rejects.toThrow(InjectedKill);
      expect(findEffect(ledger, target)).toBeUndefined();

      start(armed('merge')); // the restart, same environment: the marker keeps it from crashing again
      await expect(ensureMerged(ctx, pr.number, 'head-sha')).resolves.toEqual({ value: `merge-of-${pr.number}`, source: 'remote' });
      expect(github.writes.markReadyAndMerge).toBe(1);
      expect(findEffect(ledger, target)?.externalId).toBe(`merge-of-${pr.number}`);
    });

    it('adopts the tag and the release PR the killed run created', async () => {
      start(armed('tag,release_pr'));
      const prInput = { head: 'release/v2.0.0', base: 'main', title: 'chore(release): v2.0.0', body: 'notes' };
      await expect(ensureReleasePr(ctx, prInput)).rejects.toThrow(InjectedKill);
      await expect(ensureTag(ctx, 'v2.0.0', 'merge-sha')).rejects.toThrow(InjectedKill);

      start({}); // restarted without injection
      await expect(ensureReleasePr(ctx, prInput)).resolves.toMatchObject({ source: 'remote' });
      await expect(ensureTag(ctx, 'v2.0.0', 'merge-sha')).resolves.toEqual({ value: 'merge-sha', source: 'remote' });
      expect(github.writes.createPr).toBe(1);
      expect(github.writes.createTag).toBe(1);
    });
  });
});
