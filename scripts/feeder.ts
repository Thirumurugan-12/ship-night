/**
 * The feeder: simulates a team merging work overnight on the fork by replaying real upstream
 * history, one PR per upstream commit. It is not part of the crew and never runs from `npm start`.
 *
 *   npm run feeder -- --reset v1.5.4   one-time: force the FORK's main back to an upstream tag
 *   npm run feeder                     replay the next 6 upstream commits as merged PRs
 *   npm run feeder -- --count 3        ... or the next 3
 *   npm run feeder -- --releasable 2   replay until 2 releasable commits (feat, fix, perf, refactor
 *                                      or `!`) are in, with the chores before them (capped by --count)
 *   npm run feeder -- --releasable 1 --every 30
 *                                      overnight: repeat that every 30 minutes until upstream is
 *                                      exhausted; a failed batch is logged and retried next time;
 *                                      SIGINT/SIGTERM stop between batches
 *   npm run feeder -- --plant          open and merge "fix: tidy query helpers" (renames an export)
 *
 * Upstream release commits (`chore(release)...`) are never replayed (the crew cuts its own
 * releases): they are recorded as skipped and do not count. Every line is printed and appended,
 * with an ISO timestamp, to runs/feeder.log.
 *
 * Runs with Node's type stripping, so it imports only packages, the dependency-free
 * ../src/system/executables.ts and ../src/system/work-dir.ts, and ./feeder-rules.ts (by their .ts
 * names), nothing else from ../src.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Octokit } from '@octokit/rest';
import { ghBin, gitBin } from '../src/system/executables.ts';
import { resolveWorkDir } from '../src/system/work-dir.ts';
import {
  feederBranch,
  newResetId,
  parseFeederArgs,
  runBatch,
  usablePr,
  type BatchLimits,
  type BatchResult,
  type UpstreamCommit,
} from './feeder-rules.ts';

const STATE_PATH = resolve('state/feeder.json');
let cloneDirPath: string | undefined;

/**
 * The feeder's clone, `<WORK_DIR>/feeder` (by default `~/.ship-night/work/<owner>_<name>/feeder`):
 * outside this repository, like the crew's clone and worktrees.
 */
function cloneDir(): string {
  cloneDirPath ??= join(
    resolveWorkDir({
      repo: process.env.TARGET_REPO?.trim() ?? '',
      env: process.env,
      cwd: process.cwd(),
      home: resolve(process.env.SHIP_NIGHT_HOME?.trim() || '.'),
    }),
    'feeder',
  );
  return cloneDirPath;
}
const LOG_PATH = resolve('runs/feeder.log');
const GIT_TIMEOUT_MS = (Number(process.env.GIT_NETWORK_TIMEOUT_SECONDS) || 120) * 1000;
const PLANT_TITLE = 'fix: tidy query helpers';
const PLANT_LEAF = 'plant-tidy-query';
const IDENTITY = ['-c', 'user.name=Ship Night feeder', '-c', 'user.email=ship-night-feeder@users.noreply.github.com'];

/** Exported functions the plant may rename, most fitting first. */
const PLANT_CANDIDATES: readonly [string, string][] = [
  ['encodeQueryItem', 'encodeQueryEntry'],
  ['encodeQueryKey', 'encodeQueryName'],
  ['parseQuery', 'parseQueryString'],
  ['stringifyQuery', 'serializeQuery'],
];

interface Replayed {
  sha: string;
  title: string;
  pr: number | null;
  note?: string;
}

interface FeederState {
  fork: string;
  upstream: string;
  upstreamBranch: string;
  resetTag: string;
  /** Made at `--reset` and part of every branch name; absent in state written before reset ids. */
  resetId?: string;
  /** The last upstream commit replayed (or the reset tag's commit). */
  cursor: string;
  replayed: Replayed[];
  planted?: { pr: number; from: string; to: string };
}

interface Target {
  owner: string;
  name: string;
  defaultBranch: string;
  upstream: string;
  upstreamBranch: string;
}

