import type { AnalysisWait, GateStatus, QualityGate, SonarIssue, SonarPort } from '../../src/sonar/client.js';

export interface FakeAnalysis {
  gate: GateStatus;
  issues: SonarIssue[];
  conditions?: QualityGate['conditions'];
}

/**
 * SonarQube that answers with the n-th analysis after the n-th wait (the last one repeats).
 * `timeOutOnWait` makes that wait (1-based) report no analysis; so does any wait for a sha in
 * `unanalysed` (SonarQube missed that push).
 */
export class FakeSonar implements SonarPort {
  readonly waitedFor: string[] = [];
  readonly unanalysed = new Set<string>();

  constructor(
    private readonly analyses: FakeAnalysis[],
    private readonly timeOutOnWait?: number,
  ) {}

  private current(): FakeAnalysis {
    const analysis = this.analyses[Math.min(this.waitedFor.length, this.analyses.length) - 1];
    if (!analysis) {
      throw new Error('Read SonarQube before any analysis');
    }
    return analysis;
  }

  async projectStatus(): Promise<QualityGate> {
    const { gate, conditions = [] } = this.current();
    return { status: gate, conditions };
  }

  async searchNewIssues(): Promise<SonarIssue[]> {
    return this.current().issues;
  }

  async measures(): Promise<Record<string, string>> {
    return {};
  }

  async waitForPullRequestAnalysis(_projectKey: string, _pr: number, headSha: string): Promise<AnalysisWait> {
    this.waitedFor.push(headSha);
    return this.waitedFor.length === this.timeOutOnWait || this.unanalysed.has(headSha)
      ? { analysed: false, reason: 'no SonarQube analysis within 600 s' }
      : { analysed: true, analysisDate: '2026-12-20T02:00:00Z' };
  }
}

export function issue(overrides: Partial<SonarIssue> = {}): SonarIssue {
  return {
    key: 'AX1',
    rule: 'typescript:S1854',
    severity: 'MAJOR',
    type: 'CODE_SMELL',
    file: 'src/query.ts',
    line: 12,
    message: 'Remove this useless assignment to variable "x".',
    ...overrides,
  };
}
