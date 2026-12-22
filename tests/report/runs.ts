import { join } from 'node:path';
import { loadShift } from '../../src/report/load.js';
import type { ShiftRecord } from '../../src/report/record.js';

/** The two real run folders the report is built from. */
export const SIX_HOUR_RUN = join(import.meta.dirname, '../../runs/6h-run-2026-12-21');
export const DRY_RUN = join(import.meta.dirname, '../../runs/dry-run-2026-12-20');
/** A single release with a deliberate kill -9 after the merge, run by hand with scripts/pull-the-plug.sh. */
export const FAULT_RUN = join(import.meta.dirname, '../../runs/fault-injection-2026-12-22');

export const sixHour = (): ShiftRecord => loadShift(SIX_HOUR_RUN);
export const dryRun = (): ShiftRecord => loadShift(DRY_RUN);

/** The six-hour record with hostile text in the places renderers print verbatim. */
export function hostile(): ShiftRecord {
  const record = structuredClone(sixHour());
  const evil = '<script>alert("x")</script> & <b>bold</b> @everyone';
  const risk = record.risks[0];
  if (risk) {
    risk.pr.title = evil;
    risk.pr.explanation = `labelled fix, but ${evil}`;
  }
  record.name = 'evil<run>';
  record.repo = 'o/<r>';
  record.issues = [];
  record.problems = [{ kind: 'issues', level: 'error', groups: [{ count: 1, example: evil }] }];
  return record;
}

/** A record with many releases and problems, to push every size limit. */
export function huge(): ShiftRecord {
  const record = structuredClone(sixHour());
  const template = record.releases[3];
  if (template) {
    record.releases = Array.from({ length: 80 }, (_, index) => ({ ...structuredClone(template), version: `3.${index}.0` }));
  }
  record.risks = Array.from({ length: 40 }, (_, index) => ({ ...structuredClone(record.risks[0] as ShiftRecord['risks'][number]), version: `3.${index}.0` }));
  record.problems = Array.from({ length: 30 }, (_, index) => ({ kind: 'unfinished', version: `9.${index}.0`, prNumber: index, attempts: 2 }));
  return record;
}
