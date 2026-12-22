/**
 * Turns a run folder (night-shift.jsonl, supervisor.log, run-<ts>/{plan,draft,pr,proof,ship}.json)
 * into one ShiftRecord. Pure parsing helpers are exported for tests; `loadShift` does the I/O.
 * A hand-run plug test has no supervisor.log: its kill is the crew's own `fault injection: SIGKILL
 * after remote <effect>` line, its restart the next `process started` / `resumed vX.Y.Z at step N
 * of 8`, and its transcript-*.txt files hold the plug script's counts.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Draft } from '../agents/drafter.js';
import type { Proof } from '../agents/prover.js';
import type { Plan, PlanPr } from '../agents/scout.js';
import type { OpenedPr, ShipOutcome } from '../agents/shipper.js';
import type { ChangeLevel } from '../classification.js';
import { isRecord, numberField, stringField } from '../json.ts';
import { readTranscripts, type PlugTranscript } from '../verify/runlog.ts';
import {
  GAP_GRACE_MS,
  HEARTBEAT_MS,
  SLOW_RELEASE_MS,
  type Bump,
  type EventIssue,
  type HeartbeatGap,
  type Kill,
  type Placement,
  type Problem,
  type ReleaseAttempt,
  type ReleaseRecord,
  type ReleaseStatus,
  type ReportPr,
  type Restart,
  type Risk,
  type ShiftRecord,
  type StepTiming,
  type TirionSession,
} from './record.ts';

/** One line of night-shift.jsonl. */
export interface ShiftEvent {
  ts: string;
  time: number;
  runId: string;
  releaseId: string | null;
  /** From `release_id` (`owner/name@vX.Y.Z`), or a cycle result's `detail.version`. */
  version: string | null;
  agent: string;
  step: string | null;
  status: string | null;
  durationMs: number | null;
  detail: unknown;
  message: string;
}

export interface SupervisorLine {
  ts: string;
  time: number;
  message: string;
}

/** The artifacts of one `run-<timestamp>` folder. */
export interface RunFolder {
  name: string;
  startedAt: string;
  plan: Plan | null;
  draft: Draft | null;
  pr: OpenedPr | null;
  proof: Proof | null;
  ship: ShipOutcome | null;
}

const LEVELS: readonly ChangeLevel[] = ['chore', 'fix', 'feature', 'breaking'];
const RUN_DIR = /^run-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;

const iso = (time: number): string => new Date(time).toISOString();
const nullableString = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function versionOf(releaseId: string | null, detail: unknown): string | null {
  const match = releaseId ? /@v(.+)$/.exec(releaseId) : null;
  if (match?.[1]) {
    return match[1];
  }
  return isRecord(detail) ? (stringField(detail, 'version') ?? null) : null;
}

export function parseEvents(text: string): ShiftEvent[] {
  const events: ShiftEvent[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = isRecord(raw) ? stringField(raw, 'ts') : undefined;
    const time = ts ? Date.parse(ts) : Number.NaN;
    if (!isRecord(raw) || !ts || Number.isNaN(time)) {
      continue;
    }
    const releaseId = nullableString(raw.release_id);
    events.push({
      ts,
      time,
      runId: stringField(raw, 'run_id') ?? 'unknown',
      releaseId,
      version: versionOf(releaseId, raw.detail),
      agent: stringField(raw, 'agent') ?? 'unknown',
      step: nullableString(raw.step),
      status: nullableString(raw.status),
      durationMs: numberField(raw, 'duration_ms') ?? null,
      detail: raw.detail ?? null,
      message: stringField(raw, 'message') ?? '',
    });
  }
  return events.sort((a, b) => a.time - b.time);
}

export function parseSupervisorLog(text: string): SupervisorLine[] {
  return text
    .split('\n')
    .map((line) => firstWordAndRest(line.trim()))
    .filter((match): match is [string, string] => match !== null && !Number.isNaN(Date.parse(match[0])))
    .map(([stamp, rest]) => {
      const time = Date.parse(stamp);
      return { ts: iso(time), time, message: rest.replace(/^supervisor:\s*/, '') };
    });
}

