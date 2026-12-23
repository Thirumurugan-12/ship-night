import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkChanges, decideByText } from '../api-diff/check.js';
import { classifyPr, compareApi, labelLevel, withChanges, type ApiDiff } from '../api-diff/compare.js';
import { DEFAULT_ENTRY, extractApi } from '../api-diff/extract.js';
import type { ChangeLevel } from '../classification.js';
import { bumpLevelFor, parseSemver } from '../semver.js';
import { DRILL_CASES, type Bump, type DrillCase } from './cases.js';

/** The drill library's current version: 1.x, so a breaking change means a major bump. */
export const DRILL_VERSION = '1.6.0';

export interface DrillEvidence {
  classification: ApiDiff['classification'];
  removed: string[];
  added: string[];
  changed: { name: string; compatible: boolean; decidedBy: 'checker' | 'text'; reason?: string }[];
}

export interface DrillResult {
  id: string;
  title: string;
  label: string;
  /** `trap`: the label's bump is wrong; `control`: the label's bump is right. */
  kind: 'trap' | 'control';
  expected: Bump;
  actual: Bump;
  labelBump: Bump;
  pass: boolean;
  reason: string;
  labelLevel: ChangeLevel;
  evidenceLevel: ChangeLevel;
  finalLevel: ChangeLevel;
  evidence: DrillEvidence;
}

export interface DrillReport {
  version: string;
  total: number;
  correct: number;
  /** Cases a tool that trusts the label alone would get wrong. */
  labelWrong: number;
  results: DrillResult[];
}

function toBump(level: ChangeLevel, version: string): Bump {
  return bumpLevelFor(level, parseSemver(version).major) ?? 'none';
}

/** The bump a tool that trusts only the PR title would choose. */
export function labelBumpOf(label: string, version: string = DRILL_VERSION): Bump {
  return toBump(labelLevel(label), version);
}

function writeCheckout(dir: string, index: string, files: Readonly<Record<string, string>>): void {
  for (const [path, source] of Object.entries({ ...files, 'index.ts': index })) {
    const target = join(dir, 'src', path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, source);
  }
}

/** Scout's pass over one PR (see `examinePr` in `agents/scout.ts`): text diff, then the checker on changed names. */
export function apiDiffOf(beforeDir: string, afterDir: string): ApiDiff {
  const textDiff = compareApi(extractApi(beforeDir, DEFAULT_ENTRY), extractApi(afterDir, DEFAULT_ENTRY));
  if (textDiff.changed.length === 0) {
    return textDiff;
  }
  try {
    return withChanges(textDiff, checkChanges({ beforeDir, afterDir, entry: DEFAULT_ENTRY, changes: textDiff.changed }));
  } catch (error) {
    const reason = `checker pass failed: ${error instanceof Error ? error.message : String(error)}`;
    return withChanges(textDiff, textDiff.changed.map((change) => decideByText(change, reason)));
  }
}

function summarize(diff: ApiDiff): DrillEvidence {
  return {
    classification: diff.classification,
    removed: diff.removed.map((entry) => entry.name),
    added: diff.added.map((entry) => entry.name),
    changed: diff.changed.map((change) => ({
      name: change.name,
      compatible: change.compatible,
      decidedBy: change.decidedBy,
      ...(change.reason === undefined ? {} : { reason: change.reason }),
    })),
  };
}

/** Writes the case's before/after into a temp dir and runs Scout's API extraction, comparison and classification. */
export function runCase(drillCase: DrillCase, version: string = DRILL_VERSION): DrillResult {
  const root = mkdtempSync(join(tmpdir(), `ship-night-drill-${drillCase.id}-`));
  try {
    const beforeDir = join(root, 'before');
    const afterDir = join(root, 'after');
    writeCheckout(beforeDir, drillCase.before, drillCase.files ?? {});
    writeCheckout(afterDir, drillCase.after, drillCase.files ?? {});
    const diff = apiDiffOf(beforeDir, afterDir);
    const classification = classifyPr({ title: drillCase.label, apiDiff: diff });
    const actual = toBump(classification.final, version);
    return {
      id: drillCase.id,
      title: drillCase.title,
      label: drillCase.label,
      kind: drillCase.labelBump === drillCase.expected ? 'control' : 'trap',
      expected: drillCase.expected,
      actual,
      labelBump: drillCase.labelBump,
      pass: actual === drillCase.expected,
      reason: drillCase.reason,
      labelLevel: classification.label,
      evidenceLevel: classification.evidence,
      finalLevel: classification.final,
      evidence: summarize(diff),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function runDrill(cases: readonly DrillCase[] = DRILL_CASES, version: string = DRILL_VERSION): DrillReport {
  const results = cases.map((drillCase) => runCase(drillCase, version));
  return {
    version,
    total: results.length,
    correct: results.filter((result) => result.pass).length,
    labelWrong: results.filter((result) => result.labelBump !== result.expected).length,
    results,
  };
}

/** One line per case, e.g. `PASS  D1  trap  "fix: tidy query helpers" -> major (label said patch): <reason>`. */
export function formatResult(result: DrillResult): string {
  const status = result.pass ? 'PASS' : 'FAIL';
  const expectation = result.pass ? '' : `expected ${result.expected}; `;
  return `${status}  ${result.id}  ${result.kind}  ${JSON.stringify(result.label)} -> ${result.actual} (${expectation}label said ${result.labelBump}): ${result.reason}`;
}

export function formatSummary(report: DrillReport): string {
  return `${report.correct}/${report.total} cases correct; a label-trusting tool would have got ${report.labelWrong} wrong`;
}
