import { compareSemver, parseSemver } from '../semver.js';

export interface Tag {
  name: string;
  /** The commit the tag points at (annotated tags are dereferenced). */
  sha: string;
}

export interface MergedPr {
  number: number;
  title: string;
  body: string;
  mergeCommitSha: string;
  baseSha: string;
  /** The PR's head branch, e.g. `release/v1.6.0` for one of the crew's own release PRs. */
  head: string;
  mergedAt: string;
  labels: string[];
  url: string;
}

export interface PullRequest {
  number: number;
  title: string;
  url: string;
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
  head: string;
  headSha: string;
  mergeCommitSha: string | null;
  labels: string[];
}

export interface Branch {
  name: string;
  sha: string;
}

export interface GitHubRelease {
  id: number;
  tagName: string;
  name: string;
  draft: boolean;
  url: string;
}

export interface NewPr {
  head: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

export interface NewRelease {
  tag: string;
  name: string;
  body: string;
  targetSha: string;
}

/** Closed without being merged: a PR someone threw away. */
export function isClosedUnmerged(pull: PullRequest): boolean {
  return pull.state === 'closed' && !pull.merged;
}

/** PRs merged after a tag's commit (`sha`) or after an ISO date. */
export type MergedSince = { sha: string } | { date: string };

/** Everything the crew asks of GitHub, for one target repository. */
export interface GitHubPort {
  /** The highest release (non-prerelease semver) tag, or null when there is none. */
  getLatestTag(): Promise<Tag | null>;
  /** PRs merged into the base branch after `since`, oldest first. */
  listMergedPrsSince(since: MergedSince): Promise<MergedPr[]>;
  getBranch(name: string): Promise<Branch | null>;
  /**
   * The open or merged PR whose head branch is `head`, newest first. A PR closed without merging
   * is ignored: a human threw it away, so it must not stand in for the release PR.
   */
  findPrByHead(head: string): Promise<PullRequest | null>;
  createPr(input: NewPr): Promise<PullRequest>;
  /** Marks a draft PR ready and merges it, only if its head is still `sha`; returns the merge commit sha. */
  markReadyAndMerge(prNumber: number, sha: string): Promise<string>;
  getPr(prNumber: number): Promise<PullRequest>;
  /**
   * Whether commit `sha` is reachable from the base branch (the base branch is at or ahead of it).
   * False when the branch has diverged from it, is behind it, or the commit no longer exists, as
   * after the operator force-reset the base branch to an older tag.
   */
  isOnBaseBranch(sha: string): Promise<boolean>;
  addLabel(prNumber: number, label: string): Promise<void>;
  comment(prNumber: number, body: string): Promise<void>;
  /** Closes the PR without merging it. */
  closePr(prNumber: number): Promise<void>;
  getTag(name: string): Promise<Tag | null>;
  /** Creates the lightweight ref `refs/tags/<name>` at `sha`. */
  createTag(name: string, sha: string): Promise<Tag>;
  /** The release for `tag`, drafts included. */
  findReleaseByTag(tag: string): Promise<GitHubRelease | null>;
  createDraftRelease(input: NewRelease): Promise<GitHubRelease>;
}

export interface RepoRef {
  owner: string;
  repo: string;
}

/** Parses `owner/name`. */
export function parseRepo(slug: string): RepoRef {
  const match = /^([\w.-]+)\/([\w.-]+)$/.exec(slug.trim());
  if (!match?.[1] || !match[2]) {
    throw new Error(`Not an owner/name repository: "${slug}"`);
  }
  return { owner: match[1], repo: match[2] };
}

function isReleaseTag(name: string): boolean {
  try {
    return parseSemver(name).prerelease.length === 0;
  } catch {
    return false;
  }
}

/** The highest release tag among `tags`, ignoring prereleases and names that are not versions. */
export function pickLatestTag(tags: readonly Tag[]): Tag | null {
  return tags
    .filter((tag) => isReleaseTag(tag.name))
    .reduce<Tag | null>((best, tag) => (best === null || compareSemver(tag.name, best.name) > 0 ? tag : best), null);
}