/** `word<whitespace>rest` → [word, rest] when the rest is non-empty and holds no line terminator; otherwise null. */
function firstWordAndRest(line: string): [string, string] | null {
  const gap = line.search(/\s/);
  if (gap <= 0) return null;
  const rest = line.slice(gap).trimStart();
  return rest === '' || /[\n\r\u2028\u2029]/.test(rest) ? null : [line.slice(0, gap), rest];
}

/** `run-2026-12-21T09-29-06-274Z` → its ISO time, or null for any other name. */
export function runDirTime(name: string): string | null {
  const match = RUN_DIR.exec(name);
  return match ? `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z` : null;
}

function levelOf(value: unknown): ChangeLevel {
  return LEVELS.find((level) => level === value) ?? 'chore';
}

function strongest(levels: readonly ChangeLevel[]): ChangeLevel {
  return levels.reduce<ChangeLevel>((best, level) => (LEVELS.indexOf(level) > LEVELS.indexOf(best) ? level : best), 'chore');
}

/** The bump a change level gives (before 1.0.0 a breaking change moves the minor number). */
export function bumpFor(level: ChangeLevel, currentMajor: number): Bump {
  const bumps: Record<ChangeLevel, Bump> = { breaking: currentMajor === 0 ? 'minor' : 'major', feature: 'minor', fix: 'patch', chore: 'none' };
  return bumps[level];
}

/** Which part moved from `from` to `to`. */
export function bumpBetween(from: string, to: string): Bump {
  const parts = (version: string): number[] => version.replace(/^v/, '').split(/[.+-]/).slice(0, 3).map(Number);
  const [a1 = 0, a2 = 0, a3 = 0] = parts(from);
  const [b1 = 0, b2 = 0, b3 = 0] = parts(to);
  if (b1 !== a1) {
    return 'major';
  }
  if (b2 !== a2) {
    return 'minor';
  }
  return b3 === a3 ? 'none' : 'patch';
}

function readJson(path: string): unknown {
  if (!existsSync(path)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

/** The artifact when the file holds an object with `key`; the agents wrote these, so a key check is enough. */
function artifact<T>(dir: string, file: string, key: string): T | null {
  const value = readJson(join(dir, file));
  return isRecord(value) && key in value ? (value as T) : null;
}

export function readRunFolders(dir: string): RunFolder[] {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir)
    .filter((name) => runDirTime(name) !== null && statSync(join(dir, name)).isDirectory())
    .sort((a, b) => (runDirTime(a) ?? '').localeCompare(runDirTime(b) ?? ''))
    .map((name) => {
      const path = join(dir, name);
      return {
        name,
        startedAt: runDirTime(name) ?? '',
        plan: artifact<Plan>(path, 'plan.json', 'prs'),
        draft: artifact<Draft>(path, 'draft.json', 'branch'),
        pr: artifact<OpenedPr>(path, 'pr.json', 'number'),
        proof: artifact<Proof>(path, 'proof.json', 'verdict'),
        ship: artifact<ShipOutcome>(path, 'ship.json', 'verdict'),
      };
    });
}

function toReportPr(pr: PlanPr, plan: Plan): ReportPr {
  const disagreement = plan.disagreements.find((item) => item.number === pr.number);
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    label: levelOf(pr.label),
    evidence: levelOf(pr.evidence),
    final: levelOf(pr.final),
    overruled: pr.disagreement,
    explanation: disagreement?.explanation ?? null,
    removed: pr.apiDiff?.removed ?? [],
    added: pr.apiDiff?.added ?? [],
    changed: (pr.apiDiff?.changed ?? []).map((change) => change.name),
  };
}

interface Attempt extends ReleaseAttempt {
  folder: RunFolder;
  version: string;
  start: number;
  end: number;
}

const inWindow = (time: number, start: number, end: number): boolean => time >= start && time <= end;

