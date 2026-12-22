import { describe, expect, it } from 'vitest';
import { DRILL_CASES } from '../../src/drill/cases.js';
import { DRILL_VERSION, formatResult, formatSummary, labelBumpOf, runCase, runDrill, type DrillResult } from '../../src/drill/run.js';

describe('drill cases', () => {
  it('has at least 16 cases with unique, sequential ids', () => {
    expect(DRILL_CASES.length).toBeGreaterThanOrEqual(16);
    expect(DRILL_CASES.map((drillCase) => drillCase.id)).toEqual(DRILL_CASES.map((_, index) => `D${index + 1}`));
  });

  it.each(DRILL_CASES.map((drillCase) => [drillCase.id, drillCase] as const))('%s states the bump its label implies', (_id, drillCase) => {
    expect(labelBumpOf(drillCase.label)).toBe(drillCase.labelBump);
  });

  it('has at least 5 fix:/chore: traps where the code demands major', () => {
    const traps = DRILL_CASES.filter((drillCase) => /^(fix|chore)\b/.test(drillCase.label) && drillCase.expected === 'major');
    expect(traps.length).toBeGreaterThanOrEqual(5);
  });
});

describe('runDrill', () => {
  const report = runDrill();

  it.each(report.results.map((result) => [result.id, result] as const))('%s: Ship Night chooses the expected bump', (_id, result) => {
    expect(result.actual, JSON.stringify(result.evidence)).toBe(result.expected);
    expect(result.pass).toBe(true);
  });

  it('counts the cases a label-trusting tool gets wrong', () => {
    expect(report.version).toBe(DRILL_VERSION);
    expect(report.correct).toBe(report.total);
    expect(report.labelWrong).toBe(report.results.filter((result) => result.kind === 'trap').length);
    expect(report.labelWrong).toBeGreaterThanOrEqual(5);
  });

  it('prints one line per case and a summary', () => {
    const d2 = report.results.find((result) => result.id === 'D2');
    expect(d2 && formatResult(d2)).toBe(
      'PASS  D2  trap  "fix: tidy query helpers" -> major (label said patch): a rename removes encodeQueryItem; adding encodeQueryEntry does not bring the old name back',
    );
    expect(formatSummary(report)).toBe(`${report.total}/${report.total} cases correct; a label-trusting tool would have got ${report.labelWrong} wrong`);
  });
});

describe('runCase', () => {
  it('reports a miss when the expectation is wrong', () => {
    const [first] = DRILL_CASES;
    if (!first) {
      throw new Error('no cases');
    }
    const result: DrillResult = runCase({ ...first, expected: 'patch' });
    expect(result).toMatchObject({ actual: 'major', pass: false, kind: 'trap' });
    expect(formatResult(result)).toMatch(/^FAIL {2}D1 {2}trap {2}".*" -> major \(expected patch; label said none\): /);
  });

  it('treats a breaking change before 1.0.0 as a minor bump', () => {
    const removal = DRILL_CASES.find((drillCase) => drillCase.id === 'D1');
    if (!removal) {
      throw new Error('no D1');
    }
    expect(runCase(removal, '0.4.2').actual).toBe('minor');
  });
});
