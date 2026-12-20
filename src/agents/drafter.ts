import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RefusedError } from '../errors.js';
import { EFFECT, ensureScopedEffect } from '../github/context.js';
import type { Git } from '../git/repo.js';
import { isRecord } from '../json.js';
import { afterRemoteCreate, findEffect, replaceEffect } from '../ledger/effects.js';
import type { Ledger } from '../ledger/store.js';
import { writeArtifact, type RunContext } from './artifacts.js';
import { describeOutside, runScoped, type CodeWorker } from './code-worker.js';
import { describeEvidence, type Plan } from './scout.js';

export const CHANGELOG_FILE = 'CHANGELOG.md';
export const PACKAGE_FILE = 'package.json';
export const DRAFTER_ALLOWED_FILES = [CHANGELOG_FILE, PACKAGE_FILE];

export interface DrafterDeps {
  git: Git;
  worker: CodeWorker;
  ledger: Ledger;
  /** `owner/name` of the target. */
  repo: string;
  repoDir: string;
  /** Usually `~/.ship-night/work/<owner>_<name>/worktrees`; each version gets `<dir>/vX.Y.Z`. */
  worktreesDir: string;
  run: RunContext;
  baseBranch?: string;
}

export interface TirionRun {
  sessionId?: string;
  summary: string;
}

export interface Draft {
  version: string;
  branch: string;
  worktree: string;
  commitSha: string;
  /** Null when the bump was already in the worktree and Tirion was skipped. */
  tirion: TirionRun | null;
}

export interface BranchCheckout {
  branch: string;
  worktree: string;
}

