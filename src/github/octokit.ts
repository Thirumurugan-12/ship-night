import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Octokit } from '@octokit/rest';
import {
  parseRepo,
  pickLatestTag,
  type Branch,
  type GitHubPort,
  type GitHubRelease,
  type MergedPr,
  type MergedSince,
  type NewPr,
  type NewRelease,
  type PullRequest,
  type RepoRef,
  type Tag,
} from './client.js';
import { DEFAULT_HTTP_TIMEOUT_MS, resilientFetch, retryPolicy, type RetryPolicy } from '../net/retry.js';
import { ghBin } from '../system/executables.js';

const execFileAsync = promisify(execFile);

/** `GITHUB_TOKEN`, or else whatever `gh auth token` prints. */
export async function resolveGitHubToken(
  env: NodeJS.ProcessEnv = process.env,
  readGhToken: () => Promise<string> = async () =>
    (await execFileAsync(ghBin(), ['auth', 'token'], { timeout: 30_000, killSignal: 'SIGKILL' })).stdout,
): Promise<string> {
  const fromEnv = env.GITHUB_TOKEN?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  const fromGh = (await readGhToken().catch(() => '')).trim();
  if (!fromGh) {
    throw new Error('No GitHub token: set GITHUB_TOKEN or log in with `gh auth login`');
  }
  return fromGh;
}

export function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === 404;
}

async function orNull<T>(request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
}

/** The fields of a pull request shared by the list and get endpoints. */
export interface GhPull {
  number: number;
  title: string;
  html_url: string;
  state: string;
  draft?: boolean;
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { ref: string; sha: string };
  labels: { name?: string }[];
}

const labelNames = (labels: readonly { name?: string }[]): string[] =>
  labels.flatMap((label) => (label.name ? [label.name] : []));

export function toPullRequest(pull: GhPull): PullRequest {
  return {
    number: pull.number,
    title: pull.title,
    url: pull.html_url,
    state: pull.state === 'open' ? 'open' : 'closed',
    merged: pull.merged_at !== null,
    draft: pull.draft ?? false,
    head: pull.head.ref,
    headSha: pull.head.sha,
    mergeCommitSha: pull.merge_commit_sha,
    labels: labelNames(pull.labels),
  };
}

export interface OctokitGitHubOptions {
  /** `owner/name` of the target repository. */
  repo: string;
  token: string;
  baseBranch?: string;
  mergeMethod?: 'merge' | 'squash' | 'rebase';
  /** Replaces the HTTP layer (tests); defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Wall-clock limit of one HTTP request; default 60 s. */
  timeoutMs?: number;
  /** Retry policy for idempotent requests (GET); default 3 attempts with backoff. */
  retry?: Partial<RetryPolicy>;
  /** Told about each retry, e.g. to log it. */
  onRetry?: (message: string) => void;
}

const PAGE = { per_page: 100 } as const;

/**
 * Every request has a timeout; reads are retried on transient failures (network errors, 5xx, 429
 * and secondary rate limits, honouring `retry-after`). Writes (create PR, tag, release, merge,
 * label, comment) are never retried here: one that timed out may have landed. Creates go through
 * `ensureEffect`, which re-runs the remote check after a failed create and otherwise lets the step
 * fail, so the next cycle resumes it from the ledger and checks the remote again before writing.
 */
export class OctokitGitHub implements GitHubPort {
  private readonly octokit: Octokit;
  private readonly ref: RepoRef;
  private readonly baseBranch: string;
  private readonly mergeMethod: 'merge' | 'squash' | 'rebase';

  constructor(options: OctokitGitHubOptions) {
    this.octokit = new Octokit({
      auth: options.token,
      userAgent: 'ship-night',
      // Failed requests reject anyway; logging them would print every expected 404 of a remote check.
      log: { debug: () => undefined, info: () => undefined, warn: console.warn, error: () => undefined },
      request: {
        fetch: resilientFetch(options.fetch ?? ((input, init) => fetch(input, init)), {
          timeoutMs: options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
          policy: retryPolicy(options.retry),
          onRetry: options.onRetry,
        }),
      },
    });
    this.ref = parseRepo(options.repo);
    this.baseBranch = options.baseBranch ?? 'main';
    this.mergeMethod = options.mergeMethod ?? 'merge';
  }

  async getLatestTag(): Promise<Tag | null> {
    const tags = await this.octokit.paginate(this.octokit.rest.repos.listTags, { ...this.ref, ...PAGE });
    return pickLatestTag(tags.map((tag) => ({ name: tag.name, sha: tag.commit.sha })));
  }

  async listMergedPrsSince(since: MergedSince): Promise<MergedPr[]> {
    const after = Date.parse('date' in since ? since.date : await this.commitDate(since.sha));
    const isAfter = (date: string): boolean => Date.parse(date) > after;
    const merged: MergedPr[] = [];
    const pages = this.octokit.paginate.iterator(this.octokit.rest.pulls.list, {
      ...this.ref,
      ...PAGE,
      state: 'closed',
      base: this.baseBranch,
      sort: 'updated',
      direction: 'desc',
    });
    for await (const page of pages) {
      for (const pull of page.data) {
        if (pull.merged_at && pull.merge_commit_sha && isAfter(pull.merged_at)) {
          merged.push({
            number: pull.number,
            title: pull.title,
            body: pull.body ?? '',
            mergeCommitSha: pull.merge_commit_sha,
            baseSha: pull.base.sha,
            head: pull.head.ref,
            mergedAt: pull.merged_at,
            labels: labelNames(pull.labels),
            url: pull.html_url,
          });
        }
      }
      // Sorted by last update: once a whole page predates the tag, nothing older can be newer.
      if (page.data.every((pull) => !isAfter(pull.updated_at))) {
        break;
      }
    }
    return merged.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
  }

