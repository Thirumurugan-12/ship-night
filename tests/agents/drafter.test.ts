import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CodeTask } from '../../src/agents/code-worker.js';
import { drafter, isAlreadyBumped, pushBranch, type DrafterDeps } from '../../src/agents/drafter.js';
import { RefusedError } from '../../src/errors.js';
import { openLedger, type Ledger } from '../../src/ledger/store.js';
import { FakeGit } from '../fakes/git.js';
import { ScriptedWorker } from '../fakes/worker.js';
import { samplePlan } from '../helpers/plan.js';

const OLD_CHANGELOG = '# Changelog\n\n## v1.4.0\n\n[compare changes](https://github.com/acme/widgets/compare/v1.3.0...v1.4.0)\n\n### 🩹 Fixes\n\n- Old fix\n';

describe('drafter', () => {
  let root: string;
  let worktree: string;
  let ledger: Ledger;
  let git: FakeGit;

  const deps = (worker: ScriptedWorker): DrafterDeps => ({
    git,
    worker,
    ledger,
    repo: 'acme/widgets',
    repoDir: join(root, 'target'),
    worktreesDir: join(root, 'worktrees'),
    run: { runsDir: join(root, 'runs'), runId: 'run-1' },
  });

  /** What a well-behaved Tirion does: prepend the section and set the version. */
  const bump = (task: CodeTask): void => {
    writeFileSync(join(task.cwd, 'CHANGELOG.md'), OLD_CHANGELOG.replace('## v1.4.0', '## v2.0.0\n\n- tidy\n\n## v1.4.0'));
    writeFileSync(join(task.cwd, 'package.json'), '{"name":"widgets","version":"2.0.0"}\n');
    git.touch('CHANGELOG.md', 'package.json');
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ship-night-drafter-'));
    worktree = join(root, 'worktrees', 'v2.0.0');
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, 'CHANGELOG.md'), OLD_CHANGELOG);
    writeFileSync(join(worktree, 'package.json'), '{"name":"widgets","version":"1.4.0"}\n');
    ledger = openLedger(':memory:');
    git = new FakeGit();
  });

  afterEach(() => {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('runs Tirion with a scoped prompt, commits the two files, pushes and writes draft.json', async () => {
    const worker = new ScriptedWorker((task) => {
      bump(task);
      return { summary: 'changelog written' };
    });
    const draft = await drafter(deps(worker), samplePlan());

    expect(draft).toEqual({
      version: '2.0.0',
      branch: 'release/v2.0.0',
      worktree,
      commitSha: 'commit-1',
      tirion: { sessionId: 'session-1', summary: 'changelog written' },
    });
    expect(git.worktrees).toEqual([{ path: worktree, branch: 'release/v2.0.0', startPoint: 'origin/main' }]);
    expect(git.commits).toEqual([{ sha: 'commit-1', message: 'chore(release): v2.0.0', files: ['CHANGELOG.md', 'package.json'] }]);
    expect(git.remote.get('release/v2.0.0')).toBe('commit-1');
    expect(JSON.parse(readFileSync(join(root, 'runs', 'run-1', 'draft.json'), 'utf8'))).toEqual(draft);

    const [task] = worker.tasks;
    expect(task?.allowedFiles).toEqual(['CHANGELOG.md', 'package.json']);
    expect(task?.prompt).toContain('You may change exactly these files and no others:\n- CHANGELOG.md\n- package.json');
    expect(task?.prompt).toContain('#12 "fix: tidy query helpers" (https://github.com/acme/widgets/pull/12): breaking (label said fix; the code removes `tidyQuery`)');
    expect(task?.prompt).toContain('### 🩹 Fixes\n\n- Old fix');
    expect(task?.prompt).toContain('set "version" to "2.0.0"');
  });

  it('refuses and reverts when Tirion touched a file outside the allowed list', async () => {
    const worker = new ScriptedWorker((task) => {
      bump(task);
      git.touch('src/index.ts');
      return {};
    });
    await expect(drafter(deps(worker), samplePlan())).rejects.toThrow(RefusedError);
    expect(git.reverted).toEqual(['src/index.ts']);
    expect(git.commits).toEqual([]);
    expect(git.pushes).toEqual([]);
  });

  it('does not blame Tirion for files that were already dirty', async () => {
    git.touch('coverage/lcov.info');
    const worker = new ScriptedWorker((task) => {
      bump(task);
      return {};
    });
    await expect(drafter(deps(worker), samplePlan())).resolves.toMatchObject({ commitSha: 'commit-1' });
    expect(git.reverted).toEqual([]);
  });

  it('fails (without refusing) when Tirion says ok but did not bump', async () => {
    const worker = new ScriptedWorker(() => ({ summary: 'thought about it' }));
    const attempt = drafter(deps(worker), samplePlan());
    await expect(attempt).rejects.toThrow(/package.json is not at 2.0.0/);
    await expect(attempt).rejects.not.toBeInstanceOf(RefusedError);
  });

  it('skips Tirion on restart when the bump is already in the worktree', async () => {
    const plan = samplePlan();
    bump({ cwd: worktree, prompt: '', allowedFiles: [] });
    git.dirty.clear();
    expect(isAlreadyBumped(worktree, '2.0.0')).toBe(true);
    const draft = await drafter(deps(new ScriptedWorker()), plan);
    expect(draft).toMatchObject({ commitSha: 'commit-0', tirion: null });
  });

  it('does not push again when the remote already has the commit (crash after push)', async () => {
    git.remote.set('release/v2.0.0', 'commit-7');
    const checkout = { branch: 'release/v2.0.0', worktree };
    await pushBranch(deps(new ScriptedWorker()), '2.0.0', checkout, 'commit-7');
    await pushBranch(deps(new ScriptedWorker()), '2.0.0', checkout, 'commit-7');
    expect(git.pushes).toEqual([]);
  });

  it('starts from the remote release branch when it already exists', async () => {
    git.remote.set('release/v2.0.0', 'commit-0');
    await drafter(deps(new ScriptedWorker(bump)), samplePlan());
    expect(git.worktrees[0]?.startPoint).toBe('origin/release/v2.0.0');
  });
});
