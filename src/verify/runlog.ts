/**
 * Reads one published run folder (`runs/<name>/`) from disk for the offline verifier.
 *
 * Dependency-free on purpose: `scripts/verify.ts` runs with Node's type stripping and imports this
 * file by its `.ts` name, so it must not import other modules from `src/` at runtime.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export type JsonObject = Record<string, unknown>;

/** One line of `night-shift.jsonl`. */
export interface RunEvent {
  /** 1-based line number in the jsonl file. */
  line: number;
  ts: string;
  /** `ts` as epoch milliseconds. */
  time: number;
  releaseId: string | null;
  agent: string | null;
  step: string | null;
  stepNo: number | null;
  status: string | null;
  detail: JsonObject | null;
  message: string;
}

/** One timestamped line of `supervisor.log`, e.g. `2026-12-21T12:54:05Z supervisor: crew exited with code 137`. */
export interface SupervisorLine {
  line: number;
  ts: string;
  time: number;
  text: string;
}

/** One `run-<timestamp>/` folder: the handoff artifacts of one release attempt. Missing files are undefined. */
export interface ReleaseAttempt {
  folder: string;
  plan?: JsonObject;
  draft?: JsonObject;
  pr?: JsonObject;
  proof?: JsonObject;
  ship?: JsonObject;
}

export interface RunLog {
  /** Folder name, e.g. `6h-run-2026-12-21`. */
  name: string;
  dir: string;
  /** Null when the folder has no `night-shift.jsonl`. */
  events: RunEvent[] | null;
  /** Null when the folder has no `supervisor.log`. */
  supervisor: SupervisorLine[] | null;
  /** Text of `morning-brief.md`, null when absent. */
  brief: string | null;
  attempts: ReleaseAttempt[];
  /** Text of `pull-the-plug.out` (the crew's output during a hand-run plug test), null when absent. */
  plugOut: string | null;
  /** `transcript-*.txt` files: terminal transcripts of `scripts/pull-the-plug.sh`, recounts last. */
  transcripts: PlugTranscript[];
  /** Releases shipped in sibling run folders before this folder's first event, oldest first. */
  earlierShipped: EarlierShip[];
  /** Unreadable lines and files, as human-readable notes. */
  problems: string[];
}

/** A release a sibling run folder shipped before this folder's night began. */
export interface EarlierShip {
  /** `vX.Y.Z`. */
  version: string;
  /** The sibling folder's name. */
  run: string;
  ts: string;
}

/** One count line of the plug script, e.g. `release PRs      1`. */
export interface PlugCount {
  label: string;
  value: number;
}

/** What one transcript of `scripts/pull-the-plug.sh` printed. */
export interface PlugTranscript {
  /** File name, e.g. `transcript-plug-check.txt`. */
  name: string;
  /** The command line (`$ scripts/pull-the-plug.sh --after merge`), null when not recorded. */
  command: string | null;
  /** A `--check` run only recounts; it starts and kills nothing. */
  recount: boolean;
  verdict: 'PASS' | 'FAIL' | null;
  /** The whole `pull-the-plug: PASS|FAIL, …` line. */
  verdictLine: string | null;
  /** The release the counts are for, from `--- owner/name vX.Y.Z (status) ---`. */
  release: string | null;
  counts: PlugCount[];
  /** `ignored PR #N: …` lines: PRs the count left out, and why. */
  ignored: string[];
}

const PLUG_COUNT = /^(release PRs|tags|releases)\s+(\d+)\s*$/;

