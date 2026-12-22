import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findProblems } from '../../src/report/load.js';
import { placementText, problemText, problemTitle } from '../../src/report/narrative.js';
import type { Kill } from '../../src/report/record.js';
import { numberWords, spokenClock, spokenDuration, spokenUsd, spokenVersion } from '../../src/report/speech.js';
import { ordinalWords } from '../../src/report/voice.js';
import { publishDashboard, renderAll, REPORT_FILES, writeReport } from '../../src/report/write.js';
import { SIX_HOUR_RUN, sixHour } from './runs.js';

describe('speech', () => {
  it('writes numbers, versions, clocks, durations and money for reading aloud', () => {
    expect([0, 7, 17, 40, 81, 100, 115, 1000, 1005, 2300, 5_000_000].map(numberWords)).toEqual([
      'zero', 'seven', 'seventeen', 'forty', 'eighty-one', 'one hundred', 'one hundred and fifteen', 'one thousand',
      'one thousand and five', 'two thousand three hundred', 'more than a million',
    ]);
    expect(spokenVersion('v2.0.0')).toBe('two point oh point oh');
    expect(spokenVersion('0.10.1')).toBe('zero point ten point one');
    expect(spokenClock('2026-12-21T12:54:05Z')).toBe('twelve fifty-four');
    expect(spokenClock('2026-12-21T09:05:00Z')).toBe('nine oh five');
    expect(spokenClock('2026-12-21T15:00:00Z')).toBe('fifteen hundred');
    expect(spokenDuration(1000)).toBe('one second');
    expect(spokenDuration(16_000)).toBe('sixteen seconds');
    expect(spokenDuration(60_000)).toBe('one minute');
    expect(spokenDuration(3_600_000)).toBe('one hour');
    expect(spokenDuration(167 * 60_000)).toBe('two hours and forty-seven minutes');
    expect(spokenUsd(1.276)).toBe('one dollar twenty-eight');
    expect(spokenUsd(2)).toBe('two dollars');
    expect(spokenUsd(0.01)).toBe('one cent');
    expect([1, 2, 3, 5, 8, 9, 12, 20, 21, 30].map(ordinalWords)).toEqual([
      'first', 'second', 'third', 'fifth', 'eighth', 'ninth', 'twelfth', 'twentieth', 'twenty-first', 'thirtieth',
    ]);
  });
});

describe('narrative', () => {
  const kill = (placement: Kill['placement'], downtimeMs: number | null = 3000): Kill => ({
    at: '2026-12-21T12:00:00.000Z',
    exact: false,
    cause: 'the process stopped logging',
    source: 'events',
    placement,
    downtimeMs,
  });

  it('describes where a kill fell', () => {
    expect(placementText({ kind: 'between', after: '1.0.0', before: null })).toBe('after the last release (v1.0.0)');
    expect(placementText({ kind: 'between', after: null, before: '1.0.0' })).toBe('before the first release (v1.0.0)');
    expect(placementText({ kind: 'between', after: null, before: null })).toBe('with no release in flight');
    expect(placementText({ kind: 'during', version: '1.0.0', step: null })).toBe('during v1.0.0');
    expect(problemText({ kind: 'kill', kills: [kill({ kind: 'during', version: '1.0.0', step: 'prover.verify' }, null)] })).toBe(
      'Killed after 12:00 UTC (the process stopped logging), during v1.0.0 at prover.verify. It did not start again.',
    );
  });

  it('summarises several kills in one item', () => {
    const text = problemText({ kind: 'kill', kills: [kill({ kind: 'during', version: '1.0.0', step: null }), kill({ kind: 'between', after: '1.0.0', before: null }, 9000)] });
    expect(text).toBe('Killed 2 times, 1 during a release (v1.0.0) and 1 between releases: 2× the process stopped logging. Back within 9 s each time.');
  });

  it('phrases every other problem kind', () => {
    expect(problemText({ kind: 'refused', version: '1.0.0', reason: 'tests fail', shippedLater: false })).toBe('v1.0.0 was refused: tests fail.');
    expect(problemText({ kind: 'timeouts', count: 1, example: 'GET /tags timed out' })).toBe('1 GitHub request timed out and had to be retried, e.g. GET /tags timed out.');
    expect(problemText({ kind: 'unfinished', version: '1.0.0', prNumber: null, attempts: 1 })).toBe('v1.0.0 was started 1 time and never finished.');
    expect(problemText({ kind: 'slow', version: '1.0.0', durationMs: 3_600_000, typicalMs: 60_000, timeouts: 0, steps: [] })).toBe('v1.0.0 took 1 h (a typical release took 1 min).');
    expect(problemText({ kind: 'issues', level: 'error', groups: [{ count: 2, example: 'boom' }] })).toBe('2 errors in the log: 2× "boom".');
    expect(problemTitle({ kind: 'issues', level: 'error', groups: [] })).toBe('Errors');
    expect(problemTitle({ kind: 'issues', level: 'warning', groups: [] })).toBe('Warnings');
    expect(problemTitle({ kind: 'gaps', gaps: [], longest: { from: '', to: '', durationMs: 0, version: null, endedBy: '' } })).toBe('Heartbeat gaps');
  });

  it('reports timeouts outside slow releases and errors in the log', () => {
    const record = sixHour();
    const problems = findProblems({
      ...record,
      releases: [],
      kills: [],
      heartbeatGaps: [],
      issues: [
        { at: '2026-12-21T10:00:00.000Z', level: 'warning', agent: 'github', status: 'retry', message: 'GET /x timed out after 60 s', version: null },
        { at: '2026-12-21T10:01:00.000Z', level: 'error', agent: 'system', status: 'failed', message: 'cycle 2 crashed', version: null },
      ],
    });
    expect(problems.map((item) => item.kind)).toEqual(['timeouts', 'issues']);
  });
});

describe('writeReport', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('writes all five formats into <run>/report from one record', () => {
    dir = mkdtempSync(join(tmpdir(), 'sn-report-'));
    const run = join(dir, '6h-run-2026-12-21');
    cpSync(SIX_HOUR_RUN, run, { recursive: true, filter: (source) => !source.endsWith('/report') });
    const written = writeReport(run);
    expect(written.files.map((file) => file.slice(written.dir.length + 1))).toEqual([...REPORT_FILES]);
    expect(written.files.every(existsSync)).toBe(true);
    const rendered = renderAll(written.record);
    for (const file of REPORT_FILES) {
      expect(readFileSync(join(run, 'report', file), 'utf8')).toBe(rendered[file]);
    }
    expect(() => JSON.parse(rendered['slack.json']) as unknown).not.toThrow();
    const published = publishDashboard(written, join(dir, 'docs', 'morning-brief.html'));
    expect(readFileSync(published, 'utf8')).toBe(rendered['dashboard.html']);
  });
});