/** A folder is an attempt when its plan named a version and the crew went past planning it. */
function buildAttempts(folders: readonly RunFolder[], events: readonly ShiftEvent[]): Attempt[] {
  const attempts: Attempt[] = [];
  folders.forEach((folder, index) => {
    const version = folder.plan?.nextVersion;
    if (!version) {
      return;
    }
    const start = Date.parse(folder.startedAt);
    const next = folders[index + 1];
    const limit = next ? Date.parse(next.startedAt) : Number.POSITIVE_INFINITY;
    const mine = events.filter((event) => event.version === version && event.time >= start && event.time < limit);
    const worked = folder.draft || folder.pr || folder.proof || folder.ship || mine.some((event) => event.step && event.step !== 'scout.plan');
    if (!worked) {
      return;
    }
    const terminal = mine.find((event) => event.agent === 'system' && (event.status === 'shipped' || event.status === 'refused'));
    const end = terminal?.time ?? mine.at(-1)?.time ?? start;
    const outcome: ReleaseStatus = folder.ship?.verdict ?? (terminal?.status === 'shipped' ? 'shipped' : terminal?.status === 'refused' ? 'refused' : 'unfinished');
    const refusal = folder.ship?.verdict === 'refused' ? folder.ship.reason : folder.proof?.verdict === 'refused' ? folder.proof.reason : null;
    attempts.push({ folder, version, start, end, runDir: folder.name, startedAt: iso(start), endedAt: iso(end), outcome, refusal });
  });
  return attempts;
}

/** Durations of each step from its `running` line to its `done` line within one attempt. */
function stepTimings(attempt: Attempt, events: readonly ShiftEvent[]): StepTiming[] {
  const running = new Map<string, number>();
  const timings: StepTiming[] = [];
  for (const event of events) {
    if (!event.step || event.agent === 'tirion' || !inWindow(event.time, attempt.start, attempt.end)) {
      continue;
    }
    if (event.status === 'running' && !running.has(event.step)) {
      // From the first start: a step re-entered after a kill keeps the time it was stuck.
      running.set(event.step, event.time);
    } else if (event.status === 'done' && running.has(event.step)) {
      timings.push({ step: event.step, durationMs: event.time - (running.get(event.step) ?? event.time) });
      running.delete(event.step);
    }
  }
  return timings.sort((a, b) => b.durationMs - a.durationMs);
}

function tirionSession(event: ShiftEvent): TirionSession {
  const detail = isRecord(event.detail) ? event.detail : {};
  return {
    sessionId: stringField(detail, 'sessionId') ?? null,
    step: event.step,
    at: event.ts,
    costUsd: numberField(detail, 'costUsd') ?? 0,
    durationMs: numberField(detail, 'durationMs') ?? event.durationMs ?? 0,
  };
}

const isTimeout = (event: ShiftEvent): boolean => event.status === 'retry' && /timed out/i.test(event.message);

