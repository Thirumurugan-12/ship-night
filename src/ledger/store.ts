import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';

/** The eight steps of one release, in order (the "N of 8" in the log). */
export const RELEASE_STEPS = [
  'scout.plan',
  'drafter.branch',
  'drafter.changelog',
  'drafter.push',
  'shipper.open_pr',
  'prover.verify',
  'shipper.merge_tag_release',
  'shipper.brief',
] as const;

export type StepName = (typeof RELEASE_STEPS)[number];
export type StepStatus = 'pending' | 'running' | 'done' | 'failed' | 'refused';
export type ReleaseStatus = 'active' | 'shipped' | 'refused';

export interface Release {
  releaseId: string;
  repo: string;
  version: string;
  baseTag: string;
  status: ReleaseStatus;
  createdAt: string;
  updatedAt: string;
}

export interface Step {
  idemKey: string;
  releaseId: string;
  step: string;
  stepNo: number;
  status: StepStatus;
  attempt: number;
  startedAt: string | null;
  finishedAt: string | null;
  detail: unknown;
}

export interface LedgerOptions {
  /** Clock used for every timestamp; injectable for tests. */
  now?: () => Date;
}

const SCHEMA = `
create table if not exists releases (
  release_id text primary key,
  repo text, version text, base_tag text, status text,
  created_at text, updated_at text
);
create table if not exists steps (
  idem_key text primary key,
  release_id text, step text, step_no int,
  status text,
  attempt int, started_at text, finished_at text, detail text
);
create table if not exists effects (
  effect_key text primary key,
  effect_type text, external_id text, created_at text
);
`;

/** sha256(repo|version|name): the key of a step (name = step) or of an effect (name = effect type). */
export function idemKey(repo: string, version: string, name: string): string {
  return createHash('sha256').update(`${repo}|${version}|${name}`).digest('hex');
}

export function releaseIdFor(repo: string, version: string): string {
  return `${repo}@v${version}`;
}

export function openLedger(path: string, options: LedgerOptions = {}): Ledger {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.exec('pragma journal_mode = wal; pragma synchronous = full;');
  db.exec(SCHEMA);
  return new Ledger(db, options.now ?? (() => new Date()));
}

type Row = Record<string, SQLOutputValue>;

function text(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') {
    throw new TypeError(`Ledger column ${column} is not text`);
  }
  return value;
}

function optionalText(row: Row, column: string): string | null {
  return row[column] === null ? null : text(row, column);
}

function integer(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' && typeof value !== 'bigint') {
    throw new TypeError(`Ledger column ${column} is not an integer`);
  }
  return Number(value);
}

