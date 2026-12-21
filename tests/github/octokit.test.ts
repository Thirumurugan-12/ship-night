import { describe, expect, it } from 'vitest';
import { OctokitGitHub } from '../../src/github/octokit.js';

type Route = (body: unknown) => { status?: number; json: unknown };

/** Answers `METHOD /path` from a table; records every request. Nothing leaves the process. */
function router(routes: Record<string, Route>) {
  const requests: { key: string; body: unknown }[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const key = `${init?.method ?? 'GET'} ${decodeURIComponent(url.pathname)}`;
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ key, body });
    const route = routes[key];
    const answer = route ? route(body) : { status: 404, json: { message: 'Not Found' } };
    return new Response(JSON.stringify(answer.json), {
      status: answer.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetch, requests };
}

const REPO = '/repos/acme/widgets';
const pull = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  title: `PR ${number}`,
  body: null,
  html_url: `https://github.com/acme/widgets/pull/${number}`,
  state: 'open',
  draft: false,
  merged_at: null,
  merge_commit_sha: null,
  updated_at: '2026-12-19T00:00:00Z',
  head: { ref: 'release/v2.0.0', sha: 'head-sha' },
  base: { sha: 'base-sha' },
  labels: [],
  node_id: `PR_${number}`,
  ...extra,
});

function client(routes: Record<string, Route>) {
  const { fetch, requests } = router(routes);
  return { github: new OctokitGitHub({ repo: 'acme/widgets', token: 't', fetch }), requests };
}

