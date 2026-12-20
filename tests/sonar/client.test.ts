import { describe, expect, it, vi } from 'vitest';
import { SonarClient, SonarError, trimTrailingSlashes, type FetchLike, type FetchResponse } from '../../src/sonar/client.js';

/** A fetch that answers each URL path with the next queued body, recording the URLs asked for. */
function fakeFetch(...bodies: unknown[]) {
  const urls: URL[] = [];
  const headers: Record<string, string>[] = [];
  const fetch: FetchLike = async (url, init) => {
    urls.push(new URL(url));
    headers.push(init.headers);
    const body = bodies.shift();
    return { ok: body !== undefined, status: body === undefined ? 404 : 200, json: async () => body };
  };
  return { fetch, urls, headers };
}

const KEY = 'acme_widgets';

describe('SonarClient', () => {
  it('reads the quality gate of a pull request, with an optional bearer token', async () => {
    const { fetch, urls, headers } = fakeFetch({
      projectStatus: { status: 'ERROR', conditions: [{ metricKey: 'new_bugs', status: 'ERROR', actualValue: '1', errorThreshold: '0' }] },
    });
    const gate = await new SonarClient({ fetch, token: 's3cret' }).projectStatus(KEY, { pullRequest: 7 });
    expect(gate).toEqual({ status: 'ERROR', conditions: [{ metricKey: 'new_bugs', status: 'ERROR', actualValue: '1', errorThreshold: '0' }] });
    expect(urls[0]?.pathname).toBe('/api/qualitygates/project_status');
    expect(Object.fromEntries(urls[0]?.searchParams ?? [])).toEqual({ projectKey: KEY, pullRequest: '7' });
    expect(headers[0]?.authorization).toBe('Bearer s3cret');
  });

  it('drops trailing slashes from the base URL', async () => {
    const urls: string[] = [];
    const fetch: FetchLike = async (url) => {
      urls.push(url);
      return { ok: true, status: 200, json: async () => ({ projectStatus: { status: 'OK' } }) };
    };
    await new SonarClient({ fetch, baseUrl: 'https://sonar.example.com///' }).projectStatus(KEY);
    expect(urls[0]?.startsWith('https://sonar.example.com/api/qualitygates/project_status')).toBe(true);
  });

  it('trims trailing slashes in linear time, even on long runs of slashes', () => {
    expect(trimTrailingSlashes('https://sonarcloud.io')).toBe('https://sonarcloud.io');
    expect(trimTrailingSlashes('https://sonarcloud.io/')).toBe('https://sonarcloud.io');
    expect(trimTrailingSlashes('https://a/b//')).toBe('https://a/b');
    expect(trimTrailingSlashes('///')).toBe('');
    expect(trimTrailingSlashes('')).toBe('');
    const hostile = `${'/'.repeat(200_000)}x${'/'.repeat(200_000)}`;
    const started = performance.now();
    expect(trimTrailingSlashes(hostile)).toBe(`${'/'.repeat(200_000)}x`);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('maps unknown gate statuses to NONE and sends no token when there is none', async () => {
    const { fetch, urls, headers } = fakeFetch({ projectStatus: { status: 'WEIRD' } });
    await expect(new SonarClient({ fetch }).projectStatus(KEY, { branch: 'main' })).resolves.toEqual({ status: 'NONE', conditions: [] });
    expect(urls[0]?.searchParams.get('branch')).toBe('main');
    expect(headers[0]?.authorization).toBeUndefined();
  });

  it('pages through new issues and strips the project key from file paths', async () => {
    const page = (count: number, offset: number) =>
      Array.from({ length: count }, (_, index) => ({
        key: `I${offset + index}`,
        rule: 'typescript:S1854',
        severity: 'MAJOR',
        type: 'CODE_SMELL',
        component: `${KEY}:src/query.ts`,
        line: index + 1,
        message: 'useless assignment',
      }));
    const { fetch, urls } = fakeFetch({ issues: page(500, 0), paging: { total: 501 } }, { issues: page(1, 500), paging: { total: 501 } });
    const issues = await new SonarClient({ fetch }).searchNewIssues(KEY, { pullRequest: 7 });
    expect(issues).toHaveLength(501);
    expect(issues[0]).toEqual({ key: 'I0', rule: 'typescript:S1854', severity: 'MAJOR', type: 'CODE_SMELL', file: 'src/query.ts', line: 1, message: 'useless assignment' });
    expect(urls.map((url) => url.searchParams.get('p'))).toEqual(['1', '2']);
  });

  it('reads measures, taking new-code values from the period', async () => {
    const { fetch } = fakeFetch({
      component: { measures: [{ metric: 'bugs', value: '0' }, { metric: 'new_coverage', period: { value: '91.2' } }, { metric: 'empty' }] },
    });
    await expect(new SonarClient({ fetch }).measures(KEY, ['bugs', 'new_coverage', 'empty'], { pullRequest: 7 })).resolves.toEqual({
      bugs: '0',
      new_coverage: '91.2',
    });
  });

  it('throws a SonarError on an HTTP error', async () => {
    const { fetch, urls } = fakeFetch();
    await expect(new SonarClient({ fetch }).projectStatus(KEY)).rejects.toBeInstanceOf(SonarError);
    expect(urls).toHaveLength(1); // a 404 is an answer, not a transient failure
  });

  it('retries a GET after a 503, a 429 (honouring retry-after) and a network error', async () => {
    const sleeps: number[] = [];
    const answers: (() => Promise<FetchResponse>)[] = [
      async () => ({ ok: false, status: 503, json: async () => ({}) }),
      async () => ({ ok: false, status: 429, headers: new Headers({ 'retry-after': '3' }), json: async () => ({}) }),
      async () => {
        throw new TypeError('fetch failed');
      },
      async () => ({ ok: true, status: 200, json: async () => ({ projectStatus: { status: 'OK' } }) }),
    ];
    const fetch: FetchLike = () => {
      const next = answers.shift();
      return next ? next() : Promise.reject(new Error('unexpected request'));
    };
    const client = new SonarClient({ fetch, sleep: async (ms) => void sleeps.push(ms), retry: { attempts: 4 } });
    await expect(client.projectStatus(KEY)).resolves.toMatchObject({ status: 'OK' });
    expect(sleeps).toEqual([2_000, 3_000, 8_000]);
  });

  it('times out a request that never answers, 3 attempts in all, with a signal on each', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const fetch: FetchLike = (_url, init) => {
      signals.push(init.signal);
      return new Promise<FetchResponse>(() => undefined);
    };
    const retries: string[] = [];
    const client = new SonarClient({ fetch, timeoutMs: 20, sleep: async () => undefined, onRetry: (message) => retries.push(message) });
    await expect(client.projectStatus(KEY)).rejects.toThrow('SonarQube api/qualitygates/project_status timed out');
    expect(signals).toHaveLength(3);
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
    expect(retries).toHaveLength(2);
  });

  describe('waitForPullRequestAnalysis', () => {
    const list = (...pulls: unknown[]) => ({ pullRequests: pulls });

    it('polls until the PR analysis is of the head commit', async () => {
      const { fetch } = fakeFetch(
        list({ key: '7', analysisDate: '2026-12-20T01:00:00+0000', commit: { sha: 'old' } }),
        list({ key: '7', analysisDate: '2026-12-20T02:00:00+0000', commit: { sha: 'head' } }),
      );
      const sleep = vi.fn(async () => undefined);
      const client = new SonarClient({ fetch, sleep, now: () => 0 });
      await expect(client.waitForPullRequestAnalysis(KEY, 7, 'head', { timeoutMs: 60_000, pollMs: 1000 })).resolves.toEqual({
        analysed: true,
        analysisDate: '2026-12-20T02:00:00+0000',
      });
      expect(sleep).toHaveBeenCalledTimes(1);
    });

    it('accepts an analysis newer than the head commit when SonarQube omits the commit', async () => {
      const { fetch } = fakeFetch(list({ key: '7', analysisDate: '2026-12-20T02:00:00Z' }));
      const client = new SonarClient({ fetch, now: () => 0 });
      const wait = await client.waitForPullRequestAnalysis(KEY, 7, 'head', {
        timeoutMs: 1000,
        pollMs: 100,
        headCommittedAt: new Date('2026-12-20T01:59:00Z'),
      });
      expect(wait.analysed).toBe(true);
    });

    it('times out when the analysis never arrives', async () => {
      let clock = 0;
      const { fetch } = fakeFetch(list(), list({ key: '8', analysisDate: '2026-12-20T02:00:00Z' }), list());
      const client = new SonarClient({ fetch, now: () => clock, sleep: async (ms) => void (clock += ms) });
      await expect(client.waitForPullRequestAnalysis(KEY, 7, 'abcdef123', { timeoutMs: 2500, pollMs: 1000 })).resolves.toEqual({
        analysed: false,
        reason: 'no SonarQube analysis of PR #7 at abcdef1 within 3 s',
      });
    });
  });
});
