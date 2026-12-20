import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RELEASE_STEPS, idemKey, openLedger, type Ledger } from '../../src/ledger/store.js';

const REPO = 'Thirumurugan-12/ufo';

describe('ledger store', () => {
  let ledger: Ledger;
  let releaseId: string;

  beforeEach(() => {
    let tick = 0;
    ledger = openLedger(':memory:', { now: () => new Date(Date.UTC(2026, 11, 20, 0, 0, tick++)) });
    releaseId = ledger.upsertRelease({ repo: REPO, version: '1.6.0', baseTag: 'v1.5.4' }).releaseId;
  });

  afterEach(() => ledger.close());

  it('derives idem keys as sha256(repo|version|step)', () => {
    const expected = createHash('sha256').update(`${REPO}|1.6.0|scout.plan`).digest('hex');
    expect(idemKey(REPO, '1.6.0', 'scout.plan')).toBe(expected);
    expect(ledger.getSteps(releaseId)[0]?.idemKey).toBe(expected);
  });

  it('creates an active release with all eight steps pending', () => {
    expect(releaseId).toBe(`${REPO}@v1.6.0`);
    expect(ledger.getActiveRelease(REPO)?.status).toBe('active');
    const steps = ledger.getSteps(releaseId);
    expect(steps.map((step) => step.step)).toEqual([...RELEASE_STEPS]);
    expect(steps.map((step) => step.stepNo)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(steps.every((step) => step.status === 'pending' && step.attempt === 0)).toBe(true);
  });

  it('keeps step progress when the release is upserted again', () => {
    ledger.beginStep(releaseId, 'scout.plan', 1);
    ledger.completeStep(releaseId, 'scout.plan');
    ledger.upsertRelease({ repo: REPO, version: '1.6.0', baseTag: 'v1.5.4' });
    expect(ledger.getSteps(releaseId)[0]?.status).toBe('done');
  });

  it('moves a step pending -> running -> done with detail', () => {
    expect(ledger.beginStep(releaseId, 'scout.plan', 1)).toBe(1);
    expect(ledger.firstUnfinishedStep(releaseId)?.status).toBe('running');
    ledger.completeStep(releaseId, 'scout.plan', { prs: 3 });
    const [step] = ledger.getSteps(releaseId);
    expect(step).toMatchObject({ status: 'done', attempt: 1, detail: { prs: 3 } });
    expect(step?.finishedAt).not.toBeNull();
    expect(ledger.firstUnfinishedStep(releaseId)?.step).toBe('drafter.branch');
  });

  it('re-enters a running or failed step with the next attempt number', () => {
    ledger.beginStep(releaseId, 'scout.plan', 1);
    expect(ledger.beginStep(releaseId, 'scout.plan', 1)).toBe(2);
    ledger.failStep(releaseId, 'scout.plan', { error: 'boom' });
    expect(ledger.getSteps(releaseId)[0]).toMatchObject({ status: 'failed', detail: { error: 'boom' } });
    expect(ledger.beginStep(releaseId, 'scout.plan', 1)).toBe(3);
  });

  it('never restarts a done step', () => {
    ledger.beginStep(releaseId, 'scout.plan', 1);
    ledger.completeStep(releaseId, 'scout.plan');
    expect(() => ledger.beginStep(releaseId, 'scout.plan', 1)).toThrow(/already done/);
  });

  it('refuses a step and the release together', () => {
    ledger.beginStep(releaseId, 'prover.verify', 6);
    ledger.refuseStep(releaseId, 'prover.verify', { reason: 'gate failed 3 times' });
    expect(ledger.getRelease(releaseId)?.status).toBe('refused');
    expect(ledger.getActiveRelease(REPO)).toBeUndefined();
    expect(ledger.firstUnfinishedStep(releaseId)?.step).toBe('scout.plan');
  });

  it('returns undefined from firstUnfinishedStep when every step is done', () => {
    RELEASE_STEPS.forEach((step, index) => {
      ledger.beginStep(releaseId, step, index + 1);
      ledger.completeStep(releaseId, step);
    });
    expect(ledger.firstUnfinishedStep(releaseId)).toBeUndefined();
    ledger.setReleaseStatus(releaseId, 'shipped');
    expect(ledger.getActiveRelease(REPO)).toBeUndefined();
  });

  it('rejects unknown releases and unstarted steps', () => {
    expect(() => ledger.beginStep('nope', 'scout.plan', 1)).toThrow(/Unknown release/);
    expect(() => ledger.completeStep(releaseId, 'not.a.step')).toThrow(/never started/);
  });

  it('rolls back a transaction that throws', () => {
    expect(() =>
      ledger.transaction(() => {
        ledger.db.prepare(`update releases set status = 'shipped'`).run();
        throw new Error('crash');
      }),
    ).toThrow('crash');
    expect(ledger.getRelease(releaseId)?.status).toBe('active');
  });

  it('records the basis of a plan and refreshes it on upsert', () => {
    expect(ledger.getRelease(releaseId)).toMatchObject({ basis: null, reopenedAt: null });
    ledger.upsertRelease({ repo: REPO, version: '1.6.0', baseTag: 'v1.5.4', basis: { headSha: 'abc', prs: [29, 27] } });
    expect(ledger.getRelease(releaseId)?.basis).toEqual({ headSha: 'abc', prs: [27, 29] });
    ledger.upsertRelease({ repo: REPO, version: '1.6.0', baseTag: 'v1.5.4' });
    expect(ledger.getRelease(releaseId)?.basis).toEqual({ headSha: 'abc', prs: [27, 29] });
  });

  it('re-opens a refused release: active again on the new basis, every step pending', () => {
    ledger.beginStep(releaseId, 'scout.plan', 1);
    ledger.completeStep(releaseId, 'scout.plan', { plan: 1 });
    ledger.beginStep(releaseId, 'prover.verify', 6);
    ledger.refuseStep(releaseId, 'prover.verify', { reason: 'tests fail' });

    const reopened = ledger.reopenRelease(releaseId, { headSha: 'def', prs: [27, 29] });
    expect(reopened).toMatchObject({ status: 'active', basis: { headSha: 'def', prs: [27, 29] } });
    expect(reopened.reopenedAt).not.toBeNull();
    expect(ledger.getSteps(releaseId).every((step) => step.status === 'pending' && step.attempt === 0 && step.detail === null)).toBe(true);
    expect(ledger.getActiveRelease(REPO)?.releaseId).toBe(releaseId);
  });

  it('never re-opens a shipped release', () => {
    ledger.setReleaseStatus(releaseId, 'shipped');
    expect(() => ledger.reopenRelease(releaseId, { headSha: 'def', prs: [] })).toThrow(/shipped/);
    expect(ledger.getRelease(releaseId)?.status).toBe('shipped');
  });

  it('returns the newest active release of a repo', () => {
    ledger.upsertRelease({ repo: REPO, version: '1.7.0', baseTag: 'v1.6.0' });
    expect(ledger.getActiveRelease(REPO)?.version).toBe('1.7.0');
    expect(ledger.getActiveRelease('other/repo')).toBeUndefined();
  });
});

describe('ledger on disk', () => {
  it('adds the basis columns to a ledger written before them; old rows read as basis unknown', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ship-night-ledger-'));
    try {
      const path = join(dir, 'ledger.db');
      const old = new DatabaseSync(path);
      old.exec(`create table releases (release_id text primary key, repo text, version text, base_tag text, status text, created_at text, updated_at text);
        insert into releases values ('${REPO}@v1.6.0', '${REPO}', '1.6.0', 'v1.5.4', 'refused', 't', 't');`);
      old.close();

      const ledger = openLedger(path);
      expect(ledger.getRelease(`${REPO}@v1.6.0`)).toMatchObject({ status: 'refused', basis: null, reopenedAt: null });
      ledger.close();
      // Opening again finds the columns in place.
      openLedger(path).close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists across reopen in WAL mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ship-night-ledger-'));
    try {
      const path = join(dir, 'state', 'ledger.db');
      const first = openLedger(path);
      const { releaseId } = first.upsertRelease({ repo: REPO, version: '2.0.0', baseTag: 'v1.6.0' });
      first.beginStep(releaseId, 'scout.plan', 1);
      expect(first.db.prepare('pragma journal_mode').get()).toEqual({ journal_mode: 'wal' });
      first.close();

      const second = openLedger(path);
      expect(second.firstUnfinishedStep(releaseId)).toMatchObject({ step: 'scout.plan', status: 'running' });
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