describe('OctokitGitHub (offline, through an injected fetch)', () => {
  it('finds the latest release tag', async () => {
    const { github } = client({
      [`GET ${REPO}/tags`]: () => ({ json: [{ name: 'v1.4.0', commit: { sha: 'a' } }, { name: 'v1.10.0', commit: { sha: 'b' } }] }),
    });
    await expect(github.getLatestTag()).resolves.toEqual({ name: 'v1.10.0', sha: 'b' });
  });

  it('lists PRs merged after the tag commit, oldest first', async () => {
    const { github } = client({
      [`GET ${REPO}/commits/tag-sha`]: () => ({ json: { commit: { committer: { date: '2026-12-18T00:00:00Z' } } } }),
      [`GET ${REPO}/pulls`]: () => ({
        json: [
          pull(3, { merged_at: '2026-12-19T03:00:00Z', merge_commit_sha: 'm3', updated_at: '2026-12-19T03:00:00Z' }),
          pull(2, { merged_at: '2026-12-19T02:00:00Z', merge_commit_sha: 'm2', labels: [{ name: 'bug' }] }),
          pull(1, { merged_at: '2026-12-17T00:00:00Z', merge_commit_sha: 'm1' }),
          pull(4, { state: 'closed' }),
        ],
      }),
    });
    const merged = await github.listMergedPrsSince({ sha: 'tag-sha' });
    expect(merged.map((pr) => pr.number)).toEqual([2, 3]);
    expect(merged[0]).toEqual({
      number: 2,
      title: 'PR 2',
      body: '',
      mergeCommitSha: 'm2',
      baseSha: 'base-sha',
      head: 'release/v2.0.0',
      mergedAt: '2026-12-19T02:00:00Z',
      labels: ['bug'],
      url: 'https://github.com/acme/widgets/pull/2',
    });
  });

  it('returns null for a missing branch or tag and dereferences annotated tags', async () => {
    const { github } = client({
      [`GET ${REPO}/branches/main`]: () => ({ json: { name: 'main', commit: { sha: 'main-sha' } } }),
      [`GET ${REPO}/git/ref/tags/v1.0.0`]: () => ({ json: { object: { type: 'tag', sha: 'tag-object' } } }),
      [`GET ${REPO}/git/tags/tag-object`]: () => ({ json: { object: { sha: 'commit-sha' } } }),
      [`GET ${REPO}/git/ref/tags/v1.1.0`]: () => ({ json: { object: { type: 'commit', sha: 'c2' } } }),
    });
    await expect(github.getBranch('main')).resolves.toEqual({ name: 'main', sha: 'main-sha' });
    await expect(github.getBranch('gone')).resolves.toBeNull();
    await expect(github.getTag('v1.0.0')).resolves.toEqual({ name: 'v1.0.0', sha: 'commit-sha' });
    await expect(github.getTag('v1.1.0')).resolves.toEqual({ name: 'v1.1.0', sha: 'c2' });
    await expect(github.getTag('v9.9.9')).resolves.toBeNull();
  });

  it('finds, creates and reads pull requests', async () => {
    const { github, requests } = client({
      [`GET ${REPO}/pulls`]: () => ({ json: [] }),
      [`POST ${REPO}/pulls`]: () => ({ status: 201, json: pull(7, { draft: true }) }),
      [`GET ${REPO}/pulls/7`]: () => ({ json: pull(7, { draft: true }) }),
    });
    await expect(github.findPrByHead('release/v2.0.0')).resolves.toBeNull();
    const created = await github.createPr({ head: 'release/v2.0.0', base: 'main', title: 't', body: 'b', draft: true });
    expect(created).toMatchObject({ number: 7, draft: true, head: 'release/v2.0.0' });
    await expect(github.getPr(7)).resolves.toMatchObject({ number: 7, merged: false });
    expect(requests[1]?.body).toEqual({ head: 'release/v2.0.0', base: 'main', title: 't', body: 'b', draft: true });
  });

  it('finds the open or merged PR for a head and skips ones closed without merging', async () => {
    const listed = (pulls: unknown[]) => client({ [`GET ${REPO}/pulls`]: () => ({ json: pulls }) }).github;
    const closed = pull(7, { state: 'closed' });
    await expect(listed([closed]).findPrByHead('release/v2.0.0')).resolves.toBeNull();
    await expect(listed([pull(9), closed]).findPrByHead('release/v2.0.0')).resolves.toMatchObject({ number: 9, state: 'open' });
    await expect(
      listed([closed, pull(8, { state: 'closed', merged_at: '2026-12-19T00:00:00Z', merge_commit_sha: 'm8' })]).findPrByHead('release/v2.0.0'),
    ).resolves.toMatchObject({ number: 8, merged: true });
  });

  it('treats a commit as on the base branch only when main is at or ahead of it', async () => {
    const compare = (status: number, json: unknown) => {
      const { github, requests } = client({ [`GET ${REPO}/compare/m1...main`]: () => ({ status, json }) });
      return { result: github.isOnBaseBranch('m1'), requests };
    };
    await expect(compare(200, { status: 'ahead' }).result).resolves.toBe(true);
    await expect(compare(200, { status: 'identical' }).result).resolves.toBe(true);
    await expect(compare(200, { status: 'diverged' }).result).resolves.toBe(false);
    await expect(compare(200, { status: 'behind' }).result).resolves.toBe(false);
    await expect(compare(404, { message: 'Not Found' }).result).resolves.toBe(false);
    await expect(compare(422, { message: 'Unprocessable' }).result).rejects.toMatchObject({ status: 422 });
  });

  it('marks a draft ready, then merges at the given sha', async () => {
    const { github, requests } = client({
      [`GET ${REPO}/pulls/7`]: () => ({ json: pull(7, { draft: true }) }),
      ['POST /graphql']: () => ({ json: { data: { markPullRequestReadyForReview: { clientMutationId: null } } } }),
      [`PUT ${REPO}/pulls/7/merge`]: () => ({ json: { sha: 'merge-sha', merged: true } }),
    });
    await expect(github.markReadyAndMerge(7, 'head-sha')).resolves.toBe('merge-sha');
    expect(requests.map((request) => request.key)).toEqual([`GET ${REPO}/pulls/7`, 'POST /graphql', `PUT ${REPO}/pulls/7/merge`]);
    expect(requests[2]?.body).toEqual({ sha: 'head-sha', merge_method: 'merge' });
  });

  it('labels, comments, tags and drafts releases', async () => {
    const release = { id: 1, tag_name: 'v2.0.0', name: null, draft: true, html_url: 'https://github.com/acme/widgets/releases/tag/v2.0.0' };
    const { github, requests } = client({
      [`POST ${REPO}/issues/7/labels`]: () => ({ json: [] }),
      [`POST ${REPO}/issues/7/comments`]: () => ({ status: 201, json: {} }),
      [`POST ${REPO}/git/refs`]: () => ({ status: 201, json: { object: { sha: 'merge-sha' } } }),
      [`GET ${REPO}/releases`]: () => ({ json: [release] }),
      [`POST ${REPO}/releases`]: () => ({ status: 201, json: release }),
    });
    await github.addLabel(7, 'ship-night:refused');
    await github.comment(7, 'why');
    await expect(github.createTag('v2.0.0', 'merge-sha')).resolves.toEqual({ name: 'v2.0.0', sha: 'merge-sha' });
    await expect(github.findReleaseByTag('v2.0.0')).resolves.toMatchObject({ name: 'v2.0.0', draft: true });
    await expect(github.findReleaseByTag('v3.0.0')).resolves.toBeNull();
    await github.createDraftRelease({ tag: 'v2.0.0', name: 'v2.0.0', body: 'notes', targetSha: 'merge-sha' });
    expect(requests.find((request) => request.key === `POST ${REPO}/git/refs`)?.body).toEqual({ ref: 'refs/tags/v2.0.0', sha: 'merge-sha' });
    expect(requests.at(-1)?.body).toEqual({ tag_name: 'v2.0.0', name: 'v2.0.0', body: 'notes', target_commitish: 'merge-sha', draft: true });
  });

  describe('timeouts and retries', () => {
    const noWait = { sleep: async () => undefined };

    it('retries a read after a 502 and a secondary rate limit (403 with retry-after), honouring retry-after', async () => {
      const answers = [
        { status: 502, json: { message: 'Bad Gateway' } },
        { status: 403, json: { message: 'You have exceeded a secondary rate limit' }, headers: { 'retry-after': '1' } },
        { status: 200, json: { name: 'release/v2.0.0', commit: { sha: 'tip' } } },
      ];
      const sleeps: number[] = [];
      let calls = 0;
      const fetch = async (): Promise<Response> => {
        const answer = answers[calls++] ?? { status: 500, json: {} };
        return new Response(JSON.stringify(answer.json), {
          status: answer.status,
          headers: { 'content-type': 'application/json', ...('headers' in answer ? answer.headers : {}) },
        });
      };
      const github = new OctokitGitHub({ repo: 'acme/widgets', token: 't', fetch, retry: { sleep: async (ms) => void sleeps.push(ms) } });
      await expect(github.getBranch('release/v2.0.0')).resolves.toEqual({ name: 'release/v2.0.0', sha: 'tip' });
      expect(calls).toBe(3);
      expect(sleeps).toEqual([2_000, 1_000]);
    });

    it('times out a read that never answers, tries 3 times, then fails the call', async () => {
      let calls = 0;
      const fetch = (): Promise<Response> => {
        calls++;
        return new Promise<Response>(() => undefined);
      };
      const github = new OctokitGitHub({ repo: 'acme/widgets', token: 't', fetch, timeoutMs: 20, retry: noWait });
      await expect(github.getPr(7)).rejects.toThrow(/timed out/);
      expect(calls).toBe(3);
    });

    it('never retries a create: a timed-out POST is sent once and fails', async () => {
      let calls = 0;
      const fetch = (): Promise<Response> => {
        calls++;
        return new Promise<Response>(() => undefined);
      };
      const github = new OctokitGitHub({ repo: 'acme/widgets', token: 't', fetch, timeoutMs: 20, retry: noWait });
      const failure = github.createPr({ head: 'release/v2.0.0', base: 'main', title: 't', body: 'b', draft: true });
      await expect(failure).rejects.toThrow(/timed out/);
      // Octokit reports the failed fetch as status 500, which ensureEffect treats as "may have landed".
      await expect(failure).rejects.toMatchObject({ status: 500 });
      expect(calls).toBe(1);
    });

    it('does not retry a 404 (an expected answer of a remote check)', async () => {
      const { github, requests } = client({});
      await expect(github.getBranch('nope')).resolves.toBeNull();
      expect(requests).toHaveLength(1);
    });
  });
});