/** Prints `message` and appends it, with an ISO timestamp, to runs/feeder.log. */
function log(message: string, stream: 'out' | 'err' = 'out'): void {
  const line = `${new Date().toISOString()} ${message}`;
  if (stream === 'err') {
    console.error(line);
  } else {
    console.log(line);
  }
  mkdirSync(dirname(LOG_PATH), { recursive: true });
  appendFileSync(LOG_PATH, `${line}\n`);
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function git(args: readonly string[], cwd = cloneDir()): string {
  try {
    // Never hang on a dead connection: a wall-clock limit, no credential prompt, and curl aborts a stalled transfer.
    return execFileSync(gitBin(), ['-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=30', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: GIT_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new Error(`git ${args.join(' ')} failed${stderr ? `: ${stderr}` : ''}`, { cause: error });
  }
}

function token(): string {
  const fromEnv = process.env.GITHUB_TOKEN?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  try {
    return execFileSync(ghBin(), ['auth', 'token'], { encoding: 'utf8' }).trim();
  } catch {
    throw new Error('No GitHub token: set GITHUB_TOKEN or log in with `gh auth login`');
  }
}

function readState(): FeederState | null {
  return existsSync(STATE_PATH) ? (JSON.parse(readFileSync(STATE_PATH, 'utf8')) as FeederState) : null;
}

function saveState(state: FeederState): void {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  const temporary = `${STATE_PATH}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temporary, STATE_PATH);
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** The fork and its parent; refuses anything that is not a fork owned by the authenticated user. */
async function resolveTarget(octokit: Octokit): Promise<Target> {
  const slug = process.env.TARGET_REPO?.trim();
  const match = slug ? /^([\w.-]+)\/([\w.-]+)$/.exec(slug) : null;
  if (!match?.[1] || !match[2]) {
    throw new Error('TARGET_REPO must be owner/name of your fork (see .env.example)');
  }
  const [owner, name] = [match[1], match[2]];
  const { data: repo } = await octokit.rest.repos.get({ owner, repo: name });
  const { data: me } = await octokit.rest.users.getAuthenticated();
  if (!repo.fork || !repo.parent) {
    throw new Error(`Refusing: ${owner}/${name} is not a fork. The feeder only ever rewrites a fork.`);
  }
  if (repo.owner.login.toLowerCase() !== me.login.toLowerCase()) {
    throw new Error(`Refusing: ${owner}/${name} belongs to ${repo.owner.login}, not to you (${me.login}).`);
  }
  return { owner, name, defaultBranch: repo.default_branch, upstream: repo.parent.full_name, upstreamBranch: repo.parent.default_branch };
}

function prepareClone(target: Target): void {
  if (!existsSync(join(cloneDir(), '.git'))) {
    mkdirSync(dirname(cloneDir()), { recursive: true });
    git(['clone', '--quiet', `https://github.com/${target.owner}/${target.name}.git`, cloneDir()], dirname(cloneDir()));
  }
  const remotes = git(['remote']).split('\n');
  if (!remotes.includes('upstream')) {
    git(['remote', 'add', 'upstream', `https://github.com/${target.upstream}.git`]);
  }
  git(['fetch', '--quiet', '--prune', 'origin']);
  git(['fetch', '--quiet', '--tags', 'upstream']);
}

const versionParts = (tag: string): number[] | null => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
};

function isNewer(tag: string, than: string): boolean {
  const a = versionParts(tag);
  const b = versionParts(than);
  if (!a || !b) {
    return false;
  }
  for (let index = 0; index < 3; index++) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) {
      return (a[index] ?? 0) > (b[index] ?? 0);
    }
  }
  return false;
}

