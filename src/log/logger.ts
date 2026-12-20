import { closeSync, fsyncSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export const TEXT_LOG_FILE = 'night-shift.log';
export const JSON_LOG_FILE = 'night-shift.jsonl';

export interface LogEvent {
  agent: string;
  /** Step name; omitted for process-level events such as `system  process started`. */
  step?: string;
  message: string;
  releaseId?: string;
  stepNo?: number;
  status?: string;
  durationMs?: number;
  detail?: unknown;
}

export interface LoggerOptions {
  /** Directory holding both logs, usually `runs`. */
  dir: string;
  runId: string;
  now?: () => Date;
}

export interface Logger {
  log(event: LogEvent): void;
  close(): void;
}

const pad = (value: number): string => String(value).padStart(2, '0');

/** `YYYY-MM-DD HH:MM:SS` in UTC, so lines from different machines sort together. */
export function formatTimestamp(date: Date): string {
  const day = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  return `${day} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

export function formatTextLine(date: Date, event: LogEvent): string {
  return [formatTimestamp(date), event.agent, event.step, event.message]
    .filter((part) => part !== undefined && part !== '')
    .join('  ');
}

export function formatJsonLine(date: Date, runId: string, event: LogEvent): string {
  return JSON.stringify({
    ts: date.toISOString(),
    run_id: runId,
    release_id: event.releaseId ?? null,
    agent: event.agent,
    step: event.step ?? null,
    step_no: event.stepNo ?? null,
    status: event.status ?? null,
    duration_ms: event.durationMs ?? null,
    detail: event.detail ?? null,
    message: event.message,
  });
}

/** Appends one line and forces it to disk, so a `kill -9` never loses a logged event. */
function appendDurably(fd: number, line: string): void {
  writeSync(fd, `${line}\n`);
  fsyncSync(fd);
}

/** Opens both logs in append mode; every event is written to both as it happens. */
export function openLogger(options: LoggerOptions): Logger {
  mkdirSync(options.dir, { recursive: true });
  const textFd = openSync(join(options.dir, TEXT_LOG_FILE), 'a');
  const jsonFd = openSync(join(options.dir, JSON_LOG_FILE), 'a');
  const now = options.now ?? (() => new Date());
  let closed = false;

  return {
    log(event) {
      if (closed) {
        throw new Error('Logger is closed');
      }
      const date = now();
      appendDurably(textFd, formatTextLine(date, event));
      appendDurably(jsonFd, formatJsonLine(date, options.runId, event));
    },
    close() {
      if (!closed) {
        closed = true;
        closeSync(textFd);
        closeSync(jsonFd);
      }
    },
  };
}
