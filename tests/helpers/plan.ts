import type { Plan, PlanPr } from '../../src/agents/scout.js';

const noDiff: PlanPr['apiDiff'] = { classification: 'none', removed: [], added: [], changed: [] };

export function planPr(overrides: Partial<PlanPr> & Pick<PlanPr, 'number' | 'title'>): PlanPr {
  return {
    url: `https://github.com/acme/widgets/pull/${overrides.number}`,
    label: 'fix',
    evidence: 'chore',
    final: 'fix',
    disagreement: false,
    beforeSha: `before-${overrides.number}`,
    afterSha: `after-${overrides.number}`,
    apiDiff: noDiff,
    ...overrides,
  };
}

/** A typical night: a `fix:` that removed an export, a feature, and a fix the API cannot see. */
export function samplePlan(): Plan {
  const prs = [
    planPr({
      number: 12,
      title: 'fix: tidy query helpers',
      label: 'fix',
      evidence: 'breaking',
      final: 'breaking',
      disagreement: true,
      apiDiff: { classification: 'breaking', removed: ['tidyQuery'], added: [], changed: [] },
    }),
    planPr({
      number: 13,
      title: 'feat: add withTrailingSlash',
      label: 'feature',
      evidence: 'feature',
      final: 'feature',
      apiDiff: { classification: 'feature', removed: [], added: ['withTrailingSlash'], changed: [] },
    }),
    planPr({ number: 14, title: 'fix: handle empty base' }),
  ];
  return {
    baseTag: 'v1.4.0',
    currentVersion: '1.4.0',
    nextVersion: '2.0.0',
    prs,
    disagreements: [
      {
        number: 12,
        title: 'fix: tidy query helpers',
        label: 'fix',
        evidence: 'breaking',
        explanation: 'labelled fix, but the code removes `tidyQuery`: breaking',
      },
    ],
    reason: '1.4.0 -> 2.0.0: breaking from #12; 1 label(s) overruled by API evidence',
  };
}
