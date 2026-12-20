import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RefusedError } from '../../src/errors.js';
import type { EffectContext } from '../../src/github/context.js';
import { ensureMerged, ensureRefusalNotice, ensureReleasePr, REFUSED_LABEL } from '../../src/github/prs.js';
import { ensureDraftRelease } from '../../src/github/releases.js';
import { ensureTag } from '../../src/github/tags.js';
import { findEffect } from '../../src/ledger/effects.js';
import { openLedger, type Ledger } from '../../src/ledger/store.js';
import { FakeGitHub, SimulatedCrash } from '../fakes/github.js';

const prInput = { head: 'release/v2.0.0', base: 'main', title: 'chore(release): v2.0.0', body: 'notes' };
const releaseInput = { tag: 'v2.0.0', name: 'v2.0.0', body: 'notes', targetSha: 'merge-sha' };

describe('idempotent GitHub effects', () => {
  let ledger: Ledger;
  let github: FakeGitHub;
  let ctx: EffectContext;

  beforeEach(() => {
    ledger = openLedger(':memory:');
    github = new FakeGitHub();
    ctx = { ledger, github, repo: 'acme/widgets', version: '2.0.0' };
  });

  afterEach(() => ledger.close());

  describe('ensureReleasePr', () => {
    it('opens one draft PR and reuses it from the ledger afterwards', async () => {
      const first = await ensureReleasePr(ctx, prInput);
      expect(first.source).toBe('created');
      expect(github.prs[0]?.draft).toBe(true);
      await expect(ensureReleasePr(ctx, prInput)).resolves.toEqual({ value: first.value, source: 'ledger' });
      expect(github.writes.createPr).toBe(1);
    });

    it('after a crash between createPr and the ledger write, reuses the PR on the next run', async () => {
      github.crashAfterWrite('createPr');
      await expect(ensureReleasePr(ctx, prInput)).rejects.toThrow(SimulatedCrash);
      const second = await ensureReleasePr(ctx, prInput);
      expect(second).toEqual({ value: github.prs[0]?.number, source: 'remote' });
      expect(github.writes.createPr).toBe(1);
    });

    it('reuses a closed PR with the same head instead of opening a second', async () => {
      Object.assign(github.seedPr(prInput.head), { state: 'closed' });
      await expect(ensureReleasePr(ctx, prInput)).resolves.toMatchObject({ source: 'remote' });
      expect(github.writes.createPr).toBe(0);
    });
  });

  describe('ensureMerged', () => {
    it('after a crash between merge and the ledger write, does not merge again', async () => {
      const pr = github.seedPr(prInput.head, 'proven-sha');
      github.crashAfterWrite('markReadyAndMerge');
      await expect(ensureMerged(ctx, pr.number, 'proven-sha')).rejects.toThrow(SimulatedCrash);
      await expect(ensureMerged(ctx, pr.number, 'proven-sha')).resolves.toEqual({ value: `merge-of-${pr.number}`, source: 'remote' });
      expect(github.writes.markReadyAndMerge).toBe(1);
    });

    it('never merges a head other than the proven one', async () => {
      const pr = github.seedPr(prInput.head, 'pushed-after-proof');
      await expect(ensureMerged(ctx, pr.number, 'proven-sha')).rejects.toThrow(/not proven-sha/);
    });
  });

  describe('ensureTag', () => {
    it('after a crash between createTag and the ledger write, does not create it again', async () => {
      github.crashAfterWrite('createTag');
      await expect(ensureTag(ctx, 'v2.0.0', 'merge-sha')).rejects.toThrow(SimulatedCrash);
      await expect(ensureTag(ctx, 'v2.0.0', 'merge-sha')).resolves.toEqual({ value: 'merge-sha', source: 'remote' });
      expect(github.writes.createTag).toBe(1);
    });

    it('refuses when the tag already exists on a different commit, and never moves it', async () => {
      github.tags.push({ name: 'v2.0.0', sha: 'someone-elses-sha' });
      await expect(ensureTag(ctx, 'v2.0.0', 'merge-sha')).rejects.toThrow(RefusedError);
      await expect(ensureTag(ctx, 'v2.0.0', 'merge-sha')).rejects.toThrow(/someone-elses-sha/);
      expect(github.writes.createTag).toBe(0);
      expect(github.tags).toEqual([{ name: 'v2.0.0', sha: 'someone-elses-sha' }]);
    });
  });

  describe('ensureDraftRelease', () => {
    it('after a crash between createDraftRelease and the ledger write, reuses the draft', async () => {
      github.crashAfterWrite('createDraftRelease');
      await expect(ensureDraftRelease(ctx, releaseInput)).rejects.toThrow(SimulatedCrash);
      const second = await ensureDraftRelease(ctx, releaseInput);
      expect(second).toEqual({ value: 'https://github.com/acme/widgets/releases/tag/v2.0.0', source: 'remote' });
      expect(github.writes.createDraftRelease).toBe(1);
      expect(findEffect(ledger, { repo: ctx.repo, version: ctx.version, type: 'draft_release' })?.externalId).toBe(second.value);
    });
  });

  describe('ensureRefusalNotice', () => {
    it('comments and labels once, even when killed after labelling', async () => {
      const pr = github.seedPr(prInput.head);
      github.crashAfterWrite('addLabel');
      await expect(ensureRefusalNotice(ctx, pr.number, 'gate red')).rejects.toThrow(SimulatedCrash);
      await expect(ensureRefusalNotice(ctx, pr.number, 'gate red')).resolves.toMatchObject({ source: 'remote' });
      expect(pr.labels).toEqual([REFUSED_LABEL]);
      expect(github.comments).toHaveLength(1);
    });
  });
});
