import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FileSubagentSessionStore } from '@future-agi/omega-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGit } from '../../src/git/repo.js';
import { buildTirionArgs, parseTirionResult, passThroughEnvNames, TirionWorker } from '../../src/tirion/run.js';
import { buildRepairPrompt, repairFiles } from '../../src/tirion/repair.js';
import { issue } from '../fakes/sonar.js';
import { createUpstream, type UpstreamRepo } from '../helpers/git-repo.js';

describe('Tirion result parsing', () => {
  it('reads session, final message, cost and tokens from a nested result object', () => {
    const stdout = JSON.stringify({
      status: 'completed',
      session: { session_id: 'ses_42' },
      final_message: 'Added the v1.5.0 section.',
      cost: { total_cost_usd: 0.31 },
      usage: { input_tokens: 1200, output_tokens: 300 },
    });
    expect(parseTirionResult(stdout, 0)).toEqual({
      ok: true,
      sessionId: 'ses_42',
      summary: 'Added the v1.5.0 section.',
      costUsd: 0.31,
      tokens: { input: 1200, output: 300, total: 1500 },
    });
  });

  it('reads the documented result-json shape written by tirion 0.5.0', () => {
    const stdout = readFileSync(join(import.meta.dirname, '../fixtures/tirion/result.json'), 'utf8');
    const fixture = JSON.parse(stdout) as { final_text: string };
    const parsed = parseTirionResult(stdout, 0);
    expect(parsed.ok).toBe(true);
    expect(parsed.sessionId).toBe('sess_020f9a0229df3a17');
    expect(parsed.summary.length).toBeGreaterThan(0);
    expect(parsed.summary.startsWith(fixture.final_text)).toBe(true);
    expect(parsed.summary.startsWith('All 12 SonarQube issues are fixed')).toBe(true);
    expect(parsed.costUsd).toBeCloseTo(0.520077, 6);
    expect(parsed.tokens).toEqual({ input: 339612, output: 9338, total: 348950 });
  });

  it('fails the documented shape when the outcome is not completed', () => {
    const stdout = JSON.stringify({
      session_id: 'sess_x',
      outcome: { status: 'interrupted' },
      exit_classification: 'timeout',
      final_text: 'stopped',
    });
    expect(parseTirionResult(stdout, 0)).toMatchObject({ ok: false, sessionId: 'sess_x', summary: 'stopped' });
  });

  it('takes the last JSON line when Tirion printed other lines first, and fails on a non-zero exit', () => {
    const stdout = `permission: allowed write CHANGELOG.md\n${JSON.stringify({ session_id: 's', result: 'timed out' })}\n`;
    expect(parseTirionResult(stdout, 143)).toMatchObject({ ok: false, sessionId: 's', summary: 'timed out' });
  });

  it('treats an error status or missing JSON as failure', () => {
    expect(parseTirionResult(JSON.stringify({ status: 'error', message: 'no model' }), 0)).toMatchObject({ ok: false, summary: 'no model' });
    expect(parseTirionResult('Segmentation fault', 139)).toMatchObject({ ok: false });
  });

  it('builds the headless command line with the prompt on stdin', () => {
    expect(buildTirionArgs('/w/v1.5.0', 900)).toEqual([
      '--prompt', '-', '-C', '/w/v1.5.0', '--mode', 'build', '--format', 'result-json',
      '--prompt-permission-mode', 'allow-and-record', '--timeout', '900',
    ]);
  });

  it('passes PATH, HOME and Tirion/Omega variables through, and nothing it was not asked for', () => {
    const names = passThroughEnvNames({ PATH: '/bin', HOME: '/h', TIRION_HOME: '/t', OMEGA_X: '1', GITHUB_TOKEN: 'secret' }, ['EXTRA']);
    expect(names).toEqual(['HOME', 'OMEGA_X', 'PATH', 'TIRION_HOME']);
  });
});

