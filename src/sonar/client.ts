import { isRecord, numberField, recordField, recordsField, stringField, type JsonRecord } from '../json.js';
import {
  callWithTimeout,
  DEFAULT_HTTP_TIMEOUT_MS,
  describeRetry,
  isNetworkError,
  responseVerdict,
  retrying,
  retryPolicy,
  type RetryPolicy,
} from '../net/retry.js';

export interface FetchResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type FetchLike = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<FetchResponse>;

/** Which analysis to read: a pull request, a branch, or (neither) the main branch. */
export interface SonarScope {
  pullRequest?: number | string;
  branch?: string;
}

export type GateStatus = 'OK' | 'WARN' | 'ERROR' | 'NONE';

export interface GateCondition {
  metricKey: string;
  status: string;
  actualValue?: string;
  errorThreshold?: string;
}

export interface QualityGate {
  status: GateStatus;
  conditions: GateCondition[];
}

export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  type: string;
  /** Path relative to the project root, e.g. `src/query.ts`. */
  file: string;
  line: number | null;
  message: string;
}

export type AnalysisWait = { analysed: true; analysisDate: string } | { analysed: false; reason: string };

export interface WaitOptions {
  timeoutMs: number;
  pollMs: number;
  /** When SonarQube does not report the analysed commit, an analysis newer than this counts. */
  headCommittedAt?: Date;
}

/** What the crew reads from SonarQube. */
export interface SonarPort {
  projectStatus(projectKey: string, scope?: SonarScope): Promise<QualityGate>;
  searchNewIssues(projectKey: string, scope: { pullRequest: number | string }): Promise<SonarIssue[]>;
  measures(projectKey: string, metrics: readonly string[], scope?: SonarScope): Promise<Record<string, string>>;
  waitForPullRequestAnalysis(projectKey: string, prNumber: number, headSha: string, options: WaitOptions): Promise<AnalysisWait>;
}

export interface SonarClientOptions {
  baseUrl?: string;
  token?: string;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Wall-clock limit of one request; default 60 s. */
  timeoutMs?: number;
  /** Retries of a GET on network errors, timeouts, 429 and 5xx; default 3 attempts with backoff. */
  retry?: Partial<RetryPolicy>;
  /** Told about each retry, e.g. to log it. */
  onRetry?: (message: string) => void;
}

export class SonarError extends Error {
  override readonly name = 'SonarError';
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const GATE_STATUSES: readonly GateStatus[] = ['OK', 'WARN', 'ERROR', 'NONE'];
const PAGE_SIZE = 500;

function scopeParams(scope: SonarScope = {}): Record<string, string> {
  if (scope.pullRequest !== undefined) {
    return { pullRequest: String(scope.pullRequest) };
  }
  return scope.branch ? { branch: scope.branch } : {};
}

function toGate(body: JsonRecord): QualityGate {
  const status = recordField(body, 'projectStatus') ?? {};
  const raw = stringField(status, 'status') ?? 'NONE';
  return {
    status: GATE_STATUSES.find((known) => known === raw) ?? 'NONE',
    conditions: recordsField(status, 'conditions').map((condition) => ({
      metricKey: stringField(condition, 'metricKey') ?? '',
      status: stringField(condition, 'status') ?? '',
      actualValue: stringField(condition, 'actualValue'),
      errorThreshold: stringField(condition, 'errorThreshold'),
    })),
  };
}

function toIssue(projectKey: string, issue: JsonRecord): SonarIssue {
  const component = stringField(issue, 'component') ?? '';
  return {
    key: stringField(issue, 'key') ?? '',
    rule: stringField(issue, 'rule') ?? '',
    severity: stringField(issue, 'severity') ?? '',
    type: stringField(issue, 'type') ?? '',
    file: component.startsWith(`${projectKey}:`) ? component.slice(projectKey.length + 1) : component,
    line: numberField(issue, 'line') ?? null,
    message: stringField(issue, 'message') ?? '',
  };
}

function toMeasures(body: JsonRecord): Record<string, string> {
  const component = recordField(body, 'component') ?? {};
  const entries = recordsField(component, 'measures').flatMap((measure): [string, string][] => {
    const metric = stringField(measure, 'metric');
    // New-code metrics on a pull request carry their value in `period`.
    const value = stringField(measure, 'value') ?? stringField(recordField(measure, 'period') ?? {}, 'value');
    return metric && value !== undefined ? [[metric, value]] : [];
  });
  return Object.fromEntries(entries);
}

/** The analysis is of `headSha`, or (when SonarQube omits the commit) newer than the head commit. */
export function analysisCovers(pull: JsonRecord, headSha: string, headCommittedAt?: Date): string | null {
  const analysisDate = stringField(pull, 'analysisDate');
  if (!analysisDate) {
    return null;
  }
  const commitSha = stringField(recordField(pull, 'commit') ?? {}, 'sha');
  if (commitSha !== undefined) {
    return commitSha === headSha ? analysisDate : null;
  }
  return headCommittedAt && Date.parse(analysisDate) >= headCommittedAt.getTime() ? analysisDate : null;
}

/** `url` without its trailing slashes; a plain scan, so it stays linear on any input. */
export function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47 /* '/' */) {
    end--;
  }
  return url.slice(0, end);
}

