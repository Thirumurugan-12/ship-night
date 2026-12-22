import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildShift,
  bumpBetween,
  bumpFor,
  loadShift,
  mergeMessages,
  parseEvents,
  parseSupervisorLog,
  plugProblem,
  readRunFolders,
  runDirTime,
} from '../../src/report/load.js';
import { plugText, problemText, problemTitle } from '../../src/report/narrative.js';
import { renderVoiceNote } from '../../src/report/voice.js';
import { parsePlugTranscript } from '../../src/verify/runlog.js';
import type { Problem } from '../../src/report/record.js';
import { DRY_RUN, FAULT_RUN, SIX_HOUR_RUN } from './runs.js';

const problem = <K extends Problem['kind']>(problems: Problem[], kind: K): Extract<Problem, { kind: K }> | undefined =>
  problems.find((item): item is Extract<Problem, { kind: K }> => item.kind === kind);

describe('loadShift on runs/6h-run-2026-12-21', () => {
  const record = loadShift(SIX_HOUR_RUN);

  it('reads the window from supervisor.log and the event log', () => {
    expect(record.name).toBe('6h-run-2026-12-21');
    expect(record.repo).toBe('Thirumurugan-12/ufo');
    expect(record.window.start).toBe('2026-12-21T09:29:04.000Z');
    expect(record.window.end).toBe('2026-12-21T15:55:30.305Z');
  });

  it('finds the six shipped releases with their versions, PRs, gates, tags and links', () => {
    expect(record.releases.map((release) => release.version)).toEqual(['1.5.5', '1.5.6', '1.6.0', '2.0.0', '2.1.0', '2.1.1']);
    expect(record.releases.every((release) => release.status === 'shipped' && release.gate === 'OK' && release.tests === 'pass')).toBe(true);
    const major = record.releases[3];
    expect(major).toMatchObject({
      version: '2.0.0',
      previousVersion: '1.6.0',
      baseTag: 'v1.6.0',
      prNumbers: [81, 82],
      labelBump: 'patch',
      chosenBump: 'major',
      releasePr: { number: 83, url: 'https://github.com/Thirumurugan-12/ufo/pull/83' },
      tag: 'v2.0.0',
      releaseUrl: 'https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-a6ddae2fa72bcb51d3e9',
      issuesBefore: 0,
      issuesAfter: 0,
      repairRounds: 0,
    });
    expect(major?.bumpReason).toContain('breaking from #81');
    expect(major?.tirion).toEqual([expect.objectContaining({ sessionId: 'sess_23895252b01594da', costUsd: 0.202721, durationMs: 22302 })]);
    expect(record.releases[0]?.prNumbers).toHaveLength(24);
    expect(record.counts).toMatchObject({ shipped: 6, refused: 0, unfinished: 0, prs: 38, overruled: 2, kills: 1, restarts: 1 });
  });

  it('puts the planted breaking change first among the risks', () => {
    expect(record.risks.map((risk) => `${risk.version}#${risk.pr.number}`)).toEqual(['2.0.0#81', '2.1.0#91']);
    expect(record.risks[0]?.pr).toMatchObject({ label: 'fix', evidence: 'breaking', overruled: true, removed: ['encodeQueryItem'] });
  });

  it('places the supervisor kill between v2.0.0 and v2.1.0 and times the restart', () => {
    expect(record.kills).toHaveLength(1);
    const kill = record.kills[0];
    expect(kill).toMatchObject({ at: '2026-12-21T12:54:05.000Z', exact: true, source: 'supervisor', placement: { kind: 'between', after: '2.0.0', before: '2.1.0' } });
    expect(Math.round((kill?.downtimeMs ?? 0) / 1000)).toBe(16);
    expect(record.restarts[0]?.resumed).toContain('took over a stale lock');
  });

  it('computes the slow last cycle and the heartbeat gaps from the events', () => {
    const slow = problem(record.problems, 'slow');
    expect(slow?.version).toBe('2.1.1');
    expect(Math.round((slow?.durationMs ?? 0) / 60_000)).toBe(55);
    expect(slow?.timeouts).toBe(2);
    expect(slow?.steps[0]?.step).toBe('shipper.merge_tag_release');
    const gaps = problem(record.problems, 'gaps');
    expect(Math.floor((gaps?.longest.durationMs ?? 0) / 60_000)).toBe(17);
    expect(gaps?.longest).toMatchObject({ from: '2026-12-21T15:00:16.478Z', version: '2.1.1' });
    expect(gaps?.longest.endedBy).toContain('timed out');
    expect(record.heartbeatGaps).toHaveLength(5);
  });

  it('collects warnings and the Tirion totals', () => {
    expect(record.counts.githubTimeouts).toBe(2);
    expect(problem(record.problems, 'issues')).toMatchObject({ level: 'warning', groups: [{ count: 4, example: expect.stringContaining('#28, #51, #40, #43') }] });
    expect(record.tirion.sessions).toBe(6);
    expect(record.tirion.costUsd).toBeCloseTo(1.276357, 6);
  });
});