describe('repair prompts', () => {
  it('names the exact issues and only the flagged files', () => {
    const issues = [issue({ file: 'src/query.ts' }), issue({ key: 'b', file: 'src/utils.ts', line: null }), issue({ key: 'c', file: 'src/query.ts' })];
    const files = repairFiles(issues);
    expect(files).toEqual(['src/query.ts', 'src/utils.ts']);
    const prompt = buildRepairPrompt(issues, files, 2);
    expect(prompt).toContain('repair round 2 of 3');
    expect(prompt).toContain('- [typescript:S1854] src/utils.ts:? Remove this useless assignment');
    expect(prompt).toContain('You may change exactly these files and no others:\n- src/query.ts\n- src/utils.ts');
  });
});

describe('TirionWorker (Omega supervised CLI subagent)', () => {
  let upstream: UpstreamRepo;

  beforeEach(() => {
    upstream = createUpstream();
    // The session store encrypts with a key kept in the Omega home; keep it out of the real one.
    vi.stubEnv('OMEGA_HOME', join(upstream.root, 'omega-home'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(upstream.root, { recursive: true, force: true });
  });

  /** A stand-in `tirion` executable: reads the prompt from stdin, edits files, prints result JSON. */
  function fakeTirion(script: string): string {
    const path = join(upstream.root, 'fake-tirion.sh');
    writeFileSync(path, `#!/bin/sh\nset -e\n${script}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  it('runs the command in the worktree with the task on stdin, records the session, and reverts edits outside the allowed files', async () => {
    upstream.commit('init', { 'CHANGELOG.md': '# Changelog\n', 'src/index.ts': 'export const a = 1;\n' });
    const command = fakeTirion(
      [
        'cat > prompt.seen',
        'echo "## v1.5.0" >> CHANGELOG.md',
        'echo "export const b = 2;" >> src/index.ts',
        'rm prompt.seen',
        `echo "$@" > "$TIRION_TEST_MARK"`,
        'echo \'{"session_id":"ses_1","final_message":"done","total_cost_usd":0.05}\'',
      ].join('\n'),
    );
    // The script writes its arguments to $TIRION_TEST_MARK, which the sandbox has only if it is passed through.
    const mark = join(upstream.root, 'args.txt');
    vi.stubEnv('TIRION_TEST_MARK', mark);
    const worker = new TirionWorker({ git: createGit(), sessionStorePath: join(upstream.root, 'state', 'subagents.json'), command, timeoutSeconds: 30 });
    try {
      const result = await worker.run({ cwd: upstream.dir, prompt: 'Prepare release v1.5.0', allowedFiles: ['CHANGELOG.md', 'package.json'] });
      expect(result).toMatchObject({ ok: true, sessionId: 'ses_1', summary: 'done', costUsd: 0.05, changedFiles: ['CHANGELOG.md', 'src/index.ts'], revertedOutside: ['src/index.ts'] });
    } finally {
      worker.dispose();
    }
    expect(readFileSync(join(upstream.dir, 'CHANGELOG.md'), 'utf8')).toContain('## v1.5.0');
    expect(readFileSync(join(upstream.dir, 'src/index.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(readFileSync(mark, 'utf8').trim()).toBe(buildTirionArgs(upstream.dir, 30).join(' '));
    const sessions = await new FileSubagentSessionStore(join(upstream.root, 'state', 'subagents.json')).list();
    expect(sessions).toEqual([expect.objectContaining({ profileId: 'tirion', status: 'succeeded' })]);
  });

  it('reports a failed run when the command exits non-zero', async () => {
    upstream.commit('init', { 'CHANGELOG.md': '# Changelog\n' });
    const command = fakeTirion('cat > /dev/null\necho \'{"status":"error","message":"no provider configured"}\'\nexit 3');
    const worker = new TirionWorker({ git: createGit(), sessionStorePath: join(upstream.root, 'subagents.json'), command, timeoutSeconds: 30 });
    const result = await worker.run({ cwd: upstream.dir, prompt: 'x', allowedFiles: ['CHANGELOG.md'] }).finally(() => worker.dispose());
    expect(result.ok).toBe(false);
    expect(result.summary).toContain('no provider configured');
    expect(existsSync(join(upstream.root, 'subagents.json'))).toBe(true);
  });
});
