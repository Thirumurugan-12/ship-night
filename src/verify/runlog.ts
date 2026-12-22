/**
 * Reads one published run folder (`runs/<name>/`) from disk for the offline verifier.
 *
 * Dependency-free on purpose: `scripts/verify.ts` runs with Node's type stripping and imports this
 * file by its `.ts` name, so it must not import other modules from `src/` at runtime.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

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
  /** Unreadable lines and files, as human-readable notes. */
  problems: string[];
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

const SUPERVISOR_LINE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+(.*)$/;

export function parseSupervisor(text: string, problems: string[]): SupervisorLine[] {
  const lines: SupervisorLine[] = [];
  text.split('\n').forEach((raw, index) => {
    if (raw.trim() === '') return;
    const match = SUPERVISOR_LINE.exec(raw.trim());
    if (!match?.[1] || match[2] === undefined) {
      problems.push(`supervisor.log line ${index + 1} has no timestamp`);
      return;
    }
    lines.push({ line: index + 1, ts: match[1], time: Date.parse(match[1]), text: match[2] });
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
  return {
    name: basename(dir),
    dir,
    events: jsonl === null ? null : parseEvents(jsonl, problems),
    supervisor: supervisor === null ? null : parseSupervisor(supervisor, problems),
    brief: readText(join(dir, 'morning-brief.md')),
    attempts,
    problems,
  };
}

/** Every folder directly under `root` that has a `night-shift.jsonl`, sorted by name. */
export function discoverRuns(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, 'night-shift.jsonl')))
    .map((entry) => join(root, entry.name))
    .sort();
}