/** `vX.Y.Z…` from a `--- owner/name vX.Y.Z… (status) ---` line. */
function transcriptRelease(line: string): string | undefined {
  const release = /^--- \S+ (\S+) \(/.exec(line)?.[1];
  return release !== undefined && /^v\d+\.\d+\.\d+/.test(release) ? release : undefined;
}

/** Parses one pull-the-plug transcript. Pure, so the report loader can share it. */
export function parsePlugTranscript(name: string, text: string): PlugTranscript {
  const lines = text.split('\n').map((line) => line.trimEnd());
  const command = lines.find((line) => line.startsWith('$ '))?.slice(2) ?? null;
  const verdictLine = lines.filter((line) => /^pull-the-plug: (PASS|FAIL)\b/.test(line)).at(-1) ?? null;
  const counts = lines.flatMap((line) => {
    const match = PLUG_COUNT.exec(line);
    return match?.[1] && match[2] ? [{ label: match[1], value: Number(match[2]) }] : [];
  });
  return {
    name,
    command,
    recount: command !== null && /(^|\s)--check(\s|$)/.test(command),
    verdict: verdictLine === null ? null : verdictLine.includes('PASS') ? 'PASS' : 'FAIL',
    verdictLine,
    release: lines.map(transcriptRelease).find((value) => value !== undefined) ?? null,
    counts,
    ignored: lines.filter((line) => /^ignored PR #\d+:/.test(line)),
  };
}

/** Plug runs before recounts (`--check`), each group by name: the last one is the final word. */
export function orderTranscripts(transcripts: readonly PlugTranscript[]): PlugTranscript[] {
  return [...transcripts].sort((a, b) => Number(a.recount) - Number(b.recount) || a.name.localeCompare(b.name));
}

/** Reads `transcript-*.txt` in `dir`, ordered by {@link orderTranscripts}. */
export function readTranscripts(dir: string): PlugTranscript[] {
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter((name) => /^transcript-.*\.txt$/.test(name));
  return orderTranscripts(names.map((name) => parsePlugTranscript(name, readFileSync(join(dir, name), 'utf8'))));
}

const ARTIFACTS = ['plan', 'draft', 'pr', 'proof', 'ship'] as const;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(record: JsonObject, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

function readText(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

export function parseEvents(text: string, problems: string[]): RunEvent[] {
  const events: RunEvent[] = [];
  text.split('\n').forEach((raw, index) => {
    const line = index + 1;
    if (raw.trim() === '') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      problems.push(`night-shift.jsonl line ${line} is not JSON`);
      return;
    }
    const ts = isObject(parsed) ? str(parsed, 'ts') : null;
    const time = ts === null ? Number.NaN : Date.parse(ts);
    if (!isObject(parsed) || ts === null || Number.isNaN(time)) {
      problems.push(`night-shift.jsonl line ${line} has no valid ts`);
      return;
    }
    const stepNo = parsed.step_no;
    const detail = parsed.detail;
    events.push({
      line,
      ts,
      time,
      releaseId: str(parsed, 'release_id'),
      agent: str(parsed, 'agent'),
      step: str(parsed, 'step'),
      stepNo: typeof stepNo === 'number' ? stepNo : null,
      status: str(parsed, 'status'),
      detail: isObject(detail) ? detail : null,
      message: str(parsed, 'message') ?? '',
    });
  });
  return events;
}

const SUPERVISOR_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/;

/** A `<ISO timestamp><whitespace><text>` line split in two, or null; `text` holds no line terminator. */
function supervisorLine(line: string): { ts: string; text: string } | null {
  const ts = SUPERVISOR_TS.exec(line)?.[0];
  if (ts === undefined) return null;
  const rest = line.slice(ts.length);
  const text = rest.trimStart();
  return text.length === rest.length || /[\n\r\u2028\u2029]/.test(text) ? null : { ts, text };
}

export function parseSupervisor(text: string, problems: string[]): SupervisorLine[] {
  const lines: SupervisorLine[] = [];
  text.split('\n').forEach((raw, index) => {
    if (raw.trim() === '') return;
    const match = supervisorLine(raw.trim());
    if (match === null) {
      problems.push(`supervisor.log line ${index + 1} has no timestamp`);
      return;
    }
    lines.push({ line: index + 1, ts: match.ts, time: Date.parse(match.ts), text: match.text });
  });
  return lines;
}

function readAttempt(dir: string, folder: string, problems: string[]): ReleaseAttempt {
  const attempt: ReleaseAttempt = { folder };
  for (const kind of ARTIFACTS) {
    const text = readText(join(dir, folder, `${kind}.json`));
    if (text === null) continue;
    try {
      const parsed: unknown = JSON.parse(text);
      if (isObject(parsed)) attempt[kind] = parsed;
      else problems.push(`${folder}/${kind}.json is not a JSON object`);
    } catch {
      problems.push(`${folder}/${kind}.json is not JSON`);
    }
  }
  return attempt;
}

/** Reads a run folder. Missing inputs become null; it throws only when `dir` is not a directory. */
export function loadRun(dir: string): RunLog {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
  const problems: string[] = [];
  const jsonl = readText(join(dir, 'night-shift.jsonl'));
  const supervisor = readText(join(dir, 'supervisor.log'));
  const attempts = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('run-'))
    .map((entry) => entry.name)
    .sort()
    .map((folder) => readAttempt(dir, folder, problems));
  const events = jsonl === null ? null : parseEvents(jsonl, problems);
  return {
    name: basename(dir),
    dir,
    events,
    supervisor: supervisor === null ? null : parseSupervisor(supervisor, problems),
    brief: readText(join(dir, 'morning-brief.md')),
    attempts,
    plugOut: readText(join(dir, 'pull-the-plug.out')),
    transcripts: readTranscripts(dir),
    earlierShipped: events === null || events.length === 0 ? [] : shippedBefore(dirname(dir), basename(dir), Math.min(...events.map((event) => event.time))),
    problems,
  };
}

/** `vX.Y.Z…` after the first `@` whose rest of `id` is a version with no whitespace, e.g. `owner/repo@v2.0.0`. */
function versionAfterAt(id: string): string | undefined {
  let lastSpace = id.length - 1;
  while (lastSpace >= 0 && !/\s/.test(id.charAt(lastSpace))) lastSpace--;
  for (let at = id.indexOf('@', lastSpace + 1); at >= 0; at = id.indexOf('@', at + 1)) {
    const rest = id.slice(at + 1);
    if (/^v\d+\.\d+\.\d+/.test(rest)) return rest;
  }
  return undefined;
}

/** Versions a step-7 `done` event with verdict `shipped` names. */
function shippedIn(events: readonly RunEvent[]): { version: string; time: number; ts: string }[] {
  return events.flatMap((event) => {
    if (event.step !== 'shipper.merge_tag_release' || event.status !== 'done' || event.detail?.verdict !== 'shipped') return [];
    const version = versionAfterAt(event.releaseId ?? '');
    return version ? [{ version, time: event.time, ts: event.ts }] : [];
  });
}

/** Releases the sibling run folders of `own` under `root` shipped before `before` (epoch ms). */
export function shippedBefore(root: string, own: string, before: number): EarlierShip[] {
  const ships: (EarlierShip & { time: number })[] = [];
  for (const sibling of discoverRuns(root)) {
    const run = basename(sibling);
    if (run === own) continue;
    const events = parseEvents(readFileSync(join(sibling, 'night-shift.jsonl'), 'utf8'), []);
    for (const ship of shippedIn(events)) {
      if (ship.time < before) ships.push({ version: ship.version, run, ts: ship.ts, time: ship.time });
    }
  }
  return ships.sort((a, b) => a.time - b.time).map(({ version, run, ts }) => ({ version, run, ts }));
}

/** Every folder directly under `root` that has a `night-shift.jsonl`, sorted by name. */
export function discoverRuns(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, 'night-shift.jsonl')))
    .map((entry) => join(root, entry.name))
    .sort();
}