/** SonarQube Cloud's public Web API (`https://sonarcloud.io/api/...`). */
export class SonarClient implements SonarPort {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly fetch: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly retry: RetryPolicy;
  private readonly onRetry: ((message: string) => void) | undefined;

  constructor(options: SonarClientOptions = {}) {
    this.baseUrl = trimTrailingSlashes(options.baseUrl ?? 'https://sonarcloud.io');
    this.token = options.token;
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.retry = retryPolicy({ sleep: this.sleep, ...options.retry });
    this.onRetry = options.onRetry;
  }

  async projectStatus(projectKey: string, scope?: SonarScope): Promise<QualityGate> {
    return toGate(await this.get('api/qualitygates/project_status', { projectKey, ...scopeParams(scope) }));
  }

  async searchNewIssues(projectKey: string, scope: { pullRequest: number | string }): Promise<SonarIssue[]> {
    const issues: SonarIssue[] = [];
    for (let page = 1; ; page++) {
      const body = await this.get('api/issues/search', {
        componentKeys: projectKey,
        pullRequest: String(scope.pullRequest),
        resolved: 'false',
        ps: String(PAGE_SIZE),
        p: String(page),
      });
      const batch = recordsField(body, 'issues');
      issues.push(...batch.map((issue) => toIssue(projectKey, issue)));
      const total = numberField(recordField(body, 'paging') ?? {}, 'total') ?? numberField(body, 'total') ?? 0;
      if (batch.length < PAGE_SIZE || issues.length >= total) {
        return issues;
      }
    }
  }

  async measures(projectKey: string, metrics: readonly string[], scope?: SonarScope): Promise<Record<string, string>> {
    const body = await this.get('api/measures/component', {
      component: projectKey,
      metricKeys: metrics.join(','),
      ...scopeParams(scope),
    });
    return toMeasures(body);
  }

  async waitForPullRequestAnalysis(
    projectKey: string,
    prNumber: number,
    headSha: string,
    options: WaitOptions,
  ): Promise<AnalysisWait> {
    const deadline = this.now() + options.timeoutMs;
    for (;;) {
      const body = await this.get('api/project_pull_requests/list', { project: projectKey });
      const pull = recordsField(body, 'pullRequests').find((candidate) => stringField(candidate, 'key') === String(prNumber));
      const analysisDate = pull ? analysisCovers(pull, headSha, options.headCommittedAt) : null;
      if (analysisDate) {
        return { analysed: true, analysisDate };
      }
      if (this.now() + options.pollMs > deadline) {
        return { analysed: false, reason: `no SonarQube analysis of PR #${prNumber} at ${headSha.slice(0, 7)} within ${Math.round(options.timeoutMs / 1000)} s` };
      }
      await this.sleep(options.pollMs);
    }
  }

  private async get(path: string, params: Record<string, string>): Promise<JsonRecord> {
    const url = `${this.baseUrl}/${path}?${new URLSearchParams(params).toString()}`;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.token) {
      headers.authorization = `Bearer ${this.token}`;
    }
    const send = (): Promise<FetchResponse> => callWithTimeout((signal) => this.fetch(url, { headers, signal }), this.timeoutMs, `SonarQube ${path}`);
    const response = await retrying(send, this.retry, {
      error: isNetworkError,
      result: (answer) => (answer.ok ? false : responseVerdict(answer.status, answer.headers?.get('retry-after'))),
      onRetry: (attempt, delayMs, reason) => this.onRetry?.(describeRetry(`SonarQube ${path}`, attempt, this.retry.attempts, delayMs, reason)),
    });
    if (!response.ok) {
      throw new SonarError(`SonarQube ${path} answered ${response.status}`, response.status);
    }
    const body = await response.json();
    if (!isRecord(body)) {
      throw new SonarError(`SonarQube ${path} returned something that is not an object`, response.status);
    }
    return body;
  }
}