function toRelease(attempts: readonly Attempt[], events: readonly ShiftEvent[]): ReleaseRecord {
  const last = attempts.at(-1) as Attempt;
  const pick = <K extends keyof RunFolder>(key: K): RunFolder[K] | null =>
    [...attempts].reverse().map((attempt) => attempt.folder[key]).find((value) => value !== null) ?? null;
  const plan = pick('plan') as Plan;
  const pr = pick('pr');
  const proof = last.folder.proof ?? pick('proof');
  const ship = last.folder.ship;
  const within = (event: ShiftEvent): boolean => attempts.some((attempt) => inWindow(event.time, attempt.start, attempt.end));
  const prs = plan.prs.map((item) => toReportPr(item, plan));
  const currentMajor = Number(plan.currentVersion.split('.')[0]) || 0;
  const slowest = [...attempts].sort((a, b) => b.end - b.start - (a.end - a.start))[0] as Attempt;
  return {
    version: last.version,
    previousVersion: plan.currentVersion,
    baseTag: plan.baseTag,
    status: last.outcome,
    startedAt: attempts[0]?.startedAt ?? last.startedAt,
    endedAt: last.endedAt,
    durationMs: attempts.reduce((sum, attempt) => sum + (attempt.end - attempt.start), 0),
    attempts: attempts.map(({ runDir, startedAt, endedAt, outcome, refusal }) => ({ runDir, startedAt, endedAt, outcome, refusal })),
    prs,
    prNumbers: prs.map((item) => item.number),
    labelBump: bumpFor(strongest(prs.map((item) => item.label)), currentMajor),
    chosenBump: bumpBetween(plan.currentVersion, last.version),
    bumpReason: plan.reason,
    releasePr: pr ? { number: pr.number, url: pr.url } : null,
    gate: proof?.gate.status ?? null,
    issuesBefore: proof ? proof.issuesBefore.length : null,
    issuesAfter: proof ? proof.issuesAfter.length : null,
    repairRounds: proof ? proof.rounds.length : null,
    tests: proof?.tests ? (proof.tests.ok ? 'pass' : 'fail') : 'not run',
    tag: ship?.verdict === 'shipped' ? ship.tag : null,
    releaseUrl: ship?.verdict === 'shipped' ? ship.releaseUrl : null,
    refusals: attempts.map((attempt) => attempt.refusal).filter((reason): reason is string => reason !== null),
    tirion: events.filter((event) => event.agent === 'tirion' && event.version === last.version && within(event)).map(tirionSession),
    steps: stepTimings(slowest, events),
    githubTimeouts: events.filter((event) => isTimeout(event) && within(event)).length,
  };
}

/** Attempts of one version that share a release PR (or have none yet) are one release. */
export function buildReleases(folders: readonly RunFolder[], events: readonly ShiftEvent[]): ReleaseRecord[] {
  const groups: Attempt[][] = [];
  for (const attempt of buildAttempts(folders, events)) {
    const prNumber = attempt.folder.pr?.number ?? null;
    const group = groups.find((items) => {
      const head = items.at(-1) as Attempt;
      const headPr = items.map((item) => item.folder.pr?.number).find((number) => number !== undefined) ?? null;
      return head.version === attempt.version && head.outcome !== 'shipped' && (headPr === null || prNumber === null || headPr === prNumber);
    });
    if (group) {
      group.push(attempt);
    } else {
      groups.push([attempt]);
    }
  }
  return groups.map((group) => toRelease(group, events));
}

interface ProcessSpan {
  runId: string;
  events: ShiftEvent[];
  start: number;
  end: number;
  clean: boolean;
}

function processSpans(events: readonly ShiftEvent[]): ProcessSpan[] {
  const spans = new Map<string, ProcessSpan>();
  for (const event of events) {
    const span = spans.get(event.runId) ?? { runId: event.runId, events: [], start: event.time, end: event.time, clean: false };
    span.events.push(event);
    span.end = event.time;
    span.clean ||= event.message.startsWith('process stopping') || / received, releasing the lock/.test(event.message);
    spans.set(event.runId, span);
  }
  return [...spans.values()].sort((a, b) => a.start - b.start);
}

export function placeInShift(time: number, releases: readonly ReleaseRecord[], events: readonly ShiftEvent[]): Placement {
  for (const release of releases) {
    const attempt = release.attempts.find((item) => inWindow(time, Date.parse(item.startedAt), Date.parse(item.endedAt)));
    if (attempt) {
      const step = events.filter((event) => event.step && event.version === release.version && event.time <= time).at(-1)?.step ?? null;
      return { kind: 'during', version: release.version, step: Date.parse(attempt.startedAt) <= time ? step : null };
    }
  }
  const after = releases.filter((release) => Date.parse(release.endedAt) < time).at(-1)?.version ?? null;
  const before = releases.find((release) => Date.parse(release.startedAt) > time)?.version ?? null;
  return { kind: 'between', after, before };
}