export const releaseBranch = (version: string): string => `release/v${version}`;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function readIfExists(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function packageVersion(worktree: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readIfExists(join(worktree, PACKAGE_FILE)));
    return isRecord(parsed) && typeof parsed.version === 'string' ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

/** The SPEC's remote check for the bump: `package.json` has the version and the changelog has its section. */
export function isAlreadyBumped(worktree: string, version: string): boolean {
  const heading = new RegExp(`^##\\s+v?${escapeRegExp(version)}\\b`, 'm');
  return packageVersion(worktree) === version && heading.test(readIfExists(join(worktree, CHANGELOG_FILE)));
}

/** The top of the existing changelog, so Tirion can copy its style. */
export function changelogExcerpt(text: string, maxLines = 60): string {
  return text.split('\n').slice(0, maxLines).join('\n').trim();
}

export interface ChangelogPromptInput {
  repo: string;
  plan: Plan;
  version: string;
  changelog: string;
}

/** The scoped prompt for step 3: one changelog section and one version field, nothing else. */
export function buildChangelogPrompt(input: ChangelogPromptInput): string {
  const { plan, version, repo } = input;
  const from = plan.baseTag ?? 'the first commit';
  const prLines = plan.prs.map(
    (pr) =>
      `- #${pr.number} "${pr.title}" (${pr.url}): ${pr.final}` +
      (pr.disagreement ? ` (label said ${pr.label}; the code ${describeEvidence(pr.apiDiff)})` : ''),
  );
  const style = input.changelog ? changelogExcerpt(input.changelog) : '(CHANGELOG.md does not exist yet: create it with a `# Changelog` title.)';
  return [
    `Prepare release v${version} of ${repo} (previous release: ${from}).`,
    '',
    'You may change exactly these files and no others:',
    ...DRAFTER_ALLOWED_FILES.map((file) => `- ${file}`),
    '',
    'Tasks:',
    `1. In ${CHANGELOG_FILE}, add a new section "## v${version}" above the latest release section, in the same changelogen style as the existing entries:`,
    `   a "[compare changes](https://github.com/${repo}/compare/${plan.baseTag ?? 'main'}...v${version})" line, then groups such as "### ⚠️ Breaking Changes", "### 🚀 Enhancements", "### 🩹 Fixes", "### 🏡 Chore", one bullet per PR with its link.`,
    '   Use the classification below (it comes from the public API diff, not from the PR titles). Do not edit older sections.',
    `2. In ${PACKAGE_FILE}, set "version" to "${version}". Change nothing else in that file.`,
    '',
    'Do not run git commands, install packages, or touch any other file.',
    '',
    `Merged pull requests since ${from}:`,
    ...prLines,
    '',
    `Existing ${CHANGELOG_FILE} (top):`,
    '```markdown',
    style,
    '```',
  ].join('\n');
}

export interface BranchOptions {
  /**
   * Rebuild the branch from main in a fresh worktree, ignoring any local worktree or remote branch
   * left by an earlier (refused) attempt at this version. Used when a release is re-opened.
   */
  rebuild?: boolean;
}

/**
 * Step 2: worktree + branch `release/vX.Y.Z`, from the remote branch if it exists, else from main.
 * With `rebuild`, always from main in a fresh worktree.
 */
export async function prepareBranch(deps: DrafterDeps, version: string, options: BranchOptions = {}): Promise<BranchCheckout> {
  const branch = releaseBranch(version);
  const worktree = join(deps.worktreesDir, `v${version}`);
  const main = `origin/${deps.baseBranch ?? 'main'}`;
  await deps.git.fetch(deps.repoDir);
  if (options.rebuild) {
    await deps.git.addWorktree(deps.repoDir, worktree, branch, main, { fresh: true });
    return { branch, worktree };
  }
  const onRemote = await deps.git.remoteBranchSha(deps.repoDir, branch);
  await deps.git.addWorktree(deps.repoDir, worktree, branch, onRemote ? `origin/${branch}` : main);
  return { branch, worktree };
}

/** Step 3: Tirion writes the changelog section and the bump; Ship Night verifies and commits. */
export async function writeChangelog(
  deps: DrafterDeps,
  plan: Plan,
  version: string,
  worktree: string,
): Promise<{ commitSha: string; tirion: TirionRun | null }> {
  if (isAlreadyBumped(worktree, version)) {
    // A restart after the bump was made: keep it, do not ask Tirion again.
    const commitSha = (await deps.git.commitAll(worktree, commitMessage(version), DRAFTER_ALLOWED_FILES)) ?? (await deps.git.headSha(worktree));
    return { commitSha, tirion: null };
  }
  const changelog = readIfExists(join(worktree, CHANGELOG_FILE));
  const { result, outside } = await runScoped(deps.worker, deps.git, {
    cwd: worktree,
    prompt: buildChangelogPrompt({ repo: deps.repo, plan, version, changelog }),
    allowedFiles: DRAFTER_ALLOWED_FILES,
  });
  if (outside.length > 0) {
    throw new RefusedError(describeOutside(outside));
  }
  if (!result.ok) {
    throw new Error(`Tirion did not finish the changelog: ${result.summary}`);
  }
  if (!isAlreadyBumped(worktree, version)) {
    throw new Error(`After Tirion, ${PACKAGE_FILE} is not at ${version} or ${CHANGELOG_FILE} lacks "## v${version}"`);
  }
  const commitSha = await deps.git.commitAll(worktree, commitMessage(version), DRAFTER_ALLOWED_FILES);
  if (commitSha === null) {
    throw new Error('Tirion reported success but nothing changed');
  }
  return { commitSha, tirion: { sessionId: result.sessionId, summary: result.summary } };
}

const commitMessage = (version: string): string => `chore(release): v${version}`;

/**
 * Step 4: push the branch once; a remote already at our commit counts as pushed. Never forces,
 * except with `rebuild`: then the crew's own branch (left at an older, refused sha) is force-updated
 * to `commitSha` and the ledger's push record is pointed at it.
 */
export async function pushBranch(
  deps: DrafterDeps,
  version: string,
  checkout: BranchCheckout,
  commitSha: string,
  options: BranchOptions = {},
): Promise<void> {
  if (options.rebuild) {
    await forcePushOnce(deps, version, checkout, commitSha);
    return;
  }
  await ensureScopedEffect({ ledger: deps.ledger, repo: deps.repo, version }, EFFECT.branchPush, {
    find: async () => ((await deps.git.remoteBranchSha(checkout.worktree, checkout.branch)) === commitSha ? commitSha : null),
    create: async () => {
      await deps.git.push(checkout.worktree, checkout.branch);
      return commitSha;
    },
  });
}

async function forcePushOnce(deps: DrafterDeps, version: string, checkout: BranchCheckout, commitSha: string): Promise<void> {
  const target = { repo: deps.repo, version, type: EFFECT.branchPush };
  if (findEffect(deps.ledger, target)?.externalId === commitSha) {
    return;
  }
  if ((await deps.git.remoteBranchSha(checkout.worktree, checkout.branch)) !== commitSha) {
    await deps.git.push(checkout.worktree, checkout.branch, { force: true });
    afterRemoteCreate(target, commitSha);
  }
  replaceEffect(deps.ledger, target, commitSha);
}

/** Steps 2-4 in order; writes `draft.json`. */
export async function drafter(deps: DrafterDeps, plan: Plan): Promise<Draft> {
  const version = plan.nextVersion;
  if (version === null) {
    throw new Error('The plan has no next version: nothing to draft');
  }
  const checkout = await prepareBranch(deps, version);
  const { commitSha, tirion } = await writeChangelog(deps, plan, version, checkout.worktree);
  await pushBranch(deps, version, checkout, commitSha);
  const draft: Draft = { version, ...checkout, commitSha, tirion };
  writeArtifact(deps.run, 'draft.json', draft);
  return draft;
}
