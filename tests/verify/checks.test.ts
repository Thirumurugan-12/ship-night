import { describe, expect, it } from 'vitest';
import {
  bumpLevel,
  briefShipping,
  CHECK_NAMES,
  exitCode,
  formatDuration,
  formatLead,
  formatResult,
  levelOf,
  releaseIdOf,
  runChecks,
  versionOf,
  type CheckResult,
} from '../../src/verify/checks.js';
import { loadRun } from '../../src/verify/runlog.js';
import { at, ev, goodEvents, GOOD_SUPERVISOR, plan, proof, ship, writeRun, type Event, type RunFixture } from './fixture.js';

function results(name: string, fixture: RunFixture = {}): Map<string, CheckResult> {
  return new Map(runChecks(loadRun(writeRun(name, fixture))).map((result) => [result.check, result]));
}

function result(check: string, fixture: RunFixture = {}, name = '6h-fixture'): CheckResult {
  const found = results(name, fixture).get(check);
  if (!found) throw new Error(`no ${check} result`);
  return found;
}

/** The clean events with one event replaced or dropped by a predicate. */
function editEvents(edit: (event: Event) => Event | null): Event[] {
  return goodEvents().flatMap((event) => {
    const edited = edit(event);
    return edited === null ? [] : [edited];
  });
}

const isStep = (event: Event, step: string, status: string): boolean => event.step === step && event.status === status;

describe('formatting helpers', () => {
  it('formats durations the README way', () => {
    expect(formatDuration((6 * 60 + 26) * 60_000 + 24_000)).toBe('6 h 26 min');
    expect(formatDuration(17 * 60_000 + 28_000)).toBe('17 min 28 s');
    expect(formatDuration(10 * 60_000)).toBe('10 min');
    expect(formatDuration(15_000)).toBe('15 s');
    expect(formatDuration(-5)).toBe('0 s');
    expect(formatLead(14)).toBe('14 ms');
    expect(formatLead(90_000)).toBe('1 min 30 s');
  });

  it('prints one line per result', () => {
    expect(formatResult({ run: 'r', check: 'c', verdict: 'PASS', evidence: 'e' })).toBe('PASS  r  c  e');
  });

  it('normalises versions, release ids and levels', () => {
    expect(versionOf('owner/repo@v2.0.0')).toBe('v2.0.0');
    expect(versionOf('2.1.0')).toBe('v2.1.0');
    expect(versionOf('v1.0.0-rc.1')).toBe('v1.0.0-rc.1');
    expect(versionOf(null)).toBeUndefined();
    expect(versionOf('nothing')).toBeUndefined();
    expect(releaseIdOf('https://github.com/o/r/releases/tag/untagged-12/')).toBe('untagged-12');
    expect([levelOf('breaking'), levelOf('feat'), levelOf('patch'), levelOf('chore'), levelOf(undefined)]).toEqual([3, 2, 1, 0, 0]);
    expect([bumpLevel('1.0.0', '2.0.0'), bumpLevel('1.0.0', '1.1.0'), bumpLevel('1.0.0', '1.0.1')]).toEqual([3, 2, 1]);
    expect([bumpLevel('1.0.0', '1.0.0'), bumpLevel('', '1.0.0')]).toEqual([0, 0]);
  });

  it('exits 1 only when something failed', () => {
    const base = { run: 'r', check: 'c', evidence: '' };
    expect(exitCode([{ ...base, verdict: 'PASS' }, { ...base, verdict: 'SKIP' }])).toBe(0);
    expect(exitCode([{ ...base, verdict: 'PASS' }, { ...base, verdict: 'FAIL' }])).toBe(1);
  });
});

