import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RefusedError } from '../../src/errors.js';
import type { EffectContext } from '../../src/github/context.js';
import { ensureMerged, ensureRefusalNotice, ensureReleasePr, REFUSED_LABEL } from '../../src/github/prs.js';
import { ensureDraftRelease } from '../../src/github/releases.js';
import { ensureTag } from '../../src/github/tags.js';
import type { PullRequest } from '../../src/github/client.js';
import { findEffect, recordEffect } from '../../src/ledger/effects.js';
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

    it('reuses a merged PR with the same head instead of opening a second', async () => {
      const merged = Object.assign(github.seedPr(prInput.head), { state: 'closed', merged: true, mergeCommitSha: 'on-main' });
      await expect(ensureReleasePr(ctx, prInput)).resolves.toEqual({ value: merged.number, source: 'remote' });
      expect(github.writes.createPr).toBe(0);
    });

    it('reuses an open PR with the same head', async () => {
      const open = github.seedPr(prInput.head);
      await expect(ensureReleasePr(ctx, prInput)).resolves.toEqual({ value: open.number, source: 'remote' });
      expect(github.writes.createPr).toBe(0);
    });

    describe('when main was force-reset below a merged PR with the same head', () => {
      let warnings: string[];
      let stale: PullRequest;

      beforeEach(() => {
        warnings = [];
        ctx = { ...ctx, warn: (message) => warnings.push(message) };
        stale = Object.assign(github.seedPr(prInput.head), { state: 'closed', merged: true, mergeCommitSha: 'rewritten-away' });
        github.offBase.add('rewritten-away');
      });

      it('ignores it, warns and opens a new PR', async () => {
        const result = await ensureReleasePr(ctx, prInput);
        expect(result.source).toBe('created');
        expect(result.value).not.toBe(stale.number);
        expect(github.writes.createPr).toBe(1);
        expect(warnings).toEqual([
          `ignoring merged PR #${stale.number}: its merge commit is no longer on main (history was rewritten)`,
        ]);
        expect(findEffect(ledger, { repo: 'acme/widgets', version: '2.0.0', type: 'release_pr' })?.externalId).toBe(String(result.value));
      });

      it('after a crash between createPr and the ledger write, reuses the new PR, not the stale one', async () => {
        github.crashAfterWrite('createPr');
        await expect(ensureReleasePr(ctx, prInput)).rejects.toThrow(SimulatedCrash);
        await expect(ensureReleasePr(ctx, prInput)).resolves.toEqual({ value: github.prs.at(-1)?.number, source: 'remote' });
        expect(github.writes.createPr).toBe(1);
      });

      it('replaces a ledger row that points at it', async () => {
        recordEffect(ledger, { repo: 'acme/widgets', version: '2.0.0', type: 'release_pr' }, String(stale.number));
        const fresh = await ensureReleasePr(ctx, prInput);
        expect(fresh.source).toBe('created');
        expect(fresh.value).not.toBe(stale.number);
        expect(warnings).toEqual([
          `ignoring merged PR #${stale.number}: its merge commit is no longer on main (history was rewritten)`,
        ]);
        expect(findEffect(ledger, { repo: 'acme/widgets', version: '2.0.0', type: 'release_pr' })?.externalId).toBe(String(fresh.value));
      });
    });

    it('opens a fresh PR when the only PR with the same head was closed without merging', async () => {
      const closed = Object.assign(github.seedPr(prInput.head), { state: 'closed' });
      const result = await ensureReleasePr(ctx, prInput);
      expect(result.source).toBe('created');
      expect(result.value).not.toBe(closed.number);
      expect(github.writes.createPr).toBe(1);
      expect(findEffect(ledger, { repo: 'acme/widgets', version: '2.0.0', type: 'release_pr' })?.externalId).toBe(String(result.value));
    });

    describe('when the ledger records a PR the operator closed without merging', () => {
      let warnings: string[];
      let closedNumber: number;

      beforeEach(async () => {
        warnings = [];
        ctx = { ...ctx, warn: (message) => warnings.push(message) };
        closedNumber = (await ensureReleasePr(ctx, prInput)).value;
        Object.assign(await github.getPr(closedNumber), { state: 'closed' });
      });

      it('warns, opens a fresh PR and points the ledger row at it', async () => {
        const fresh = await ensureReleasePr(ctx, prInput);
        expect(fresh.source).toBe('created');
        expect(fresh.value).not.toBe(closedNumber);
        expect(warnings).toEqual([expect.stringContaining(`#${closedNumber} was closed without merging`)]);
        expect(findEffect(ledger, { repo: 'acme/widgets', version: '2.0.0', type: 'release_pr' })?.externalId).toBe(String(fresh.value));
        await expect(ensureReleasePr(ctx, prInput)).resolves.toEqual({ value: fresh.value, source: 'ledger' });
        expect(github.writes.createPr).toBe(2);
      });

      it('after a crash between the fresh createPr and the ledger update, reuses the fresh PR', async () => {
        github.crashAfterWrite('createPr');
        await expect(ensureReleasePr(ctx, prInput)).rejects.toThrow(SimulatedCrash);
        const fresh = await ensureReleasePr(ctx, prInput);
        expect(fresh).toEqual({ value: github.prs.at(-1)?.number, source: 'remote' });
        expect(github.writes.createPr).toBe(2);
      });

      it('keeps a recorded PR that is open or merged', async () => {
        Object.assign(await github.getPr(closedNumber), { merged: true, mergeCommitSha: 'on-main' });
        await expect(ensureReleasePr(ctx, prInput)).resolves.toEqual({ value: closedNumber, source: 'ledger' });
        expect(warnings).toEqual([]);
      });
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

    it('refuses a PR merged into a history main no longer has, and merges nothing', async () => {
      const pr = Object.assign(github.seedPr(prInput.head, 'proven-sha'), { state: 'closed', merged: true, mergeCommitSha: 'gone' });
      github.offBase.add('gone');
      await expect(ensureMerged(ctx, pr.number, 'proven-sha')).rejects.toThrow(RefusedError);
      expect(github.writes.markReadyAndMerge).toBe(0);
      expect(findEffect(ledger, { repo: ctx.repo, version: ctx.version, type: 'merge' })).toBeUndefined();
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