  async getBranch(name: string): Promise<Branch | null> {
    const response = await orNull(this.octokit.rest.repos.getBranch({ ...this.ref, branch: name }));
    return response ? { name: response.data.name, sha: response.data.commit.sha } : null;
  }

  async findPrByHead(head: string): Promise<PullRequest | null> {
    const { data } = await this.octokit.rest.pulls.list({
      ...this.ref,
      state: 'all',
      head: `${this.ref.owner}:${head}`,
      per_page: 100,
    });
    // Newest first; a PR closed without merging does not count (see GitHubPort.findPrByHead).
    const usable = data.find((pull) => pull.state === 'open' || pull.merged_at !== null);
    return usable ? toPullRequest(usable) : null;
  }

  async createPr(input: NewPr): Promise<PullRequest> {
    const { data } = await this.octokit.rest.pulls.create({ ...this.ref, ...input });
    return toPullRequest(data);
  }

  async markReadyAndMerge(prNumber: number, sha: string): Promise<string> {
    const { data: pull } = await this.octokit.rest.pulls.get({ ...this.ref, pull_number: prNumber });
    if (pull.draft) {
      await this.octokit.graphql(
        'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }',
        { id: pull.node_id },
      );
    }
    const { data } = await this.octokit.rest.pulls.merge({
      ...this.ref,
      pull_number: prNumber,
      sha,
      merge_method: this.mergeMethod,
    });
    return data.sha;
  }

  async getPr(prNumber: number): Promise<PullRequest> {
    const { data } = await this.octokit.rest.pulls.get({ ...this.ref, pull_number: prNumber });
    return toPullRequest(data);
  }

  async isOnBaseBranch(sha: string): Promise<boolean> {
    // One commit per page: only the status matters, not the commit list.
    const response = await orNull(
      this.octokit.rest.repos.compareCommitsWithBasehead({ ...this.ref, basehead: `${sha}...${this.baseBranch}`, per_page: 1 }),
    );
    const status = response?.data.status;
    return status === 'ahead' || status === 'identical';
  }

  async addLabel(prNumber: number, label: string): Promise<void> {
    await this.octokit.rest.issues.addLabels({ ...this.ref, issue_number: prNumber, labels: [label] });
  }

  async comment(prNumber: number, body: string): Promise<void> {
    await this.octokit.rest.issues.createComment({ ...this.ref, issue_number: prNumber, body });
  }

  async closePr(prNumber: number): Promise<void> {
    await this.octokit.rest.pulls.update({ ...this.ref, pull_number: prNumber, state: 'closed' });
  }

  async getTag(name: string): Promise<Tag | null> {
    const response = await orNull(this.octokit.rest.git.getRef({ ...this.ref, ref: `tags/${name}` }));
    if (!response) {
      return null;
    }
    const { object } = response.data;
    if (object.type !== 'tag') {
      return { name, sha: object.sha };
    }
    const { data: annotated } = await this.octokit.rest.git.getTag({ ...this.ref, tag_sha: object.sha });
    return { name, sha: annotated.object.sha };
  }

  async createTag(name: string, sha: string): Promise<Tag> {
    const { data } = await this.octokit.rest.git.createRef({ ...this.ref, ref: `refs/tags/${name}`, sha });
    return { name, sha: data.object.sha };
  }

  async findReleaseByTag(tag: string): Promise<GitHubRelease | null> {
    const releases = await this.octokit.paginate(this.octokit.rest.repos.listReleases, { ...this.ref, ...PAGE });
    const found = releases.find((release) => release.tag_name === tag);
    return found ? toRelease(found) : null;
  }

  async createDraftRelease(input: NewRelease): Promise<GitHubRelease> {
    const { data } = await this.octokit.rest.repos.createRelease({
      ...this.ref,
      tag_name: input.tag,
      name: input.name,
      body: input.body,
      target_commitish: input.targetSha,
      draft: true,
    });
    return toRelease(data);
  }

  private async commitDate(sha: string): Promise<string> {
    const { data } = await this.octokit.rest.repos.getCommit({ ...this.ref, ref: sha });
    const date = data.commit.committer?.date ?? data.commit.author?.date;
    if (!date) {
      throw new Error(`Commit ${sha} has no date`);
    }
    return date;
  }
}

function toRelease(release: { id: number; tag_name: string; name: string | null; draft: boolean; html_url: string }): GitHubRelease {
  return {
    id: release.id,
    tagName: release.tag_name,
    name: release.name ?? release.tag_name,
    draft: release.draft,
    url: release.html_url,
  };
}

/** The real port for `repo`, authenticated from the environment or the gh CLI. */
export async function createOctokitGitHub(
  repo: string,
  baseBranch?: string,
  options: Pick<OctokitGitHubOptions, 'timeoutMs' | 'retry' | 'onRetry'> = {},
): Promise<GitHubPort> {
  return new OctokitGitHub({ repo, token: await resolveGitHubToken(), baseBranch, ...options });
}