describe('loadShift on runs/dry-run-2026-12-20 (no supervisor.log)', () => {
  const record = loadShift(DRY_RUN);

  it('merges attempts of a release: v1.6.0 refused, then shipped on the same PR', () => {
    const release = record.releases.find((item) => item.version === '1.6.0');
    expect(release).toMatchObject({ status: 'shipped', releasePr: { number: 28 } });
    expect(release?.attempts).toHaveLength(2);
    expect(release?.refusals[0]).toContain('tests fail');
    expect(problem(record.problems, 'refused')).toMatchObject({ version: '1.6.0', shippedLater: true });
  });

  it('keeps an abandoned release apart from the later one of the same version', () => {
    const versions = record.releases.map((release) => `${release.version}:${release.status}:${release.releasePr?.number}`);
    expect(versions).toEqual(['2.0.0:unfinished:7', '1.6.0:shipped:28', '2.0.0:shipped:31', '2.1.0:shipped:40', '2.1.1:shipped:43', '2.1.2:shipped:50']);
    expect(problem(record.problems, 'unfinished')).toMatchObject({ version: '2.0.0', prNumber: 7, attempts: 2 });
  });

  it('infers kills from processes that ended without a clean stop', () => {
    expect(record.kills).toHaveLength(6);
    expect(record.kills.filter((kill) => kill.exact)).toHaveLength(2);
    expect(record.kills.every((kill) => kill.source === 'events' && kill.placement.kind === 'during')).toBe(true);
    expect(record.kills[0]?.placement).toEqual({ kind: 'during', version: '1.6.0', step: 'prover.verify' });
    expect(record.restarts).toHaveLength(17);
    expect(record.risks[0]?.pr.number).toBe(30);
  });
});

describe('loadShift on runs/fault-injection-2026-12-22 (pull-the-plug.out and transcripts)', () => {
  const record = loadShift(FAULT_RUN);

  it('takes the injected SIGKILL as the kill and the resumed line as the restart', () => {
    expect(record.releases.map((release) => `${release.version}:${release.status}`)).toEqual(['2.1.2:shipped']);
    expect(record.kills).toEqual([
      expect.objectContaining({
        exact: true,
        cause: 'fault injection: SIGKILL after remote merge, before the ledger write',
        placement: { kind: 'during', version: '2.1.2', step: 'shipper.merge_tag_release' },
      }),
    ]);
    expect(record.restarts).toEqual([{ at: '2026-12-22T15:53:39.700Z', resumed: 'resumed v2.1.2 at step 7 of 8 (shipper.merge_tag_release)' }]);
  });

  it('says what went wrong: the plug script failed on a stale PR, then passed after the fix', () => {
    expect(record.problems.map((item) => item.kind)).toEqual(['kill', 'plug', 'issues']);
    const plug = problem(record.problems, 'plug');
    expect(plug && problemText(plug)).toBe(
      'The plug script first printed FAIL (v2.1.2: release PRs 2, tags 1, releases 1) in transcript-plug-after-merge.txt: ' +
        'it counted stale PR #50 from rewritten history as a second release PR. ' +
        'After the fix it passes: PASS (release PRs 1, tags 1, releases 1) in transcript-plug-check.txt. kill -9 duplicated nothing.',
    );
    expect(problem(record.problems, 'issues')?.groups.map((group) => group.example)).toEqual([
      'ignoring merged PR #50: its merge commit is no longer on main (history was rewritten)',
    ]);
  });

  it('words a plug count that never passed, and reports none when nothing failed', () => {
    const fail = parsePlugTranscript('t.txt', '$ plug\nrelease PRs 2\npull-the-plug: FAIL, counts\n');
    const pass = parsePlugTranscript('u.txt', '$ plug --check\npull-the-plug: PASS, one of each\n');
    expect(plugProblem([pass])).toBeNull();
    expect(plugText([fail])).toBe('The plug script printed FAIL (release PRs 2) in t.txt and has not passed since; the last count, in t.txt, says release PRs 2.');
    expect(plugText([fail, pass])).toBe('The plug script first printed FAIL (release PRs 2) in t.txt. After the fix it passes: PASS (no counts) in u.txt. kill -9 duplicated nothing.');
    expect(plugText([pass])).toBe('The plug script printed no FAIL.');
    expect(problemTitle({ kind: 'plug', transcripts: [fail] })).toBe('Plug check');
  });

  it('says it in the voice note too', () => {
    expect(renderVoiceNote(record)).toContain('The pull-the-plug count failed at first, then passed after the fix.');
    const failing = { ...record, problems: [plugProblem([parsePlugTranscript('t.txt', 'pull-the-plug: FAIL, counts\n')]) as Problem] };
    expect(renderVoiceNote(failing)).toContain('The pull-the-plug count failed, and nothing has passed it since.');
  });
});

