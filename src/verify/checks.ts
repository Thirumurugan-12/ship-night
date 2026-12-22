/**
 * The offline verifier's checks: each re-reads a published run folder and tests one claim the
 * README makes about it. Pure functions over a loaded {@link RunLog}; no network, no keys, no model.
 *
 * Imports only types from `./runlog.js`, so Node's type stripping can run it from `scripts/verify.ts`.
 */
import type { JsonObject, PlugTranscript, ReleaseAttempt, RunEvent, RunLog, SupervisorLine } from './runlog.js';

export type Verdict = 'PASS' | 'FAIL' | 'SKIP';

export interface CheckResult {
  run: string;
  check: string;
  verdict: Verdict;
  evidence: string;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A folder whose name contains this must show at least {@link LONG_RUN_MS} unattended. */
const LONG_RUN_MARKER = '6h';
const LONG_RUN_MS = 6 * HOUR;
const RESTART_WINDOW_MS = 2 * MINUTE;
const SUPERVISOR_EXPLAINS_START_MS = 2 * MINUTE;

const STEP_VERIFY = 'prover.verify';
const STEP_OPEN_PR = 'shipper.open_pr';
const STEP_SHIP = 'shipper.merge_tag_release';
const STEP_PLAN = 'scout.plan';

// ---------------------------------------------------------------------------------------------
// Formatting

/** `6 h 26 min`, `17 min 28 s`, `15 s`. Rounds down to the unit shown. */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours} h ${minutes} min`;
  if (minutes > 0) return seconds > 0 ? `${minutes} min ${seconds} s` : `${minutes} min`;
  return `${seconds} s`;
}

/** `2026-12-21T09:29:06.065Z` → `2026-12-21T09:29:06Z`. */
export function shortTs(time: number): string {
  return `${new Date(time).toISOString().slice(0, 19)}Z`;
}

/** Like {@link formatDuration}, but in milliseconds below one second. */
export function formatLead(ms: number): string {
  return ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : formatDuration(ms);
}

export function formatResult(result: CheckResult): string {
  return `${result.verdict}  ${result.run}  ${result.check}  ${result.evidence}`;
}

// ---------------------------------------------------------------------------------------------
// Field helpers

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(record: JsonObject | undefined | null, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' ? value : undefined;
}

function num(record: JsonObject | undefined | null, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === 'number' ? value : undefined;
}

function obj(record: JsonObject | undefined | null, key: string): JsonObject | undefined {
  const value = record?.[key];
  return isObject(value) ? value : undefined;
}

function objects(record: JsonObject | undefined | null, key: string): JsonObject[] {
  const value = record?.[key];
  return Array.isArray(value) ? value.filter(isObject) : [];
}

function strings(record: JsonObject | undefined | null, key: string): string[] {
  const value = record?.[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** `2.0.0`, `v2.0.0` or `owner/repo@v2.0.0` → `v2.0.0`. */
export function versionOf(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const text = value.slice(value.lastIndexOf('@') + 1);
  // A version ends the text, so it lies within the trailing run of [0-9A-Za-z.-]; the earliest start wins.
  let tail = text.length;
  while (tail > 0 && isVersionChar(text.charAt(tail - 1))) tail--;
  for (let start = tail; start < text.length; start++) {
    // A start inside a digit run fails whenever the start of that run does.
    if (isDigit(text.charAt(start)) && !isDigit(text.charAt(start - 1)) && isVersionFrom(text, start)) return `v${text.slice(start)}`;
  }
  return undefined;
}

const isDigit = (char: string): boolean => char.length === 1 && char >= '0' && char <= '9';
const isVersionChar = (char: string): boolean =>
  isDigit(char) || (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || char === '.' || char === '-';

/** Whether `text` from `start` is `N.N.N` alone or followed by `-` and more of the trailing [0-9A-Za-z.-] run. */
function isVersionFrom(text: string, start: number): boolean {
  let at = start;
  for (let part = 0; part < 3; part++) {
    if (part > 0) {
      if (text[at] !== '.') return false;
      at++;
    }
    const digits = at;
    while (isDigit(text.charAt(at))) at++;
    if (at === digits) return false;
  }
  return at === text.length || (text[at] === '-' && at + 1 < text.length);
}

/** `text` without the trailing characters `chars` lists. */
function trimEndOf(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text.charAt(end - 1))) end--;
  return text.slice(0, end);
}

/** The last path segment of a release URL (`untagged-…` for a draft): GitHub's id for it in the logs. */
export function releaseIdOf(url: string): string {
  return trimEndOf(url, '/').split('/').pop() ?? url;
}

function byTime(events: RunEvent[]): RunEvent[] {
  return [...events].sort((a, b) => a.time - b.time || a.line - b.line);
}

function attemptVersion(attempt: ReleaseAttempt): string | undefined {
  return versionOf(str(attempt.plan, 'nextVersion') ?? str(attempt.draft, 'version') ?? str(attempt.ship, 'tag'));
}

function compareVersions(a: string, b: string): number {
  const parts = (v: string): number[] => v.replace(/^v/, '').split(/[.-]/).map((p) => Number.parseInt(p, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function sortVersions(versions: Iterable<string>): string[] {
  return [...new Set(versions)].sort(compareVersions);
}

/** The step-7 events that shipped a release, keyed by version (last one wins). */
function shipEvents(events: RunEvent[]): Map<string, RunEvent> {
  const shipped = new Map<string, RunEvent>();
  for (const event of byTime(events)) {
    if (event.step !== STEP_SHIP || event.status !== 'done' || str(event.detail, 'verdict') !== 'shipped') continue;
    const version = versionOf(event.releaseId) ?? versionOf(str(event.detail, 'tag'));
    if (version) shipped.set(version, event);
  }
  return shipped;
}

type Check = (run: RunLog, events: RunEvent[]) => Omit<CheckResult, 'run' | 'check'>;

// ---------------------------------------------------------------------------------------------
// 1. unattended span

/** True for events that show a person acting: a hand start (one the supervisor did not make) or a signal. */
function humanActions(events: RunEvent[], supervisor: SupervisorLine[] | null): RunEvent[] {
  const supervisorStarts = (supervisor ?? []).filter((line) => /starting crew/.test(line.text));
  return events.filter((event) => {
    if (event.agent !== 'system') return false;
    if (/^SIG(INT|TERM) received/.test(event.message)) return true;
    if (event.message !== 'process started') return false;
    return !supervisorStarts.some(
      (start) => start.time <= event.time && event.time - start.time <= SUPERVISOR_EXPLAINS_START_MS,
    );
  });
}

export const checkUnattendedSpan: Check = (run, events) => {
  if (events.length === 0) return { verdict: 'FAIL', evidence: 'night-shift.jsonl has no events' };
  const sorted = byTime(events);
  const first = sorted[0]!.time;
  const last = sorted[sorted.length - 1]!.time;
  const human = humanActions(sorted, run.supervisor);
  const cuts = [first, ...human.map((event) => event.time), last];
  let longest = 0;
  let from = first;
  for (let i = 1; i < cuts.length; i++) {
    const gap = cuts[i]! - cuts[i - 1]!;
    if (gap > longest) {
      longest = gap;
      from = cuts[i - 1]!;
    }
  }
  const rule = run.supervisor
    ? 'human action = a start the supervisor did not make, or SIGINT/SIGTERM'
    : 'no supervisor.log: every process start and SIGINT/SIGTERM counts as a human action';
  const evidence =
    `${shortTs(first)} to ${shortTs(last)}, ${formatDuration(last - first)}; ` +
    `longest stretch with no human action ${formatDuration(longest)} from ${shortTs(from)} ` +
    `(${human.length} human action(s); ${rule})`;
  const problems = run.problems.filter((problem) => problem.startsWith('night-shift.jsonl'));
  if (problems.length > 0) return { verdict: 'FAIL', evidence: `${problems.join('; ')}; ${evidence}` };
  if (run.name.includes(LONG_RUN_MARKER) && (last - first < LONG_RUN_MS || longest < LONG_RUN_MS)) {
    return { verdict: 'FAIL', evidence: `under ${formatDuration(LONG_RUN_MS)}: ${evidence}` };
  }
  return { verdict: 'PASS', evidence };
};

// ---------------------------------------------------------------------------------------------
// 2. heartbeats

export const checkHeartbeats: Check = (_run, events) => {
  if (events.length === 0) return { verdict: 'FAIL', evidence: 'night-shift.jsonl has no events' };
  const sorted = byTime(events);
  const count = sorted.filter((event) => event.agent === 'system' && event.message === 'heartbeat').length;
  let gap = 0;
  let at = sorted[0]!;
  for (let i = 1; i < sorted.length; i++) {
    const current = sorted[i]!.time - sorted[i - 1]!.time;
    if (current > gap) {
      gap = current;
      at = sorted[i - 1]!;
    }
  }
  const largest =
    sorted.length > 1
      ? `largest gap between consecutive events ${formatDuration(gap)} (${shortTs(at.time)} to ${shortTs(at.time + gap)})`
      : 'only one event';
  return { verdict: 'PASS', evidence: `${count} heartbeat(s); ${largest}` };
};

// ---------------------------------------------------------------------------------------------
// 3. pull the plug

const countsText = (transcript: PlugTranscript): string =>
  transcript.counts.length > 0 ? transcript.counts.map((count) => `${count.label} ${count.value}`).join(', ') : 'no counts printed';

const FAULT_KILL = /fault injection: SIGKILL after (?:the )?remote (\w+)/;

/**
 * A hand-run plug test (no supervisor.log): `pull-the-plug.out` and `transcript-*.txt` from
 * `scripts/pull-the-plug.sh`. The injected SIGKILL must be followed by a restart that resumed the same
 * release, and the final count (recounts last) must print PASS.
 */
export function checkPlugTranscripts(run: RunLog, events: RunEvent[]): Omit<CheckResult, 'run' | 'check'> | null {
  if (run.plugOut === null || run.transcripts.length === 0) return null;
  const sorted = byTime(events);
  const kill = sorted.find((event) => event.agent === 'system' && FAULT_KILL.test(event.message) && !/ACTIVE/.test(event.message));
  const effect = FAULT_KILL.exec(kill?.message ?? run.plugOut)?.[1];
  if (!kill || !effect) return { verdict: 'FAIL', evidence: 'no "fault injection: SIGKILL" kill in night-shift.jsonl' };
  const version = versionOf([...sorted].reverse().find((event) => event.time <= kill.time && event.releaseId)?.releaseId);
  const step = [...sorted].reverse().find((event) => event.time <= kill.time && event.step)?.step ?? 'no step';
  const label = `SIGKILL after the remote ${effect} at ${shortTs(kill.time)} during ${version ?? 'no release'} (${step})`;
  const started = sorted.find((event) => event.time >= kill.time && event.agent === 'system' && event.message === 'process started');
  if (!started) return { verdict: 'FAIL', evidence: `${label}: never restarted` };
  const resumed = sorted.find((event) => event.time >= started.time && /^resumed v\S+ at step \d+ of \d+/.test(event.message));
  const resumedVersion = versionOf(/^resumed (v\S+)/.exec(resumed?.message ?? '')?.[1]);
  const restart = `restarted ${formatDuration(started.time - kill.time)} later`;
  if (!resumed || !version || resumedVersion !== version) {
    return { verdict: 'FAIL', evidence: `${label}: ${restart} but ${resumed ? `"${resumed.message}" is another release` : `never resumed ${version ?? 'it'}`}` };
  }
  const stepText = /at (step \d+ of \d+(?: \([^)]*\))?)/.exec(resumed.message)?.[1] ?? resumed.message;
  const counted = run.transcripts.filter((transcript) => transcript.verdict !== null);
  const final = counted.at(-1);
  const earlier = counted.slice(0, -1).map((transcript) => `${transcript.verdict} in ${transcript.name} (${countsText(transcript)})`);
  const history = earlier.length > 0 ? `; earlier: ${earlier.join('; ')}` : '';
  const evidence = `effect ${effect}: ${label}; ${restart}, resumed ${version} at ${stepText}`;
  if (!final) return { verdict: 'FAIL', evidence: `${evidence}; no transcript printed a PASS or FAIL count` };
  const finalText = `final count ${final.verdict} in ${final.name}: ${countsText(final)}${history}`;
  return { verdict: final.verdict === 'PASS' ? 'PASS' : 'FAIL', evidence: `${evidence}; ${finalText}` };
}

export const checkPullThePlug: Check = (run, events) => {
  const supervisor = run.supervisor;
  if (supervisor === null) return checkPlugTranscripts(run, events) ?? { verdict: 'SKIP', evidence: 'no supervisor.log' };
  const kills = supervisor.filter((line) => /exited with code 137\b/.test(line.text));
  if (kills.length === 0) return { verdict: 'PASS', evidence: 'no crew exit with code 137 (kill -9) in supervisor.log' };
  const notes: string[] = [];
  let failed = false;
  for (const kill of kills) {
    const scheduled = supervisor.some(
      (line) => line.line < kill.line && kill.time - line.time <= RESTART_WINDOW_MS && /scheduled kill -9/.test(line.text),
    );
    const label = `${shortTs(kill.time)} exit 137${scheduled ? ' (scheduled kill -9)' : ''}`;
    const restart = supervisor.find((line) => line.line > kill.line && /starting crew/.test(line.text));
    if (!restart) {
      failed = true;
      notes.push(`${label}: never restarted`);
      continue;
    }
    const delay = restart.time - kill.time;
    const started = events.find(
      (event) => event.message === 'process started' && event.time >= restart.time && event.time - restart.time <= RESTART_WINDOW_MS,
    );
    const crew = started ? `, crew logged "process started" at ${shortTs(started.time)}` : '';
    if (delay < 0 || delay > RESTART_WINDOW_MS) {
      failed = true;
      notes.push(`${label}: restarted ${shortTs(restart.time)}, ${formatDuration(delay)} later (limit ${formatDuration(RESTART_WINDOW_MS)})`);
    } else {
      notes.push(`${label}: restarted ${shortTs(restart.time)}, ${formatDuration(delay)} later${crew}`);
    }
  }
  return { verdict: failed ? 'FAIL' : 'PASS', evidence: `${kills.length} kill(s): ${notes.join('; ')}` };
};

// ---------------------------------------------------------------------------------------------
// 4. no duplicates

class Index {
  private readonly map = new Map<string, Set<string>>();

  add(key: string | undefined, value: string | undefined): void {
    if (key === undefined || value === undefined) return;
    const set = this.map.get(key) ?? new Set<string>();
    set.add(value);
    this.map.set(key, set);
  }

  /** Keys with more than one distinct value. */
  conflicts(): [string, string[]][] {
    return [...this.map].filter(([, values]) => values.size > 1).map(([key, values]) => [key, naturalSort(values)]);
  }

  get size(): number {
    return this.map.size;
  }

  keys(): string[] {
    return [...this.map.keys()];
  }

  entries(): [string, string[]][] {
    return [...this.map].map(([key, values]) => [key, [...values]]);
  }
}

/** Sorts `#7` before `#31` and `v1.10.0` after `v1.9.0`. */
function naturalSort(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

function prLabel(pr: number | undefined): string | undefined {
  return pr === undefined ? undefined : `#${pr}`;
}

export const checkNoDuplicates: Check = (run, events) => {
  const prsByVersion = new Index();
  const versionsByPr = new Index();
  const tagsByVersion = new Index();
  const releasesByVersion = new Index();
  const addPr = (version: string | undefined, pr: number | undefined): void => {
    prsByVersion.add(version, prLabel(pr));
    versionsByPr.add(prLabel(pr), version);
  };
  const addShip = (version: string | undefined, ship: JsonObject | undefined | null): void => {
    if (str(ship, 'verdict') !== 'shipped') return;
    addPr(version, num(ship, 'prNumber'));
    tagsByVersion.add(version, str(ship, 'tag'));
    const url = str(ship, 'releaseUrl');
    releasesByVersion.add(version, url === undefined ? undefined : releaseIdOf(url));
  };

  for (const event of events) {
    const version = versionOf(event.releaseId);
    if (event.status !== 'done' || !version) continue;
    if (event.step === STEP_OPEN_PR) addPr(version, num(event.detail, 'number'));
    if (event.step === STEP_VERIFY) addPr(version, num(event.detail, 'prNumber'));
    if (event.step === STEP_SHIP) {
      addPr(version, num(event.detail, 'prNumber'));
      addShip(version, event.detail);
    }
  }
  for (const attempt of run.attempts) {
    const version = attemptVersion(attempt);
    addPr(version, num(attempt.pr, 'number'));
    addPr(version, num(attempt.proof, 'prNumber'));
    addShip(version, attempt.ship);
  }

  const problems = [
    ...prsByVersion.conflicts().map(([version, prs]) => `${version} has PRs ${prs.join(', ')}`),
    ...versionsByPr.conflicts().map(([pr, versions]) => `PR ${pr} belongs to ${versions.join(', ')}`),
    ...tagsByVersion.conflicts().map(([version, tags]) => `${version} has tags ${tags.join(', ')}`),
    ...releasesByVersion.conflicts().map(([version, ids]) => `${version} has releases ${ids.join(', ')}`),
    ...tagsByVersion
      .entries()
      .flatMap(([version, tags]) => tags.filter((tag) => versionOf(tag) !== version).map((tag) => `${version} was tagged ${tag}`)),
  ];
  if (problems.length > 0) return { verdict: 'FAIL', evidence: problems.join('; ') };
  if (prsByVersion.size === 0) return { verdict: 'PASS', evidence: 'no release PRs recorded' };
  const prs = naturalSort(versionsByPr.keys());
  return {
    verdict: 'PASS',
    evidence:
      `${prsByVersion.size} version(s), ${prs.length} PR(s) (${prs.join(' ')}), ${tagsByVersion.size} tag(s), ` +
      `${releasesByVersion.size} release(s): at most one PR, tag and release per version, no PR on two versions`,
  };
};

// ---------------------------------------------------------------------------------------------
// 5. every shipped release passed its gates

function proofProblem(proof: JsonObject | undefined | null): string | undefined {
  if (!proof) return 'no proof';
  const gate = str(obj(proof, 'gate'), 'status');
  if (gate !== 'OK') return `SonarQube gate ${gate ?? 'missing'}`;
  if (obj(proof, 'tests')?.ok !== true) return 'tests did not pass';
  const verdict = str(proof, 'verdict');
  if (verdict !== undefined && verdict !== 'pass') return `proof verdict ${verdict}`;
  return undefined;
}

export const checkGatesBeforeMerge: Check = (run, events) => {
  const shipped = shipEvents(events);
  const problems: string[] = [];
  const notes: string[] = [];
  for (const [version, ship] of shipped) {
    const own = byTime(events).filter((event) => event.releaseId === ship.releaseId && event.time <= ship.time);
    const proof = own.filter((event) => event.step === STEP_VERIFY && event.status !== 'running').pop();
    if (!proof) {
      problems.push(`${version}: shipped at ${shortTs(ship.time)} with no proof event`);
      continue;
    }
    const problem = proofProblem(proof.detail);
    if (problem) {
      problems.push(`${version}: last proof before the merge (${shortTs(proof.time)}) says ${problem}`);
      continue;
    }
    const mergeStart = own.find((event) => event.step === STEP_SHIP && event.status === 'running' && event.time >= proof.time);
    if (!mergeStart) {
      problems.push(`${version}: no merge step started after the proof at ${shortTs(proof.time)}`);
      continue;
    }
    notes.push(`${version} proof at ${proof.ts}, merge step ${formatLead(mergeStart.time - proof.time)} later`);
  }
  const folderShips = run.attempts.filter((attempt) => str(attempt.ship, 'verdict') === 'shipped');
  for (const attempt of folderShips) {
    const version = attemptVersion(attempt) ?? attempt.folder;
    const problem = proofProblem(attempt.proof);
    if (problem) problems.push(`${attempt.folder} (${version}) shipped with ${problem}`);
    else if (num(attempt.proof, 'prNumber') !== num(attempt.ship, 'prNumber')) {
      problems.push(`${attempt.folder} (${version}): proof is for PR ${prLabel(num(attempt.proof, 'prNumber'))}, shipped PR ${prLabel(num(attempt.ship, 'prNumber'))}`);
    }
    if (!shipped.has(version)) problems.push(`${attempt.folder} (${version}) shipped but the events never show it`);
  }
  if (problems.length > 0) return { verdict: 'FAIL', evidence: problems.join('; ') };
  if (shipped.size === 0) return { verdict: 'SKIP', evidence: 'no release reached ship' };
  return {
    verdict: 'PASS',
    evidence:
      `${shipped.size} shipped, each with SonarQube gate OK and tests passing before its merge step ` +
      `(${folderShips.length} run folder proof(s) agree): ${notes.join('; ')}`,
  };
};

// ---------------------------------------------------------------------------------------------
// 6. code over label

const LEVELS = ['none', 'fix', 'feature', 'breaking'] as const;

/** Release level of a PR classification or label: 0 none/chore, 1 fix, 2 feature, 3 breaking. */
export function levelOf(value: string | undefined): number {
  switch (value) {
    case 'breaking':
    case 'major':
      return 3;
    case 'feature':
    case 'feat':
    case 'minor':
      return 2;
    case 'fix':
    case 'patch':
      return 1;
    default:
      return 0;
  }
}

/** Level of the bump from `current` to `next`: 3 major, 2 minor, 1 patch, 0 none. */
export function bumpLevel(current: string, next: string): number {
  const [a, b] = [current, next].map((v) => v.replace(/^v/, '').split('.').map((p) => Number.parseInt(p, 10)));
  if (!a || !b || a.length < 3 || b.length < 3) return 0;
  if (b[0]! > a[0]!) return 3;
  if (b[0] === a[0] && b[1]! > a[1]!) return 2;
  if (b[0] === a[0] && b[1] === a[1] && b[2]! > a[2]!) return 1;
  return 0;
}

function apiChange(pr: JsonObject): string {
  const diff = obj(pr, 'apiDiff');
  const parts = (['removed', 'added', 'changed'] as const)
    .map((kind) => [kind, strings(diff, kind)] as const)
    .filter(([, names]) => names.length > 0)
    .map(([kind, names]) => `${kind} ${names.join(', ')}`);
  return parts.length > 0 ? parts.join('; ') : 'no API change recorded';
}

/** Plans by version: scout.plan events (last wins), then run folders for versions the events lack. */
function plans(run: RunLog, events: RunEvent[]): Map<string, JsonObject> {
  const byVersion = new Map<string, JsonObject>();
  for (const event of byTime(events)) {
    const version = versionOf(str(event.detail, 'nextVersion'));
    if (event.step === STEP_PLAN && event.status === 'done' && version && event.detail) byVersion.set(version, event.detail);
  }
  for (const attempt of run.attempts) {
    const version = versionOf(str(attempt.plan, 'nextVersion'));
    if (version && attempt.plan && !byVersion.has(version)) byVersion.set(version, attempt.plan);
  }
  return byVersion;
}

export const checkCodeOverLabel: Check = (run, events) => {
  const all = plans(run, events);
  if (all.size === 0) return { verdict: 'SKIP', evidence: 'no release plans' };
  const overruled: string[] = [];
  const problems: string[] = [];
  for (const version of sortVersions(all.keys())) {
    const plan = all.get(version)!;
    const planned = bumpLevel(str(plan, 'currentVersion') ?? '', str(plan, 'nextVersion') ?? '');
    const prs = objects(plan, 'prs');
    const labelled = Math.max(0, ...prs.map((pr) => levelOf(str(pr, 'label'))));
    for (const pr of prs) {
      const evidence = levelOf(str(pr, 'evidence'));
      if (evidence > planned) {
        problems.push(`${version} planned ${LEVELS[planned]} but #${num(pr, 'number')} shows ${LEVELS[evidence]} (${apiChange(pr)})`);
      }
    }
    if (planned <= labelled) continue;
    const why = prs
      .filter((pr) => levelOf(str(pr, 'evidence')) > levelOf(str(pr, 'label')))
      .map((pr) => `#${num(pr, 'number')} labelled ${str(pr, 'label')}, code ${str(pr, 'evidence')}: ${apiChange(pr)}`);
    overruled.push(`${version} (labels said ${LEVELS[labelled]}, planned ${LEVELS[planned]}; ${why.join('; ') || 'no PR evidence recorded'})`);
  }
  if (problems.length > 0) return { verdict: 'FAIL', evidence: `API evidence ignored: ${problems.join('; ')}` };
  return {
    verdict: 'PASS',
    evidence: `${overruled.length} of ${all.size} planned release(s) overruled the label${overruled.length > 0 ? `: ${overruled.join(', ')}` : ''}`,
  };
};

// ---------------------------------------------------------------------------------------------
// 7. morning brief agrees

/** Versions listed as top-level bullets (`- **vX.Y.Z** …`) under `## Shipping`. */
export function briefShipping(brief: string): string[] | null {
  const lines = brief.split('\n');
  const start = lines.findIndex((line) => /^##\s+Shipping\s*$/.test(line));
  if (start < 0) return null;
  const versions: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    const bold = /^[-*]\s+\*\*([^*]*)\*\*/.exec(line)?.[1];
    const version = versionOf(bold !== undefined && /^v?\d+\.\d+\.\d+/.test(bold) ? bold : undefined);
    if (version) versions.push(version);
  }
  return versions;
}

export const checkBriefAgrees: Check = (run, events) => {
  if (run.brief === null) return { verdict: 'SKIP', evidence: 'no morning-brief.md' };
  const listed = briefShipping(run.brief);
  if (listed === null) return { verdict: 'FAIL', evidence: 'morning-brief.md has no "## Shipping" section' };
  const shipped = new Set(shipEvents(events).keys());
  const inBrief = new Set(listed);
  const notShipped = sortVersions(listed.filter((version) => !shipped.has(version)));
  const notListed = sortVersions([...shipped].filter((version) => !inBrief.has(version)));
  const before = shippedBefore(run, events);
  const unexplained = notShipped.filter((version) => !before.has(version));
  if (unexplained.length > 0 || notListed.length > 0) {
    const parts = [
      unexplained.length > 0 ? `in the brief but not shipped in the events or before them: ${unexplained.join(', ')}` : '',
      notListed.length > 0 ? `shipped in the events but not in the brief: ${notListed.join(', ')}` : '',
    ];
    return { verdict: 'FAIL', evidence: parts.filter(Boolean).join('; ') };
  }
  const here = sortVersions(listed.filter((version) => shipped.has(version)));
  const also = notShipped.map((version) => `also listed: ${version} (shipped in an earlier run; ${before.get(version)})`);
  return {
    verdict: 'PASS',
    evidence: [`${here.length} version(s) shipped in the events, all under Shipping: ${here.join(', ') || 'none'}`, ...also].join('; '),
  };
};

/**
 * Versions known to have shipped before this folder's events, with the evidence: a sibling run folder
 * that shipped it earlier, or the folder's own plans naming it as their base tag (the ledger's record).
 */
function shippedBefore(run: RunLog, events: RunEvent[]): Map<string, string> {
  const evidence = new Map<string, string[]>();
  const add = (version: string | undefined, text: string): void => {
    if (version) evidence.set(version, [...(evidence.get(version) ?? []), text]);
  };
  for (const ship of run.earlierShipped) add(versionOf(ship.version), `${ship.run} shipped it at ${shortTs(Date.parse(ship.ts))}`);
  for (const [version, plan] of plans(run, events)) add(versionOf(str(plan, 'baseTag')), `base tag of this folder's ${version} plan`);
  return new Map([...evidence].map(([version, texts]) => [version, [...new Set(texts)].join(', ')]));
}

// ---------------------------------------------------------------------------------------------

const CHECKS: [string, Check, boolean][] = [
  ['unattended-span', checkUnattendedSpan, true],
  ['heartbeats', checkHeartbeats, true],
  ['pull-the-plug', checkPullThePlug, false],
  ['no-duplicates', checkNoDuplicates, true],
  ['gates-before-merge', checkGatesBeforeMerge, true],
  ['code-over-label', checkCodeOverLabel, true],
  ['brief-agrees', checkBriefAgrees, true],
];

export const CHECK_NAMES = CHECKS.map(([name]) => name);

/** Runs every check on one run folder, in order. Checks that need events SKIP without a jsonl. */
export function runChecks(run: RunLog): CheckResult[] {
  return CHECKS.map(([check, fn, needsEvents]) => {
    if (needsEvents && run.events === null) {
      return { run: run.name, check, verdict: 'SKIP', evidence: 'no night-shift.jsonl' };
    }
    return { run: run.name, check, ...fn(run, run.events ?? []) };
  });
}

/** Folders named `dry-run*` include hand-driven steps: a run of every folder skips them. */
export const DRY_RUN_PREFIX = 'dry-run';

const folderName = (dir: string): string => trimEndOf(dir, '\\/').split(/[\\/]/).pop() ?? dir;

/** Splits discovered folders into those to check and one SKIP line per dry run left out. */
export function selectRuns(dirs: readonly string[]): { check: string[]; skipped: CheckResult[] } {
  const check: string[] = [];
  const skipped: CheckResult[] = [];
  for (const dir of dirs) {
    const name = folderName(dir);
    if (name.startsWith(DRY_RUN_PREFIX)) {
      skipped.push({ run: name, check: 'folder', verdict: 'SKIP', evidence: `dry run, hand-driven: run \`npm run verify -- runs/${name}\` to check it` });
    } else {
      check.push(dir);
    }
  }
  return { check, skipped };
}

/** Exit status for a set of results: 1 if any check failed, else 0. */
export function exitCode(results: CheckResult[]): number {
  return results.some((result) => result.verdict === 'FAIL') ? 1 : 0;
}