function nextStartAfter(time: number, spans: readonly ProcessSpan[]): number | null {
  return spans.find((span) => span.start > time)?.start ?? null;
}

/** Kills from supervisor.log when there is one, else inferred from processes that ended without a clean stop. */
export function findKills(supervisor: readonly SupervisorLine[], events: readonly ShiftEvent[], releases: readonly ReleaseRecord[]): Kill[] {
  const spans = processSpans(events);
  const kill = (time: number, exact: boolean, cause: string, source: Kill['source']): Kill => {
    const next = nextStartAfter(time, spans);
    return { at: iso(time), exact, cause, source, placement: placeInShift(time, releases, events), downtimeMs: next === null ? null : next - time };
  };
  if (supervisor.length > 0) {
    const kills: Kill[] = [];
    for (const line of supervisor) {
      const exit = /exited with code (\d+)/.exec(line.message);
      if (/\bkill\b/i.test(line.message)) {
        kills.push(kill(line.time, true, line.message, 'supervisor'));
      } else if (exit && exit[1] !== '0' && !kills.some((item) => line.time - Date.parse(item.at) <= 60_000)) {
        kills.push(kill(line.time, true, line.message, 'supervisor'));
      }
    }
    return kills;
  }
  return spans.slice(0, -1).filter((span) => !span.clean).map((span) => {
    const fault = span.events.find((event) => event.status === 'fault' && /SIGKILL/.test(event.message) && !/ACTIVE/.test(event.message));
    return fault
      ? kill(fault.time, true, fault.message, 'events')
      : kill(span.end, false, 'the process stopped logging without a clean stop', 'events');
  });
}

export function findRestarts(events: readonly ShiftEvent[], supervisor: readonly SupervisorLine[]): Restart[] {
  const spans = processSpans(events);
  if (spans.length === 0) {
    return supervisor.filter((line) => /starting crew/.test(line.message)).slice(1).map((line) => ({ at: line.ts, resumed: null }));
  }
  return spans.slice(1).map((span) => {
    const started = span.events.find((event) => event.message === 'process started') ?? span.events[0];
    // What it picked up beats how it got the lock: `resumed v2.1.2 at step 7 of 8` over `took over a stale lock`.
    const resumed = span.events.find((event) => event.message.startsWith('resumed ')) ?? span.events.find((event) => event.message.startsWith('took over'));
    return { at: started?.ts ?? iso(span.start), resumed: resumed?.message ?? null };
  });
}

export function findHeartbeatGaps(events: readonly ShiftEvent[], releases: readonly ReleaseRecord[]): HeartbeatGap[] {
  const gaps: HeartbeatGap[] = [];
  for (const span of processSpans(events)) {
    span.events.forEach((event, index) => {
      const previous = span.events[index - 1];
      if (previous && event.time - previous.time > HEARTBEAT_MS + GAP_GRACE_MS) {
        const placement = placeInShift(previous.time, releases, events);
        gaps.push({
          from: previous.ts,
          to: event.ts,
          durationMs: event.time - previous.time,
          version: placement.kind === 'during' ? placement.version : null,
          endedBy: event.message,
        });
      }
    });
  }
  return gaps;
}

const ISSUE_LEVELS: Record<string, EventIssue['level']> = { failed: 'error', fault: 'warning', warning: 'warning', retry: 'warning' };