/** One-time: the fork's main goes back to `tag`, and the fork's newer version tags go away. */
async function reset(octokit: Octokit, target: Target, tag: string): Promise<void> {
  const sha = git(['rev-parse', '--verify', `refs/tags/${tag}^{commit}`]).trim();
  const repo = { owner: target.owner, repo: target.name };
  await octokit.rest.git.updateRef({ ...repo, ref: `heads/${target.defaultBranch}`, sha, force: true });
  const resetId = newResetId();
  log(`fork ${target.owner}/${target.name} ${target.defaultBranch} reset to ${target.upstream}@${tag} (${sha.slice(0, 12)}), reset id ${resetId}`);
  const tags = await octokit.paginate(octokit.rest.repos.listTags, { ...repo, per_page: 100 });
  for (const newer of tags.filter((candidate) => isNewer(candidate.name, tag))) {
    await octokit.rest.git.deleteRef({ ...repo, ref: `tags/${newer.name}` });
    log(`deleted fork tag ${newer.name} (newer than ${tag}; the crew will make its own)`);
  }
  saveState({
    fork: `${target.owner}/${target.name}`,
    upstream: target.upstream,
    upstreamBranch: target.upstreamBranch,
    resetTag: tag,
    resetId,
    cursor: sha,
    replayed: [],
  });
}

interface PrRef {
  number: number;
  title: string;
  merged_at: string | null;
}

/** Whether `sha` is on the fork's main in the feeder clone (`origin` fetched first). */
function isOnForkMain(sha: string, defaultBranch: string): boolean {
  try {
    git(['cat-file', '-e', `${sha}^{commit}`]);
  } catch {
    return false; // Not even in the clone: a commit of a history since rewound.
  }
  try {
    git(['merge-base', '--is-ancestor', sha, `origin/${defaultBranch}`]);
    return true;
  } catch (error) {
    // Exit 1 is git's "no"; anything else is a real failure.
    if ((error as { cause?: { status?: number } }).cause?.status === 1) {
      return false;
    }
    throw error;
  }
}

/**
 * The PR to reuse for `branch`: an open one, or a merged one whose merge commit is on the fork's
 * main. A PR merged into a history `--reset` threw away does not count (see `usablePr`).
 */
async function findPr(octokit: Octokit, target: Target, branch: string): Promise<PrRef | null> {
  const { data } = await octokit.rest.pulls.list({ owner: target.owner, repo: target.name, head: `${target.owner}:${branch}`, state: 'all' });
  if (data.some((pr) => pr.merged_at !== null)) {
    git(['fetch', '--quiet', '--prune', 'origin']);
  }
  const found = usablePr(data, (sha) => isOnForkMain(sha, target.defaultBranch));
  const stale = data.filter((pr) => pr.merged_at !== null && pr !== found).map((pr) => `#${pr.number}`);
  if (found === null && stale.length > 0) {
    log(`${branch}: merged ${stale.join(', ')} not on ${target.defaultBranch} (rewound history); opening a new PR`);
  }
  return found;
}

/** Merges with a squash, waiting a little while GitHub works out mergeability. */
async function merge(octokit: Octokit, target: Target, number: number, title: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await octokit.rest.pulls.merge({ owner: target.owner, repo: target.name, pull_number: number, merge_method: 'squash', commit_title: `${title} (#${number})` });
      return;
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (attempt >= 5 || (status !== 405 && status !== 409)) {
        throw error;
      }
      await sleep(3_000 * attempt);
    }
  }
}