function toRelease(row: Row): Release {
  return {
    releaseId: text(row, 'release_id'),
    repo: text(row, 'repo'),
    version: text(row, 'version'),
    baseTag: text(row, 'base_tag'),
    status: text(row, 'status') as ReleaseStatus,
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
}

function toStep(row: Row): Step {
  const detail = optionalText(row, 'detail');
  return {
    idemKey: text(row, 'idem_key'),
    releaseId: text(row, 'release_id'),
    step: text(row, 'step'),
    stepNo: integer(row, 'step_no'),
    status: text(row, 'status') as StepStatus,
    attempt: integer(row, 'attempt'),
    startedAt: optionalText(row, 'started_at'),
    finishedAt: optionalText(row, 'finished_at'),
    detail: detail === null ? null : JSON.parse(detail),
  };
}

export class Ledger {
  readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, now: () => Date) {
    this.db = db;
    this.now = now;
  }

  timestamp(): string {
    return this.now().toISOString();
  }

  /** Runs `work` inside one write transaction, rolling back if it throws. */
  transaction<T>(work: () => T): T {
    this.db.exec('begin immediate');
    try {
      const result = work();
      this.db.exec('commit');
      return result;
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  /**
   * Creates the release (status `active`) with all eight steps `pending`, or refreshes its
   * base tag if it already exists. Existing step progress is never touched.
   */
  upsertRelease(input: { repo: string; version: string; baseTag: string }): Release {
    const releaseId = releaseIdFor(input.repo, input.version);
    const now = this.timestamp();
    this.transaction(() => {
      this.db
        .prepare(
          `insert into releases (release_id, repo, version, base_tag, status, created_at, updated_at)
           values (?, ?, ?, ?, 'active', ?, ?)
           on conflict (release_id) do update set base_tag = excluded.base_tag, updated_at = excluded.updated_at`,
        )
        .run(releaseId, input.repo, input.version, input.baseTag, now, now);
      const insertStep = this.db.prepare(
        `insert into steps (idem_key, release_id, step, step_no, status, attempt)
         values (?, ?, ?, ?, 'pending', 0)
         on conflict (idem_key) do nothing`,
      );
      RELEASE_STEPS.forEach((step, index) => {
        insertStep.run(idemKey(input.repo, input.version, step), releaseId, step, index + 1);
      });
    });
    return this.requireRelease(releaseId);
  }

  getRelease(releaseId: string): Release | undefined {
    const row = this.db.prepare('select * from releases where release_id = ?').get(releaseId);
    return row ? toRelease(row) : undefined;
  }

  /** The most recently created release of `repo` that is neither shipped nor refused. */
  getActiveRelease(repo: string): Release | undefined {
    const row = this.db
      .prepare(
        `select * from releases where repo = ? and status = 'active'
         order by created_at desc, rowid desc limit 1`,
      )
      .get(repo);
    return row ? toRelease(row) : undefined;
  }

  /** Every release of `repo`, oldest first. */
  listReleases(repo: string): Release[] {
    return this.db
      .prepare('select * from releases where repo = ? order by created_at, rowid')
      .all(repo)
      .map(toRelease);
  }

  setReleaseStatus(releaseId: string, status: ReleaseStatus): void {
    this.transaction(() => {
      this.db
        .prepare('update releases set status = ?, updated_at = ? where release_id = ?')
        .run(status, this.timestamp(), releaseId);
    });
  }

  /**
   * Marks a step `running` and returns its attempt number (1 on the first try). A step left
   * `running` by a crash is simply re-entered with the next attempt number. Throws for a step
   * that is already `done`: finished work is never redone.
   */
  beginStep(releaseId: string, step: string, stepNo: number): number {
    return this.transaction(() => {
      const release = this.requireRelease(releaseId);
      const key = idemKey(release.repo, release.version, step);
      const existing = this.findStep(key);
      if (existing?.status === 'done') {
        throw new Error(`Step ${step} of ${releaseId} is already done`);
      }
      const attempt = (existing?.attempt ?? 0) + 1;
      this.db
        .prepare(
          `insert into steps (idem_key, release_id, step, step_no, status, attempt, started_at, finished_at, detail)
           values (?, ?, ?, ?, 'running', ?, ?, null, null)
           on conflict (idem_key) do update set
             status = 'running', attempt = excluded.attempt, step_no = excluded.step_no,
             started_at = excluded.started_at, finished_at = null`,
        )
        .run(key, releaseId, step, stepNo, attempt, this.timestamp());
      return attempt;
    });
  }

  completeStep(releaseId: string, step: string, detail?: unknown): void {
    this.finishStep(releaseId, step, 'done', detail);
  }

  failStep(releaseId: string, step: string, detail?: unknown): void {
    this.finishStep(releaseId, step, 'failed', detail);
  }

  /** Marks the step `refused` and the whole release `refused` in one transaction. */
  refuseStep(releaseId: string, step: string, detail?: unknown): void {
    this.transaction(() => {
      this.writeFinish(releaseId, step, 'refused', detail);
      this.db
        .prepare(`update releases set status = 'refused', updated_at = ? where release_id = ?`)
        .run(this.timestamp(), releaseId);
    });
  }

  getSteps(releaseId: string): Step[] {
    return this.db
      .prepare('select * from steps where release_id = ? order by step_no')
      .all(releaseId)
      .map(toStep);
  }

  /** The first step (by step number) that is not `done`, or `undefined` when all are done. */
  firstUnfinishedStep(releaseId: string): Step | undefined {
    return this.getSteps(releaseId).find((step) => step.status !== 'done');
  }

  private finishStep(releaseId: string, step: string, status: StepStatus, detail: unknown): void {
    this.transaction(() => this.writeFinish(releaseId, step, status, detail));
  }

  private writeFinish(releaseId: string, step: string, status: StepStatus, detail: unknown): void {
    const release = this.requireRelease(releaseId);
    const result = this.db
      .prepare('update steps set status = ?, finished_at = ?, detail = ? where idem_key = ?')
      .run(
        status,
        this.timestamp(),
        detail === undefined ? null : JSON.stringify(detail),
        idemKey(release.repo, release.version, step),
      );
    if (Number(result.changes) === 0) {
      throw new Error(`Step ${step} of ${releaseId} was never started`);
    }
  }

  private findStep(key: string): Step | undefined {
    const row = this.db.prepare('select * from steps where idem_key = ?').get(key);
    return row ? toStep(row) : undefined;
  }

  private requireRelease(releaseId: string): Release {
    const release = this.getRelease(releaseId);
    if (!release) {
      throw new Error(`Unknown release ${releaseId}`);
    }
    return release;
  }
}