export function findIssues(events: readonly ShiftEvent[]): EventIssue[] {
  return events
    .filter((event) => event.status !== null && event.status in ISSUE_LEVELS)
    .map((event) => ({
      at: event.ts,
      level: ISSUE_LEVELS[event.status ?? ''] ?? 'warning',
      agent: event.agent,
      status: event.status ?? '',
      message: event.message,
      version: event.version,
    }));
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** One message for a group that differs only in its numbers: `PR #28, #51: ...`. */
export function mergeMessages(messages: readonly string[]): string {
  const split = messages.map((message) => message.split(/(\d+)/));
  const first = split[0] ?? [];
  return first
    .map((part, index) => {
      if (index % 2 === 0) {
        return part;
      }
      const values = [...new Set(split.map((parts) => parts[index] ?? part))];
      return values.join((first[index - 1] ?? '').endsWith('#') ? ', #' : ', ');
    })
    .join('');
}

function groupIssues(issues: readonly EventIssue[]): { count: number; example: string }[] {
  const groups = new Map<string, string[]>();
  for (const issue of issues) {
    const key = issue.message.replace(/\d+/g, 'N');
    groups.set(key, [...(groups.get(key) ?? []), issue.message]);
  }
  return [...groups.values()].map((messages) => ({ count: messages.length, example: mergeMessages(messages) })).sort((a, b) => b.count - a.count);
}

/** Overruled labels, shipped releases first, then the strongest evidence first. */
export function findRisks(releases: readonly ReleaseRecord[]): Risk[] {
  const rank = (item: { risk: Risk; shipped: boolean }): number => (item.shipped ? 10 : 0) + LEVELS.indexOf(item.risk.pr.evidence);
  return releases
    .flatMap((release) =>
      release.prs
        .filter((pr) => pr.overruled)
        .map((pr) => ({ risk: { version: release.version, pr, labelBump: release.labelBump, chosenBump: release.chosenBump }, shipped: release.status === 'shipped' })),
    )
    .sort((a, b) => rank(b) - rank(a))
    .map((item) => item.risk);
}

/** The plug script's counts, when one of them printed FAIL: worth saying even if a later one passed. */
export function plugProblem(transcripts: readonly PlugTranscript[]): Problem | null {
  const counted = transcripts.filter((transcript) => transcript.verdict !== null);
  return counted.some((transcript) => transcript.verdict === 'FAIL') ? { kind: 'plug', transcripts: counted } : null;
}

export function findProblems(record: Omit<ShiftRecord, 'problems' | 'risks' | 'counts'>, transcripts: readonly PlugTranscript[] = []): Problem[] {
  const problems: Problem[] = record.kills.length > 0 ? [{ kind: 'kill', kills: record.kills }] : [];
  const plug = plugProblem(transcripts);
  if (plug) {
    problems.push(plug);
  }
  for (const release of record.releases) {
    for (const reason of release.refusals) {
      problems.push({ kind: 'refused', version: release.version, reason, shippedLater: release.status === 'shipped' });
    }
  }
  const typicalMs = median(record.releases.map((release) => release.durationMs));
  const slow = record.releases.filter((release) => release.durationMs > SLOW_RELEASE_MS && release.durationMs > 3 * typicalMs);
  for (const release of slow) {
    problems.push({ kind: 'slow', version: release.version, durationMs: release.durationMs, typicalMs, timeouts: release.githubTimeouts, steps: release.steps });
  }
  const longest = [...record.heartbeatGaps].sort((a, b) => b.durationMs - a.durationMs)[0];
  if (longest) {
    problems.push({ kind: 'gaps', gaps: record.heartbeatGaps, longest });
  }
  const slowVersions = new Set(slow.map((release) => release.version));
  const otherTimeouts = record.issues.filter(
    (issue) => issue.status === 'retry' && /timed out/i.test(issue.message) && !slow.some((release) => release.attempts.some((attempt) => inWindow(Date.parse(issue.at), Date.parse(attempt.startedAt), Date.parse(attempt.endedAt)))),
  );
  if (otherTimeouts.length > 0) {
    problems.push({ kind: 'timeouts', count: otherTimeouts.length, example: otherTimeouts[0]?.message ?? '' });
  }
  for (const release of record.releases.filter((item) => item.status === 'unfinished' && !slowVersions.has(item.version))) {
    problems.push({ kind: 'unfinished', version: release.version, prNumber: release.releasePr?.number ?? null, attempts: release.attempts.length });
  }
  const errors = record.issues.filter((issue) => issue.level === 'error');
  if (errors.length > 0) {
    problems.push({ kind: 'issues', level: 'error', groups: groupIssues(errors) });
  }
  // Retries are reported as timeouts and fault-injected kills as kills (with the announcement that armed them).
  const isFaultKill = (issue: EventIssue): boolean => issue.status === 'fault' && /SIGKILL/.test(issue.message) && !/ACTIVE/.test(issue.message);
  const injected = record.issues.some(isFaultKill);
  const isFaultArmed = (issue: EventIssue): boolean => injected && issue.status === 'fault' && /^FAULT INJECTION ACTIVE/.test(issue.message);
  const warnings = record.issues.filter((issue) => issue.level === 'warning' && issue.status !== 'retry' && !isFaultKill(issue) && !isFaultArmed(issue));
  if (warnings.length > 0) {
    problems.push({ kind: 'issues', level: 'warning', groups: groupIssues(warnings) });
  }
  return problems;
}

export interface ShiftSources {
  name: string;
  events: ShiftEvent[];
  supervisor: SupervisorLine[];
  folders: RunFolder[];
  /** `transcript-*.txt` of a hand-run `scripts/pull-the-plug.sh`, recounts last. */
  transcripts?: PlugTranscript[];
}

/** Assembles the record from already-parsed sources. */
export function buildShift(sources: ShiftSources): ShiftRecord {
  const { events, supervisor, folders } = sources;
  const releases = buildReleases(folders, events);
  const times = [...events.map((event) => event.time), ...supervisor.map((line) => line.time)];
  const start = times.length > 0 ? Math.min(...times) : 0;
  const end = times.length > 0 ? Math.max(...times) : 0;
  const tirionEvents = events.filter((event) => event.agent === 'tirion').map(tirionSession);
  const issues = findIssues(events);
  const repo = events.map((event) => event.releaseId?.split('@')[0]).find((value) => value) ?? null;
  const base = {
    name: sources.name,
    repo,
    window: { start: iso(start), end: iso(end), durationMs: end - start },
    releases,
    kills: findKills(supervisor, events, releases),
    restarts: findRestarts(events, supervisor),
    heartbeatGaps: findHeartbeatGaps(events, releases),
    issues,
    tirion: {
      sessions: new Set(tirionEvents.map((session, index) => session.sessionId ?? `anonymous-${index}`)).size,
      costUsd: tirionEvents.reduce((sum, session) => sum + session.costUsd, 0),
      durationMs: tirionEvents.reduce((sum, session) => sum + session.durationMs, 0),
    },
  };
  const risks = findRisks(releases);
  const shipped = releases.filter((release) => release.status === 'shipped');
  return {
    ...base,
    counts: {
      shipped: shipped.length,
      refused: releases.filter((release) => release.status === 'refused').length,
      unfinished: releases.filter((release) => release.status === 'unfinished').length,
      prs: shipped.reduce((sum, release) => sum + release.prNumbers.length, 0),
      overruled: risks.length,
      kills: base.kills.length,
      restarts: base.restarts.length,
      errors: issues.filter((issue) => issue.level === 'error').length,
      warnings: issues.filter((issue) => issue.level === 'warning').length,
      githubTimeouts: issues.filter((issue) => issue.status === 'retry' && /timed out/i.test(issue.message)).length,
    },
    risks,
    problems: findProblems(base, sources.transcripts),
  };
}

const readText = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf8') : '');

/** Reads `runs/<name>` into a ShiftRecord. Throws when the folder has no night-shift.jsonl. */
export function loadShift(dir: string): ShiftRecord {
  const jsonl = join(dir, 'night-shift.jsonl');
  if (!existsSync(jsonl)) {
    throw new Error(`${dir} has no night-shift.jsonl; is it a run folder?`);
  }
  return buildShift({
    name: basename(dir),
    events: parseEvents(readFileSync(jsonl, 'utf8')),
    supervisor: parseSupervisorLog(readText(join(dir, 'supervisor.log'))),
    folders: readRunFolders(dir),
    transcripts: readTranscripts(dir),
  });
}
