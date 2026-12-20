import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Proof } from '../../src/agents/prover.js';
import { countRestarts, loadBriefData, renderMorningBrief, writeMorningBrief, type BriefData } from '../../src/brief/morning.js';
import { openLedger, type Ledger } from '../../src/ledger/store.js';
import { issue } from '../fakes/sonar.js';
import { samplePlan } from '../helpers/plan.js';

const NOW = new Date('2026-12-20T06:00:00Z');

const passed: Proof = {
  prNumber: 101,
  headSha: 'commit-2',
  gate: { status: 'OK', conditions: [] },
  issuesBefore: [issue(), issue({ key: 'AX2', line: 30 })],
  issuesAfter: [],
  tests: { ok: true, command: 'pnpm vitest run', exitCode: 0, outputTail: '' },
  rounds: [
    {
      round: 1,
      issues: [issue()],
      allowedFiles: ['src/query.ts'],
      summary: 'fixed',
      changedFiles: ['src/query.ts'],
      commitSha: 'commit-2',
      gate: 'OK',
      issuesAfter: 0,
      testsOk: true,
    },
  ],
  verdict: 'pass',
  reason: 'quality gate OK and tests pass after 1 repair round(s)',
};

function sampleData(): BriefData {
  const plan = samplePlan();
  return {
    repo: 'acme/widgets',
    generatedAt: NOW,
    restarts: 2,
    releases: [
      {
        version: '2.0.0',
        status: 'shipped',
        createdAt: '2026-12-20T01:00:00.000Z',
        updatedAt: '2026-12-20T02:17:00.000Z',
        plan,
        pr: { number: 101, url: 'https://github.com/acme/widgets/pull/101' },
        proof: passed,
        outcome: {
          verdict: 'shipped',
          prNumber: 101,
          mergeSha: 'merge-sha',
          tag: 'v2.0.0',
          releaseUrl: 'https://github.com/acme/widgets/releases/tag/v2.0.0',
        },
      },
      {
        version: '2.0.1',
        status: 'refused',
        createdAt: '2026-12-20T03:00:00.000Z',
        updatedAt: '2026-12-20T03:40:00.000Z',
        pr: { number: 102, url: 'https://github.com/acme/widgets/pull/102' },
        proof: { ...passed, verdict: 'refused', gate: { status: 'ERROR', conditions: [] }, issuesAfter: [issue()], rounds: [], reason: 'quality gate ERROR (new_coverage) with no new issue to repair' },
        outcome: { verdict: 'refused', prNumber: 102, reason: 'quality gate ERROR (new_coverage) with no new issue to repair' },
      },
    ],
  };
}

describe('morning brief', () => {
  it('renders every section from the data', () => {
    expect(renderMorningBrief(sampleData())).toMatchSnapshot();
  });

  it('lists changed exports the type checker could not judge under Risky', () => {
    const data = sampleData();
    const [release] = data.releases;
    const pr = release?.plan?.prs[0];
    if (!pr) {
      throw new Error('sample plan has no PR');
    }
    pr.apiDiff = {
      ...pr.apiDiff,
      changed: [
        { name: 'Parser', compatible: false, decidedBy: 'text', reason: 'class changes are breaking unless identical', before: 'a', after: 'b' },
        { name: 'join', compatible: true, decidedBy: 'checker', before: 'c', after: 'd' },
      ],
    };
    const markdown = renderMorningBrief(data);
    expect(markdown).toContain('could not judge 1 changed export(s)');
    expect(markdown).toContain('#12 `Parser` (class changes are breaking unless identical)');
    expect(markdown).not.toContain('`join`');
  });

  it('renders a quiet night', () => {
    const markdown = renderMorningBrief({ repo: 'acme/widgets', generatedAt: NOW, restarts: 0, releases: [] });
    expect(markdown).toContain('- Nothing shipped.');
    expect(markdown).toContain('- Nothing refused.');
    expect(markdown).toContain('- Nothing. Go back to sleep.');
  });

  it('counts restarts from process starts in the jsonl log, ignoring junk lines', () => {
    const start = JSON.stringify({ agent: 'system', message: 'process started' });
    expect(countRestarts([start, '{oops', JSON.stringify({ agent: 'scout', message: 'process started' }), start, start].join('\n'))).toBe(2);
    expect(countRestarts('')).toBe(0);
  });

  describe('loadBriefData', () => {
    let root: string;
    let ledger: Ledger;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'ship-night-brief-'));
      ledger = openLedger(':memory:', { now: () => NOW });
    });

    afterEach(() => {
      ledger.close();
      rmSync(root, { recursive: true, force: true });
    });

    it('reads agent outputs from step details and the restart count from the jsonl, then writes the brief', () => {
      const data = sampleData();
      const release = ledger.upsertRelease({ repo: 'acme/widgets', version: '2.0.0', baseTag: 'v1.4.0' });
      const finish = (step: string, stepNo: number, detail: unknown): void => {
        ledger.beginStep(release.releaseId, step, stepNo);
        ledger.completeStep(release.releaseId, step, detail);
      };
      finish('scout.plan', 1, data.releases[0]?.plan);
      finish('shipper.open_pr', 5, data.releases[0]?.pr);
      ledger.beginStep(release.releaseId, 'prover.verify', 6);
      ledger.refuseStep(release.releaseId, 'prover.verify', { reason: 'gate stayed red' });
      const jsonlPath = join(root, 'night-shift.jsonl');
      writeFileSync(jsonlPath, `${JSON.stringify({ agent: 'system', message: 'process started' })}\n`.repeat(3));

      const loaded = loadBriefData({ ledger, repo: 'acme/widgets', jsonlPath, now: NOW });
      expect(loaded.restarts).toBe(2);
      expect(loaded.releases).toEqual([
        expect.objectContaining({ version: '2.0.0', status: 'refused', refusal: 'gate stayed red', pr: data.releases[0]?.pr }),
      ]);

      const path = join(root, 'reports', 'morning.md');
      const markdown = writeMorningBrief(path, loaded);
      expect(readFileSync(path, 'utf8')).toBe(markdown);
      expect(markdown).toContain('- **v2.0.0**: gate stayed red.');
    });

    it('leaves out releases last touched before the window', () => {
      ledger.upsertRelease({ repo: 'acme/widgets', version: '1.0.0', baseTag: 'v0.9.0' });
      const later = new Date(NOW.getTime() + 48 * 3_600_000);
      expect(loadBriefData({ ledger, repo: 'acme/widgets', jsonlPath: join(root, 'missing.jsonl'), now: later }).releases).toEqual([]);
    });
  });
});
