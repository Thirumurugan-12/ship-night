import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JSON_LOG_FILE, TEXT_LOG_FILE, formatTimestamp, openLogger } from '../../src/log/logger.js';

const AT = new Date('2026-12-20T03:04:05.678Z');

describe('logger', () => {
  let dir: string;
  const lines = (file: string): string[] => readFileSync(join(dir, file), 'utf8').trimEnd().split('\n');

  beforeEach(() => {
    dir = join(mkdtempSync(join(tmpdir(), 'ship-night-log-')), 'runs');
  });

  afterEach(() => rmSync(join(dir, '..'), { recursive: true, force: true }));

  it('formats timestamps as YYYY-MM-DD HH:MM:SS in UTC', () => {
    expect(formatTimestamp(AT)).toBe('2026-12-20 03:04:05');
  });

  it('writes every event to both logs as it happens', () => {
    const logger = openLogger({ dir, runId: 'run-1', now: () => AT });
    logger.log({ agent: 'system', message: 'process started' });
    expect(lines(TEXT_LOG_FILE)).toEqual(['2026-12-20 03:04:05  system  process started']);

    logger.log({
      agent: 'scout',
      step: 'scout.plan',
      message: 'found 3 PRs',
      releaseId: 'repo@v1.6.0',
      stepNo: 1,
      status: 'done',
      durationMs: 1200,
      detail: { prs: 3 },
    });
    logger.close();

    expect(lines(TEXT_LOG_FILE)[1]).toBe('2026-12-20 03:04:05  scout  scout.plan  found 3 PRs');
    const [first, second] = lines(JSON_LOG_FILE).map((line) => JSON.parse(line) as unknown);
    expect(first).toEqual({
      ts: AT.toISOString(),
      run_id: 'run-1',
      release_id: null,
      agent: 'system',
      step: null,
      step_no: null,
      status: null,
      duration_ms: null,
      detail: null,
      message: 'process started',
    });
    expect(second).toMatchObject({ release_id: 'repo@v1.6.0', step_no: 1, status: 'done', duration_ms: 1200, detail: { prs: 3 } });
  });

  it('appends to existing logs on restart and refuses writes after close', () => {
    const first = openLogger({ dir, runId: 'run-1', now: () => AT });
    first.log({ agent: 'system', message: 'process started' });
    first.close();
    first.close();
    expect(() => first.log({ agent: 'system', message: 'late' })).toThrow(/closed/);

    const second = openLogger({ dir, runId: 'run-2', now: () => AT });
    second.log({ agent: 'system', message: 'resumed v1.6.0 at step 3 of 8 (drafter.changelog)' });
    second.close();
    expect(lines(TEXT_LOG_FILE)).toHaveLength(2);
    expect(lines(JSON_LOG_FILE)).toHaveLength(2);
  });
});
