import {
  pickLatestTag,
  type Branch,
  type GitHubPort,
  type GitHubRelease,
  type MergedPr,
  type MergedSince,
  type NewPr,
  type NewRelease,
  type PullRequest,
  type Tag,
} from '../../src/github/client.js';

/** Thrown by a write the test asked to "crash" after it reached the remote. */
export class SimulatedCrash extends Error {
  override readonly name = 'SimulatedCrash';
}

type WriteMethod = 'createPr' | 'markReadyAndMerge' | 'createTag' | 'createDraftRelease' | 'addLabel' | 'comment' | 'closePr';

/**
 * In-memory GitHub. `crashAfterWrite(method)` makes the next call of that write land on the
 * "remote" and then throw, as if the crew were killed before recording it in the ledger.
 */
export class FakeGitHub implements GitHubPort {
  tags: Tag[] = [];
  merged: MergedPr[] = [];
  branches = new Map<string, string>();
  prs: PullRequest[] = [];
  releases: GitHubRelease[] = [];
  comments: { prNumber: number; body: string }[] = [];
  /** Commits no longer reachable from the base branch (diverged, behind or gone); all others are on it. */
  offBase = new Set<string>();
  readonly writes: Record<WriteMethod, number> = {
    createPr: 0,
    markReadyAndMerge: 0,
    createTag: 0,
    createDraftRelease: 0,
    addLabel: 0,
    comment: 0,
    closePr: 0,
  };
  private readonly crashes = new Set<WriteMethod>();
  private nextNumber = 100;

  crashAfterWrite(method: WriteMethod): void {
    this.crashes.add(method);
  }

  /** The remote already has an open draft PR for `head` (as after a crash). */
  seedPr(head: string, headSha = 'head-sha'): PullRequest {
    const pr: PullRequest = {
      number: this.nextNumber++,
      title: `release ${head}`,
      url: `https://github.com/acme/widgets/pull/${this.nextNumber - 1}`,
      state: 'open',
      merged: false,
      draft: true,
      head,
      headSha,
      mergeCommitSha: null,
      labels: [],
    };
    this.prs.push(pr);
    return pr;
  }

  async getLatestTag(): Promise<Tag | null> {
    return pickLatestTag(this.tags);
  }

  async listMergedPrsSince(_since: MergedSince): Promise<MergedPr[]> {
    return [...this.merged];
  }

  async getBranch(name: string): Promise<Branch | null> {
    const sha = this.branches.get(name);
    return sha ? { name, sha } : null;
  }

  async findPrByHead(head: string): Promise<PullRequest | null> {
    return this.prs.findLast((pr) => pr.head === head && !(pr.state === 'closed' && !pr.merged)) ?? null;
  }

  async createPr(input: NewPr): Promise<PullRequest> {
    const pr = { ...this.seedPr(input.head, this.branches.get(input.head) ?? 'head-sha'), title: input.title, draft: input.draft };
    this.prs[this.prs.length - 1] = pr;
    return this.wrote('createPr', pr);
  }

  async markReadyAndMerge(prNumber: number, sha: string): Promise<string> {
    const pr = await this.getPr(prNumber);
    if (pr.headSha !== sha) {
      throw new Error(`Head of #${prNumber} is ${pr.headSha}, not ${sha}`);
    }
    Object.assign(pr, { draft: false, merged: true, state: 'closed', mergeCommitSha: `merge-of-${prNumber}` });
    return this.wrote('markReadyAndMerge', `merge-of-${prNumber}`);
  }

  async getPr(prNumber: number): Promise<PullRequest> {
    const pr = this.prs.find((candidate) => candidate.number === prNumber);
    if (!pr) {
      throw new Error(`No PR #${prNumber}`);
    }
    return pr;
  }

  async isOnBaseBranch(sha: string): Promise<boolean> {
    return !this.offBase.has(sha);
  }

  async addLabel(prNumber: number, label: string): Promise<void> {
    (await this.getPr(prNumber)).labels.push(label);
    this.wrote('addLabel', undefined);
  }

  async comment(prNumber: number, body: string): Promise<void> {
    this.comments.push({ prNumber, body });
    this.wrote('comment', undefined);
  }

  async closePr(prNumber: number): Promise<void> {
    (await this.getPr(prNumber)).state = 'closed';
    this.wrote('closePr', undefined);
  }

  async getTag(name: string): Promise<Tag | null> {
    return this.tags.find((tag) => tag.name === name) ?? null;
  }

  async createTag(name: string, sha: string): Promise<Tag> {
    if (await this.getTag(name)) {
      throw new Error(`Reference refs/tags/${name} already exists`);
    }
    const tag = { name, sha };
    this.tags.push(tag);
    return this.wrote('createTag', tag);
  }

  async findReleaseByTag(tag: string): Promise<GitHubRelease | null> {
    return this.releases.find((release) => release.tagName === tag) ?? null;
  }

  async createDraftRelease(input: NewRelease): Promise<GitHubRelease> {
    const release: GitHubRelease = {
      id: this.releases.length + 1,
      tagName: input.tag,
      name: input.name,
      draft: true,
      url: `https://github.com/acme/widgets/releases/tag/${input.tag}`,
    };
    this.releases.push(release);
    return this.wrote('createDraftRelease', release);
  }

  private wrote<T>(method: WriteMethod, result: T): T {
    this.writes[method]++;
    if (this.crashes.delete(method)) {
      throw new SimulatedCrash(`killed right after ${method}`);
    }
    return result;
  }
}
