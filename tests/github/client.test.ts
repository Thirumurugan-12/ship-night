import { describe, expect, it } from 'vitest';
import { parseRepo, pickLatestTag } from '../../src/github/client.js';
import { isNotFound, resolveGitHubToken, toPullRequest } from '../../src/github/octokit.js';

describe('github client helpers', () => {
  it('parses owner/name', () => {
    expect(parseRepo('Thirumurugan-12/ufo')).toEqual({ owner: 'Thirumurugan-12', repo: 'ufo' });
    expect(() => parseRepo('ufo')).toThrow(/owner\/name/);
  });

  it('picks the highest release tag, ignoring prereleases and non-versions', () => {
    const tags = ['v1.5.4', 'v1.10.0', 'v2.0.0-rc.1', 'nightly', '1.6.0'].map((name) => ({ name, sha: name }));
    expect(pickLatestTag(tags)?.name).toBe('v1.10.0');
    expect(pickLatestTag([])).toBeNull();
  });

  it('prefers GITHUB_TOKEN and falls back to gh auth token', async () => {
    await expect(resolveGitHubToken({ GITHUB_TOKEN: ' env-token ' }, async () => 'gh-token')).resolves.toBe('env-token');
    await expect(resolveGitHubToken({}, async () => 'gh-token\n')).resolves.toBe('gh-token');
    await expect(
      resolveGitHubToken({}, async () => {
        throw new Error('gh missing');
      }),
    ).rejects.toThrow(/No GitHub token/);
  });

  it('recognises 404s and maps pull requests', () => {
    expect(isNotFound({ status: 404 })).toBe(true);
    expect(isNotFound(new Error('boom'))).toBe(false);
    expect(
      toPullRequest({
        number: 5,
        title: 't',
        html_url: 'u',
        state: 'closed',
        merged_at: '2026-12-20T00:00:00Z',
        merge_commit_sha: 'm',
        head: { ref: 'release/v1.0.0', sha: 'h' },
        labels: [{ name: 'ship-night:refused' }, {}],
      }),
    ).toEqual({
      number: 5,
      title: 't',
      url: 'u',
      state: 'closed',
      merged: true,
      draft: false,
      head: 'release/v1.0.0',
      headSha: 'h',
      mergeCommitSha: 'm',
      labels: ['ship-night:refused'],
    });
  });
});