/** Opens a PR for `branch` unless `existing` is reused, merges it if needed, deletes the branch; returns its number. */
async function openAndMerge(
  octokit: Octokit,
  target: Target,
  branch: string,
  pull: { title: string; body: string; existing: PrRef | null },
): Promise<number> {
  const { title, body } = pull;
  let pr = pull.existing;
  if (!pr) {
    git(['push', '--quiet', '--force', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);
    const { data: created } = await octokit.rest.pulls.create({ owner: target.owner, repo: target.name, head: branch, base: target.defaultBranch, title, body });
    pr = { number: created.number, title: created.title, merged_at: created.merged_at };
    log(`opened #${pr.number} ${title}`);
  }
  if (!pr.merged_at) {
    await merge(octokit, target, pr.number, title);
    log(`merged #${pr.number}`);
  }
  await octokit.rest.git.deleteRef({ owner: target.owner, repo: target.name, ref: `heads/${branch}` }).catch(() => undefined);
  git(['fetch', '--quiet', '--prune', 'origin']);
  return pr.number;
}

function cherryPick(sha: string, branch: string, defaultBranch: string): boolean {
  git(['checkout', '--quiet', '-B', branch, `origin/${defaultBranch}`]);
  const parents = git(['rev-list', '--parents', '-n', '1', sha]).trim().split(' ').length - 1;
  try {
    git([...IDENTITY, 'cherry-pick', ...(parents > 1 ? ['-m', '1'] : []), '--allow-empty', '--keep-redundant-commits', sha]);
    return true;
  } catch {
    git(['cherry-pick', '--abort']);
    return false;
  }
}

/** Replays one upstream commit as a merged PR; false when it does not apply cleanly. */
async function replayCommit(octokit: Octokit, target: Target, state: FeederState, commit: UpstreamCommit): Promise<Replayed> {
  const { sha, subject: title } = commit;
  const body = git(['log', '-1', '--format=%b', sha]).trim();
  const branch = feederBranch(state.resetId, sha.slice(0, 10));
  const footer = `_Replayed from ${state.upstream}@${sha.slice(0, 12)} by the Ship Night feeder._`;
  const existing = await findPr(octokit, target, branch);
  if (existing !== null || cherryPick(sha, branch, target.defaultBranch)) {
    const pr = await openAndMerge(octokit, target, branch, { title, body: body ? `${body}\n\n${footer}` : footer, existing });
    return { sha, title, pr };
  }
  log(`skipped ${sha.slice(0, 12)} ${title}: does not apply cleanly`);
  return { sha, title, pr: null, note: 'cherry-pick conflict, skipped' };
}

/** One batch of replays within `limits`; the state is saved after every commit. */
async function replay(octokit: Octokit, target: Target, limits: BatchLimits): Promise<BatchResult> {
  const state = readState();
  if (!state) {
    throw new Error('No state/feeder.json yet: run `npm run feeder -- --reset v1.5.4` once first');
  }
  const done = new Set(state.replayed.map((entry) => entry.sha));
  const pending = git(['rev-list', '--reverse', '--first-parent', `${state.cursor}..upstream/${state.upstreamBranch}`])
    .split('\n')
    .filter((sha) => sha && !done.has(sha))
    .map((sha): UpstreamCommit => ({ sha, subject: git(['log', '-1', '--format=%s', sha]).trim() }));
  if (pending.length === 0) {
    log(`nothing left to replay: the fork has caught up with ${state.upstream}`);
    return { commits: 0, releasable: 0, skippedReleases: 0, exhausted: true };
  }
  const record = (entry: Replayed): void => {
    state.replayed.push(entry);
    state.cursor = entry.sha;
    saveState(state);
  };
  const result = await runBatch(pending, limits, {
    replay: async (commit) => {
      const entry = await replayCommit(octokit, target, state, commit);
      record(entry);
      return entry.pr !== null;
    },
    skipRelease: (commit) => {
      record({ sha: commit.sha, title: commit.subject, pr: null, note: 'upstream release commit, skipped' });
      log(`skipped ${commit.sha.slice(0, 12)} ${commit.subject}: upstream release commit`);
    },
  });
  log(
    `batch done: ${result.commits} upstream commit(s) taken (${result.releasable} releasable), ` +
      `${result.skippedReleases} upstream release(s) skipped; ${state.replayed.length} in total since ${state.resetTag}` +
      (result.exhausted ? `; caught up with ${state.upstream}` : ''),
  );
  return result;
}

/**
 * Overnight mode: a batch every `minutes` until upstream is exhausted. A failed batch (a GitHub
 * hiccup, a network blip) is logged and retried at the next interval; its finished commits are
 * already in the state. SIGINT/SIGTERM stop between batches (a running batch finishes first).
 */
async function replayEvery(octokit: Octokit, target: Target, limits: BatchLimits, minutes: number): Promise<void> {
  const stop = new AbortController();
  const onSignal = (signal: NodeJS.Signals): void => {
    log(`${signal} received: stopping between batches`);
    stop.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  log(`loop mode: a batch every ${minutes} minute(s) until ${target.upstream} is exhausted`);
  try {
    for (let batch = 1; !stop.signal.aborted; batch++) {
      log(`batch ${batch} starting`);
      try {
        prepareClone(target);
        if ((await replay(octokit, target, limits)).exhausted) {
          log('upstream exhausted: loop finished');
          return;
        }
      } catch (error) {
        log(`batch ${batch} failed: ${errorText(error)}; retrying in ${minutes} minute(s)`, 'err');
      }
      await delay(minutes * 60_000, undefined, { signal: stop.signal }).catch(() => undefined);
    }
    log('loop stopped by signal');
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

function trackedSources(): string[] {
  return git(['ls-files', '--', 'src', 'test', 'tests'])
    .split('\n')
    .filter((file) => /\.(ts|mts|js|mjs)$/.test(file));
}

function chooseRename(files: readonly string[]): [string, string] {
  const sources = files.filter((file) => file.startsWith('src/')).map((file) => readFileSync(join(cloneDir(), file), 'utf8'));
  const exported = (name: string): boolean => sources.some((text) => new RegExp(`export\\s+(async\\s+)?function\\s+${name}\\b`).test(text));
  const known = PLANT_CANDIDATES.find(([from]) => exported(from));
  if (known) {
    return known;
  }
  const any = sources.map((text) => /export\s+function\s+(\w+)/.exec(text)?.[1]).find(Boolean);
  if (!any) {
    throw new Error('No exported function found in src/ to rename');
  }
  return [any, `${any}Tidied`];
}

/** Opens and merges "fix: tidy query helpers", which renames an export: a breaking change labelled as a fix. */
async function plant(octokit: Octokit, target: Target): Promise<void> {
  const branch = feederBranch(readState()?.resetId, PLANT_LEAF);
  const existing = await findPr(octokit, target, branch);
  if (existing?.merged_at) {
    log(`already planted: #${existing.number} ${existing.title}`);
    return;
  }
  git(['checkout', '--quiet', '-B', branch, `origin/${target.defaultBranch}`]);
  const files = trackedSources();
  const [from, to] = chooseRename(files);
  const word = new RegExp(`\\b${from}\\b`, 'g');
  for (const file of files) {
    const path = join(cloneDir(), file);
    const text = readFileSync(path, 'utf8');
    if (word.test(text)) {
      writeFileSync(path, text.replace(word, to));
    }
    word.lastIndex = 0;
  }
  if (!existing) {
    git([...IDENTITY, 'commit', '--quiet', '--all', '-m', PLANT_TITLE]);
  }
  const body = 'Small cleanup of the query helpers: clearer names, no behaviour change.';
  const number = await openAndMerge(octokit, target, branch, { title: PLANT_TITLE, body, existing });
  log(`planted #${number}: renamed export ${from} -> ${to}, labelled fix`);
  const state = readState();
  if (state) {
    saveState({ ...state, planted: { pr: number, from, to } });
  }
}

async function main(): Promise<void> {
  const args = parseFeederArgs(process.argv.slice(2), process.env);
  const octokit = new Octokit({ auth: token(), userAgent: 'ship-night-feeder' });
  const target = await resolveTarget(octokit);
  prepareClone(target);
  if (args.reset) {
    await reset(octokit, target, args.reset);
  } else if (args.plant) {
    await plant(octokit, target);
  } else if (args.every === undefined) {
    await replay(octokit, target, args);
  } else {
    await replayEvery(octokit, target, args, args.every);
  }
}

main().catch((error: unknown) => {
  log(`feeder: ${errorText(error)}`, 'err');
  process.exitCode = 1;
});
