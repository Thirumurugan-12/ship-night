import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Midnight of the fixture night. Event times below are minutes after it. */
export const T0 = Date.parse('2026-12-21T00:00:00Z');

export type Event = Record<string, unknown>;

export function at(minutes: number): string {
  return new Date(T0 + minutes * 60_000).toISOString();
}

export function ev(minutes: number, fields: Event): Event {
  return {
    ts: at(minutes),
    run_id: 'pid1',
    release_id: null,
    agent: 'system',
    step: null,
    step_no: null,
    status: null,
    duration_ms: null,
    detail: null,
    message: '',
    ...fields,
  };
}

const RELEASE = 'owner/repo@v2.0.0';

export function plan(): Event {
  return {
    baseTag: 'v1.0.0',
    currentVersion: '1.0.0',
    nextVersion: '2.0.0',
    prs: [
      {
        number: 9,
        title: 'fix: tidy helpers',
        evidence: 'breaking',
        label: 'fix',
        final: 'breaking',
        disagreement: true,
        apiDiff: { classification: 'breaking', removed: ['foo'], added: ['bar'], changed: [] },
      },
      { number: 8, title: 'chore: deps', evidence: 'chore', label: 'chore', final: 'chore', disagreement: false },
    ],
  };
}

export function proof(): Event {
  return { prNumber: 10, gate: { status: 'OK' }, tests: { ok: true }, verdict: 'pass' };
}

export function ship(): Event {
  return {
    verdict: 'shipped',
    prNumber: 10,
    mergeSha: 'abc',
    tag: 'v2.0.0',
    releaseUrl: 'https://github.com/owner/repo/releases/tag/untagged-1234',
  };
}

/** A clean 6 h 40 min run: one release v2.0.0 (PR #10) shipped, one supervised kill -9 and restart. */
export function goodEvents(): Event[] {
  const step = (minutes: number, name: string, no: number, status: string, detail: Event | null = null): Event =>
    ev(minutes, { release_id: RELEASE, agent: name.split('.')[0], step: name, step_no: no, status, detail, message: `${no} of 8 ${status}` });
  const events: Event[] = [
    ev(0, { message: 'process started' }),
    ev(0.1, { agent: 'scout', step: 'scout.plan', step_no: 1, status: 'running', message: '1 of 8 started' }),
    step(0.2, 'scout.plan', 1, 'done', plan()),
    step(1, 'shipper.open_pr', 5, 'done', { number: 10, url: 'https://github.com/owner/repo/pull/10' }),
    step(1.5, 'prover.verify', 6, 'running'),
    step(2, 'prover.verify', 6, 'done', proof()),
    step(2.1, 'shipper.merge_tag_release', 7, 'running'),
    step(3, 'shipper.merge_tag_release', 7, 'done', ship()),
  ];
  for (let minute = 10; minute <= 400; minute += 10) events.push(ev(minute, { message: 'heartbeat' }));
  events.push(ev(200.3, { message: 'process started' }));
  events.push(ev(400.5, { message: 'process stopping (run_hours)' }));
  return events;
}

export const GOOD_SUPERVISOR = [
  `${at(-0.05).slice(0, 19)}Z supervisor: starting crew, RUN_HOURS=6.5`,
  `${at(200).slice(0, 19)}Z scheduled kill -9 of the crew (pull-the-plug)`,
  `${at(200).slice(0, 19)}Z supervisor: crew exited with code 137`,
  `${at(200.25).slice(0, 19)}Z supervisor: starting crew, RUN_HOURS=3.2`,
  `${at(401).slice(0, 19)}Z supervisor: crew exited with code 0`,
].join('\n');

export const GOOD_BRIEF = [
  '# Morning brief',
  '## Shipping',
  '- **v2.0.0** from v1.0.0, 2 PR(s): [PR #10](https://github.com/owner/repo/pull/10)',
  '  - ⚠️ fix: tidy helpers (#9)',
  '## Risky',
  '- **v9.9.9**: not a shipping line',
  '',
].join('\n');

export interface RunFixture {
  events?: Event[] | string | null;
  supervisor?: string | null;
  brief?: string | null;
  attempts?: Record<string, Record<string, Event | string>>;
  /** Extra files at the folder's top level, e.g. `pull-the-plug.out`. */
  files?: Record<string, string>;
}

/** Writes a run folder under a fresh temp root and returns its path. Defaults to the clean run. */
export function writeRun(name: string, fixture: RunFixture = {}): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'sn-verify-')), name);
  mkdirSync(dir, { recursive: true });
  const events = fixture.events === undefined ? goodEvents() : fixture.events;
  if (events !== null) {
    const text = typeof events === 'string' ? events : events.map((event) => JSON.stringify(event)).join('\n') + '\n';
    writeFileSync(join(dir, 'night-shift.jsonl'), text);
  }
  const supervisor = fixture.supervisor === undefined ? GOOD_SUPERVISOR : fixture.supervisor;
  if (supervisor !== null) writeFileSync(join(dir, 'supervisor.log'), supervisor);
  const brief = fixture.brief === undefined ? GOOD_BRIEF : fixture.brief;
  if (brief !== null) writeFileSync(join(dir, 'morning-brief.md'), brief);
  const attempts = fixture.attempts ?? {
    'run-2026-12-21T00-00-06-000Z': { plan: plan(), pr: { number: 10 }, proof: proof(), ship: ship() },
  };
  for (const [file, body] of Object.entries(fixture.files ?? {})) writeFileSync(join(dir, file), body);
  for (const [folder, files] of Object.entries(attempts)) {
    mkdirSync(join(dir, folder));
    for (const [kind, body] of Object.entries(files)) {
      writeFileSync(join(dir, folder, `${kind}.json`), typeof body === 'string' ? body : JSON.stringify(body));
    }
  }
  return dir;
}