describe('parsers', () => {
  it('parseEvents skips blank, broken and untimed lines and sorts by time', () => {
    const events = parseEvents(
      [
        '{"ts":"2026-01-01T00:00:02Z","run_id":"b","release_id":"o/r@v1.2.3","agent":"x","message":"later"}',
        'not json',
        '',
        '{"run_id":"no-ts"}',
        '[1,2]',
        '{"ts":"2026-01-01T00:00:01Z","agent":"system","status":"shipped","detail":{"version":"1.2.3"},"message":"earlier"}',
      ].join('\n'),
    );
    expect(events.map((event) => event.message)).toEqual(['earlier', 'later']);
    expect(events.map((event) => event.version)).toEqual(['1.2.3', '1.2.3']);
    expect(events[0]?.runId).toBe('unknown');
  });

  it('parseSupervisorLog keeps timestamped lines and drops the "supervisor:" prefix', () => {
    expect(parseSupervisorLog('2026-12-21T09:29:04Z supervisor: starting crew\ngarbage line\n\n2026-12-21T12:54:05Z scheduled kill -9')).toEqual([
      { ts: '2026-12-21T09:29:04.000Z', time: Date.parse('2026-12-21T09:29:04Z'), message: 'starting crew' },
      { ts: '2026-12-21T12:54:05.000Z', time: Date.parse('2026-12-21T12:54:05Z'), message: 'scheduled kill -9' },
    ]);
  });

  it('runDirTime reads run folder names only', () => {
    expect(runDirTime('run-2026-12-21T09-29-06-274Z')).toBe('2026-12-21T09:29:06.274Z');
    expect(runDirTime('report')).toBeNull();
  });

  it('bumpBetween and bumpFor', () => {
    expect(bumpBetween('1.6.0', '2.0.0')).toBe('major');
    expect(bumpBetween('v2.0.0', '2.1.0')).toBe('minor');
    expect(bumpBetween('2.1.0', '2.1.1')).toBe('patch');
    expect(bumpBetween('2.1.0', '2.1.0')).toBe('none');
    expect(bumpFor('breaking', 0)).toBe('minor');
    expect(bumpFor('breaking', 1)).toBe('major');
    expect(bumpFor('chore', 1)).toBe('none');
  });

  it('mergeMessages lists the numbers that differ', () => {
    expect(mergeMessages(['ignoring PR #1 at 10', 'ignoring PR #2 at 10'])).toBe('ignoring PR #1, #2 at 10');
    expect(mergeMessages(['retry 1 of 3', 'retry 2 of 3'])).toBe('retry 1, 2 of 3');
  });
});

describe('loadShift edge cases', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('refuses a folder without night-shift.jsonl', () => {
    dir = mkdtempSync(join(tmpdir(), 'sn-report-'));
    expect(() => loadShift(dir)).toThrow(/no night-shift.jsonl/);
    expect(readRunFolders(join(dir, 'missing'))).toEqual([]);
  });

  it('reports a crash exit from the supervisor and tolerates broken artifacts', () => {
    dir = mkdtempSync(join(tmpdir(), 'sn-report-'));
    cpSync(join(SIX_HOUR_RUN, 'night-shift.jsonl'), join(dir, 'night-shift.jsonl'));
    writeFileSync(join(dir, 'supervisor.log'), '2026-12-21T09:29:04Z supervisor: starting crew\n2026-12-21T12:54:05Z supervisor: crew exited with code 1\n');
    mkdirSync(join(dir, 'run-2026-12-21T09-29-06-274Z'));
    writeFileSync(join(dir, 'run-2026-12-21T09-29-06-274Z', 'plan.json'), '{ broken');
    const record = loadShift(dir);
    expect(record.releases).toEqual([]);
    expect(record.kills).toEqual([expect.objectContaining({ cause: 'crew exited with code 1', placement: { kind: 'between', after: null, before: null } })]);
  });

  it('builds an empty shift from no sources', () => {
    const record = buildShift({ name: 'empty', events: [], supervisor: [], folders: [] });
    expect(record).toMatchObject({ repo: null, releases: [], kills: [], restarts: [], problems: [], risks: [] });
    expect(record.counts.shipped).toBe(0);
  });

  it('counts restarts from supervisor.log when the event log is empty', () => {
    const supervisor = parseSupervisorLog('2026-12-21T09:00:00Z supervisor: starting crew\n2026-12-21T10:00:00Z supervisor: starting crew\n');
    expect(buildShift({ name: 'x', events: [], supervisor, folders: [] }).restarts).toEqual([{ at: '2026-12-21T10:00:00.000Z', resumed: null }]);
  });
});