describe('a clean run', () => {
  it('passes every check, in order', () => {
    const all = runChecks(loadRun(writeRun('6h-fixture')));
    expect(all.map((r) => r.check)).toEqual(CHECK_NAMES);
    expect(all.filter((r) => r.verdict !== 'PASS')).toEqual([]);
  });

  it('reports what it measured', () => {
    const all = results('6h-fixture');
    expect(all.get('unattended-span')?.evidence).toContain('6 h 40 min; longest stretch with no human action 6 h 40 min');
    expect(all.get('heartbeats')?.evidence).toMatch(/^40 heartbeat\(s\); largest gap between consecutive events 10 min/);
    expect(all.get('pull-the-plug')?.evidence).toContain('(scheduled kill -9): restarted 2026-12-21T03:20:15Z, 15 s later');
    expect(all.get('no-duplicates')?.evidence).toMatch(/^1 version\(s\), 1 PR\(s\) \(#10\), 1 tag\(s\), 1 release\(s\)/);
    expect(all.get('gates-before-merge')?.evidence).toContain('v2.0.0 proof at 2026-12-21T00:02:00.000Z, merge step 6 s later');
    expect(all.get('code-over-label')?.evidence).toBe(
      '1 of 1 planned release(s) overruled the label: v2.0.0 (labels said fix, planned breaking; #9 labelled fix, code breaking: removed foo; added bar)',
    );
    expect(all.get('brief-agrees')?.evidence).toContain('v2.0.0');
  });
});

describe('unattended span', () => {
  it('fails a 6h folder that ran under six hours', () => {
    const short = goodEvents().filter((event) => Date.parse(String(event.ts)) <= Date.parse(at(300)));
    const found = result('unattended-span', { events: short });
    expect(found.verdict).toBe('FAIL');
    expect(found.evidence).toMatch(/^under 6 h 0 min: .*5 h 0 min/);
    expect(result('unattended-span', { events: short }, 'short-night').verdict).toBe('PASS');
  });

  it('splits the stretch at a hand start and at a signal', () => {
    const events = [...goodEvents(), ev(100, { message: 'SIGTERM received, releasing the lock' }), ev(101, { message: 'process started' })];
    const found = result('unattended-span', { events });
    expect(found.verdict).toBe('FAIL');
    expect(found.evidence).toContain('longest stretch with no human action 4 h 59 min from 2026-12-21T01:41:00Z (2 human action(s)');
  });

  it('counts every start as a human action without a supervisor log', () => {
    const found = result('unattended-span', { supervisor: null });
    expect(found.verdict).toBe('FAIL');
    expect(found.evidence).toContain('no supervisor.log: every process start');
  });

  it('fails on unreadable lines and on an empty log', () => {
    const lines = goodEvents().map((event) => JSON.stringify(event));
    const broken = [lines[0], 'not json', '{"message":"no ts"}', ...lines.slice(1)].join('\n');
    const found = result('unattended-span', { events: broken });
    expect(found.verdict).toBe('FAIL');
    expect(found.evidence).toContain('night-shift.jsonl line 2 is not JSON; night-shift.jsonl line 3 has no valid ts');
    expect(result('unattended-span', { events: '' }).verdict).toBe('FAIL');
    expect(result('heartbeats', { events: '' }).verdict).toBe('FAIL');
  });
});

describe('heartbeats', () => {
  it('reports the largest gap without failing on it', () => {
    const events = goodEvents().filter((event) => !(event.message === 'heartbeat' && [150, 160].includes((Date.parse(String(event.ts)) - Date.parse(at(0))) / 60_000)));
    const found = result('heartbeats', { events });
    expect(found.verdict).toBe('PASS');
    expect(found.evidence).toBe('38 heartbeat(s); largest gap between consecutive events 30 min (2026-12-21T02:20:00Z to 2026-12-21T02:50:00Z)');
    expect(result('heartbeats', { events: [ev(0, { message: 'heartbeat' })] }).evidence).toBe('1 heartbeat(s); only one event');
  });
});

describe('pull the plug', () => {
  const lines = GOOD_SUPERVISOR.split('\n');

  it('skips without a supervisor log and passes without kills', () => {
    expect(result('pull-the-plug', { supervisor: null })).toMatchObject({ verdict: 'SKIP', evidence: 'no supervisor.log' });
    expect(result('pull-the-plug', { supervisor: [lines[0], lines[4]].join('\n') }).verdict).toBe('PASS');
  });

  it('fails a slow restart and a missing one', () => {
    const slow = [lines[0], lines[2], `${at(203).slice(0, 19)}Z supervisor: starting crew`].join('\n');
    expect(result('pull-the-plug', { supervisor: slow })).toMatchObject({ verdict: 'FAIL' });
    expect(result('pull-the-plug', { supervisor: slow }).evidence).toContain('exit 137: restarted 2026-12-21T03:23:00Z, 3 min later (limit 2 min)');
    const never = [lines[0], lines[2]].join('\n');
    expect(result('pull-the-plug', { supervisor: never }).evidence).toBe('1 kill(s): 2026-12-21T03:20:00Z exit 137: never restarted');
  });

  it('records unreadable supervisor lines', () => {
    const run = loadRun(writeRun('x', { supervisor: `${GOOD_SUPERVISOR}\ngarbage` }));
    expect(run.problems).toEqual(['supervisor.log line 6 has no timestamp']);
  });
});

describe('no duplicates', () => {
  it('fails a second PR, tag or release for one version', () => {
    const events = [
      ...goodEvents(),
      ev(5, { release_id: 'owner/repo@v2.0.0', step: 'shipper.open_pr', status: 'done', detail: { number: 7 } }),
      ev(6, {
        release_id: 'owner/repo@v2.0.0',
        step: 'shipper.merge_tag_release',
        status: 'done',
        detail: { ...ship(), prNumber: 7, tag: 'v2.0.1', releaseUrl: 'https://x/releases/tag/untagged-99' },
      }),
    ];
    const found = result('no-duplicates', { events });
    expect(found.verdict).toBe('FAIL');
    expect(found.evidence).toBe(
      'v2.0.0 has PRs #7, #10; v2.0.0 has tags v2.0.0, v2.0.1; v2.0.0 has releases untagged-99, untagged-1234; v2.0.0 was tagged v2.0.1',
    );
  });

  it('fails a PR claimed by two versions, from the run folders too', () => {
    const attempts = {
      'run-a': { plan: plan(), pr: { number: 10 } },
      'run-b': { plan: { ...plan(), nextVersion: '2.0.1' }, pr: { number: 10 } },
    };
    expect(result('no-duplicates', { attempts }).evidence).toBe('PR #10 belongs to v2.0.0, v2.0.1');
  });

  it('passes a run with no release PRs', () => {
    expect(result('no-duplicates', { events: [ev(0, { message: 'process started' })], attempts: {} }).evidence).toBe('no release PRs recorded');
  });
});

describe('gates before merge', () => {
  it('fails a shipped release whose last proof did not pass', () => {
    const gateRed = editEvents((e) => (isStep(e, 'prover.verify', 'done') ? { ...e, detail: { ...proof(), gate: { status: 'ERROR' } } } : e));
    expect(result('gates-before-merge', { events: gateRed }).evidence).toContain('v2.0.0: last proof before the merge (2026-12-21T00:02:00Z) says SonarQube gate ERROR');
    const testsRed = editEvents((e) => (isStep(e, 'prover.verify', 'done') ? { ...e, detail: { ...proof(), tests: { ok: false } } } : e));
    expect(result('gates-before-merge', { events: testsRed }).evidence).toContain('says tests did not pass');
    const refused = editEvents((e) => (isStep(e, 'prover.verify', 'done') ? { ...e, detail: { ...proof(), verdict: 'refused' } } : e));
    expect(result('gates-before-merge', { events: refused }).evidence).toContain('says proof verdict refused');
  });

  it('fails without a proof, or when the merge step began before the proof', () => {
    const noProof = editEvents((e) => (e.step === 'prover.verify' ? null : e));
    expect(result('gates-before-merge', { events: noProof }).evidence).toContain('v2.0.0: shipped at 2026-12-21T00:03:00Z with no proof event');
    const early = editEvents((e) => (isStep(e, 'shipper.merge_tag_release', 'running') ? { ...e, ts: at(1.8) } : e));
    expect(result('gates-before-merge', { events: early })).toMatchObject({
      verdict: 'FAIL',
      evidence: 'v2.0.0: no merge step started after the proof at 2026-12-21T00:02:00Z',
    });
  });

  it('cross-checks the run folders', () => {
    const mismatch = { 'run-a': { plan: plan(), proof: { ...proof(), prNumber: 11 }, ship: ship() } };
    expect(result('gates-before-merge', { attempts: mismatch }).evidence).toBe('run-a (v2.0.0): proof is for PR #11, shipped PR #10');
    const missing = { 'run-a': { plan: plan(), ship: ship() } };
    expect(result('gates-before-merge', { attempts: missing }).evidence).toBe('run-a (v2.0.0) shipped with no proof');
    const unseen = { 'run-a': { plan: { ...plan(), nextVersion: '3.0.0' }, proof: proof(), ship: { ...ship(), tag: 'v3.0.0' } } };
    expect(result('gates-before-merge', { attempts: unseen }).evidence).toBe('run-a (v3.0.0) shipped but the events never show it');
  });

  it('skips when nothing shipped', () => {
    const events = editEvents((e) => (e.step === 'shipper.merge_tag_release' ? null : e));
    expect(result('gates-before-merge', { events, attempts: {} })).toMatchObject({ verdict: 'SKIP', evidence: 'no release reached ship' });
  });
});

describe('code over label', () => {
  it('fails a plan that ignored the API evidence', () => {
    const ignored = { ...plan(), nextVersion: '1.0.1' };
    const events = editEvents((e) => (isStep(e, 'scout.plan', 'done') ? { ...e, detail: ignored } : e));
    expect(result('code-over-label', { events, attempts: {} })).toMatchObject({
      verdict: 'FAIL',
      evidence: 'API evidence ignored: v1.0.1 planned fix but #9 shows breaking (removed foo; added bar)',
    });
  });

  it('reads plans from run folders and counts releases the labels agreed with', () => {
    const agreed = {
      ...plan(),
      nextVersion: '1.1.0',
      prs: [{ number: 3, label: 'feature', evidence: 'feature', apiDiff: { added: [] } }],
    };
    const events = editEvents((e) => (e.step === 'scout.plan' ? null : e));
    const found = result('code-over-label', { events, attempts: { 'run-a': { plan: plan() }, 'run-b': { plan: agreed } } });
    expect(found.evidence).toMatch(/^1 of 2 planned release\(s\) overruled the label: v2\.0\.0 /);
  });

  it('names a release overruled without PR evidence, and skips without plans', () => {
    const bare = { currentVersion: '1.0.0', nextVersion: '1.1.0', prs: [{ number: 4, label: 'fix', evidence: 'fix' }] };
    expect(result('code-over-label', { attempts: { 'run-a': { plan: bare } }, events: [] }).evidence).toContain(
      'v1.1.0 (labels said fix, planned feature; no PR evidence recorded)',
    );
    expect(result('code-over-label', { attempts: {}, events: [ev(0, { message: 'process started' })] }).verdict).toBe('SKIP');
  });
});

describe('morning brief agrees', () => {
  it('reads only top-level Shipping bullets', () => {
    expect(briefShipping('## Shipping\n- **v1.0.0** x\n  - **v9.0.0** nested\n## Risky\n- **v2.0.0**')).toEqual(['v1.0.0']);
    expect(briefShipping('# nothing')).toBeNull();
  });

  it('skips without a brief and fails without a Shipping section', () => {
    expect(result('brief-agrees', { brief: null }).verdict).toBe('SKIP');
    expect(result('brief-agrees', { brief: '# Morning brief\n' }).evidence).toBe('morning-brief.md has no "## Shipping" section');
  });

  it('fails when the brief and the events disagree either way', () => {
    const found = result('brief-agrees', { brief: '## Shipping\n- **v2.1.0** from v2.0.0\n' });
    expect(found).toMatchObject({
      verdict: 'FAIL',
      evidence: 'in the brief but not shipped in the events: v2.1.0; shipped in the events but not in the brief: v2.0.0',
    });
  });
});

describe('missing inputs', () => {
  it('skips event checks without a night-shift.jsonl', () => {
    const all = runChecks(loadRun(writeRun('6h-fixture', { events: null })));
    expect(all.filter((r) => r.verdict === 'SKIP').map((r) => r.check)).toEqual(CHECK_NAMES.filter((name) => name !== 'pull-the-plug'));
    expect(all.find((r) => r.check === 'pull-the-plug')?.verdict).toBe('PASS');
  });
});
