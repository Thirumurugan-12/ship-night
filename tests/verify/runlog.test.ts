import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runChecks } from '../../src/verify/checks.js';
import { discoverRuns, loadRun } from '../../src/verify/runlog.js';
import { writeRun } from './fixture.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SIX_HOUR_RUN = join(ROOT, 'runs', '6h-run-2026-12-21');

describe('loadRun', () => {
  it('reads events, supervisor lines, the brief and every run folder', () => {
    const run = loadRun(writeRun('6h-fixture'));
    expect(run.name).toBe('6h-fixture');
    expect(run.events?.[0]).toMatchObject({ line: 1, agent: 'system', message: 'process started', stepNo: null, detail: null });
    expect(run.supervisor?.[2]?.text).toBe('supervisor: crew exited with code 137');
    expect(run.brief).toContain('## Shipping');
    expect(run.attempts.map((a) => Object.keys(a).sort())).toEqual([['folder', 'plan', 'pr', 'proof', 'ship']]);
    expect(run.problems).toEqual([]);
  });

  it('reports unreadable artifacts and missing inputs', () => {
    const dir = writeRun('x', { events: null, supervisor: null, brief: null, attempts: { 'run-a': { plan: '[1]', pr: '{nope' } } });
    const run = loadRun(dir);
    expect(run).toMatchObject({ events: null, supervisor: null, brief: null });
    expect(run.problems).toEqual(['run-a/plan.json is not a JSON object', 'run-a/pr.json is not JSON']);
  });

  it('refuses a path that is not a directory', () => {
    expect(() => loadRun(join(tmpdir(), 'sn-verify-does-not-exist'))).toThrow(/is not a directory/);
  });
});

describe('the published fault-injection run', () => {
  it('passes every check, the plug test from its transcripts', () => {
    const run = loadRun(join(ROOT, 'runs', 'fault-injection-2026-12-22'));
    expect(run.transcripts.map((transcript) => [transcript.name, transcript.verdict, transcript.recount])).toEqual([
      ['transcript-plug-after-merge.txt', 'FAIL', false],
      ['transcript-plug-check.txt', 'PASS', true],
    ]);
    expect(run.transcripts[1]?.ignored).toEqual([expect.stringMatching(/^ignored PR #50: .*history was rewritten/) as string]);
    const results = runChecks(run);
    expect(results.filter((r) => r.verdict !== 'PASS')).toEqual([]);
    const byCheck = new Map(results.map((r) => [r.check, r.evidence]));
    expect(byCheck.get('pull-the-plug')).toMatch(/^effect merge: .*resumed v2\.1\.2 at step 7 of 8 .*final count PASS in transcript-plug-check\.txt: release PRs 1, tags 1, releases 1/);
    expect(byCheck.get('brief-agrees')).toContain('also listed: v2.1.1 (shipped in an earlier run;');
  });
});

describe('discoverRuns', () => {
  it('lists folders that hold a night-shift.jsonl, sorted', () => {
    const root = mkdtempSync(join(tmpdir(), 'sn-verify-root-'));
    for (const name of ['b-run', 'a-run', 'no-log']) mkdirSync(join(root, name));
    writeFileSync(join(root, 'b-run', 'night-shift.jsonl'), '');
    writeFileSync(join(root, 'a-run', 'night-shift.jsonl'), '');
    writeFileSync(join(root, 'stray.jsonl'), '');
    expect(discoverRuns(root)).toEqual([join(root, 'a-run'), join(root, 'b-run')]);
    expect(discoverRuns(join(root, 'missing'))).toEqual([]);
  });
});

describe('the published 6-hour run', () => {
  it('passes every check', () => {
    const results = runChecks(loadRun(SIX_HOUR_RUN));
    expect(results.filter((r) => r.verdict !== 'PASS')).toEqual([]);
    const byCheck = new Map(results.map((r) => [r.check, r.evidence]));
    expect(byCheck.get('unattended-span')).toContain('6 h 26 min');
    expect(byCheck.get('pull-the-plug')).toContain('restarted 2026-12-21T12:54:20Z, 15 s later');
    expect(byCheck.get('code-over-label')).toMatch(/^2 of 6 .*v2\.0\.0 \(.*#81 labelled fix, code breaking: removed encodeQueryItem; added encodeQueryEntry/);
    expect(byCheck.get('brief-agrees')).toContain('v1.5.5, v1.5.6, v1.6.0, v2.0.0, v2.1.0, v2.1.1');
  });

  it('passes through the npm script entry point', () => {
    const out = execFileSync(process.execPath, [join(ROOT, 'scripts', 'verify.ts'), SIX_HOUR_RUN], { encoding: 'utf8' });
    expect(out.trim().split('\n')).toHaveLength(7);
    expect(out).not.toMatch(/^(FAIL|SKIP)/m);
  });

  it('checks every folder but the dry runs when given no arguments, and exits 0', () => {
    const child = spawnSync(process.execPath, [join(ROOT, 'scripts', 'verify.ts')], { encoding: 'utf8' });
    expect(child.status).toBe(0);
    expect(child.stdout).toContain('SKIP  dry-run-2026-12-20  folder  dry run, hand-driven: run `npm run verify -- runs/dry-run-2026-12-20` to check it');
    expect(child.stdout).not.toMatch(/^(FAIL|SKIP) {2}(?!dry-run).*$/m);
  });

  it('exits 1 when a check fails', () => {
    const bad = writeRun('6h-bad', { brief: '# no sections\n' });
    const child = spawnSync(process.execPath, [join(ROOT, 'scripts', 'verify.ts'), bad, join(tmpdir(), 'sn-verify-nope')], { encoding: 'utf8' });
    expect(child.status).toBe(1);
    expect(child.stdout).toMatch(/^FAIL {2}6h-bad {2}brief-agrees {2}morning-brief\.md has no/m);
    expect(child.stdout).toMatch(/^FAIL {2}.*sn-verify-nope {2}folder {2}.*is not a directory/m);
  });
});
