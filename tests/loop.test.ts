import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { SHIP_NIGHT_ROOT } from '../src/system/work-dir.js';
import type { CycleResult } from '../src/crew.js';
import type { LogEvent, Logger } from '../src/log/logger.js';
import { describeCycle, runLoop } from '../src/loop.js';

function memoryLogger(): Logger & { events: LogEvent[] } {
  const events: LogEvent[] = [];
  return { events, log: (event) => events.push(event), close: () => undefined };
}

describe('main loop', () => {
  it('stops after MAX_CYCLES, sleeping CYCLE_MINUTES between cycles', async () => {
    const logger = memoryLogger();
    const sleeps: number[] = [];
    const end = await runLoop({
      logger,
      runCycle: async () => ({ status: 'nothing', reason: 'nothing merged since v1.4.0' }),
      cycleMinutes: 60,
      maxCycles: 3,
      stopRequested: () => false,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(end).toBe('max_cycles');
    expect(sleeps).toEqual([3_600_000, 3_600_000]);
    expect(logger.events.map((event) => event.message)).toContain('MAX_CYCLES (3) reached, stopping');
  });

  it('logs a cycle that throws and carries on with the next one', async () => {
    const logger = memoryLogger();
    const results: (() => Promise<CycleResult>)[] = [
      () => Promise.reject(new Error('GitHub said 502')),
      async () => ({ status: 'shipped', version: '1.5.0' }),
    ];
    const end = await runLoop({
      logger,
      runCycle: () => results.shift()?.() ?? Promise.reject(new Error('unexpected cycle')),
      cycleMinutes: 1,
      maxCycles: 2,
      stopRequested: () => false,
      sleep: async () => undefined,
    });
    expect(end).toBe('max_cycles');
    const messages = logger.events.map((event) => event.message);
    expect(messages).toContain('cycle 1 crashed: GitHub said 502; will resume next cycle');
    expect(messages).toContain('cycle 2: v1.5.0 shipped');
  });

  it('stops at RUN_HOURS, never sleeping past the deadline', async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const end = await runLoop({
      logger: memoryLogger(),
      runCycle: async () => {
        clock += 20 * 60_000;
        return { status: 'nothing', reason: 'x' };
      },
      cycleMinutes: 60,
      runHours: 1,
      stopRequested: () => false,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
    });
    expect(end).toBe('run_hours');
    expect(sleeps).toEqual([40 * 60_000]);
  });

  it('stops when asked', async () => {
    let stop = false;
    const end = await runLoop({
      logger: memoryLogger(),
      runCycle: async () => {
        stop = true;
        return { status: 'nothing', reason: 'x' };
      },
      cycleMinutes: 1,
      stopRequested: () => stop,
      sleep: async () => undefined,
    });
    expect(end).toBe('stopped');
  });

  it('describes every kind of cycle result', () => {
    expect(describeCycle({ status: 'refused', version: '2.0.0' })).toBe('v2.0.0 refused; see the morning brief');
    expect(describeCycle({ status: 'failed', version: '2.0.0', step: 'prover.verify', error: 'boom' })).toBe(
      'v2.0.0 failed at prover.verify: boom; will resume next cycle',
    );
  });
});

describe('config', () => {
  it('reads the environment with the SPEC defaults', () => {
    const config = loadConfig({ TARGET_REPO: 'Thirumurugan-12/ufo', HOME: '/home/night' }, '/srv/ship-night');
    expect(config).toMatchObject({
      repo: 'Thirumurugan-12/ufo',
      baseBranch: 'main',
      sonarProjectKey: 'Thirumurugan-12_ufo',
      // Outside Ship Night's repository, so the target's tools never find this repo's configs.
      workDir: '/home/night/.ship-night/work/Thirumurugan-12_ufo',
      repoDir: '/home/night/.ship-night/work/Thirumurugan-12_ufo/target',
      worktreesDir: '/home/night/.ship-night/work/Thirumurugan-12_ufo/worktrees',
      runsDir: '/srv/ship-night/runs',
      stateDir: '/srv/ship-night/state',
      briefPath: '/srv/ship-night/reports/morning.md',
      cycleMinutes: 60,
      maxCycles: undefined,
      runHours: undefined,
      tirionCommand: 'tirion',
      gitNetworkTimeoutSeconds: 120,
    });
  });

  it('takes WORK_DIR (relative to the working directory) and GIT_NETWORK_TIMEOUT_SECONDS from the environment', () => {
    const config = loadConfig({ TARGET_REPO: 'a/b', WORK_DIR: '../night-work', GIT_NETWORK_TIMEOUT_SECONDS: '30' }, '/srv/ship-night');
    expect(config).toMatchObject({
      workDir: '/srv/night-work',
      repoDir: '/srv/night-work/target',
      worktreesDir: '/srv/night-work/worktrees',
      runsDir: '/srv/ship-night/runs',
      gitNetworkTimeoutSeconds: 30,
    });
    expect(() => loadConfig({ TARGET_REPO: 'a/b', GIT_NETWORK_TIMEOUT_SECONDS: '0' })).toThrow(/GIT_NETWORK_TIMEOUT_SECONDS/);
  });

  it("refuses a WORK_DIR inside Ship Night's own repository", () => {
    const inside = join(SHIP_NIGHT_ROOT, 'work');
    expect(() => loadConfig({ TARGET_REPO: 'a/b', WORK_DIR: inside }, '/srv/ship-night')).toThrow(/WORK_DIR .* is inside Ship Night's own repository/);
    // The old default (`work/` under the checkout) is refused too.
    expect(() => loadConfig({ TARGET_REPO: 'a/b', WORK_DIR: 'work' }, SHIP_NIGHT_ROOT)).toThrow(/inside Ship Night's own repository/);
    expect(() => loadConfig({ TARGET_REPO: 'a/b', WORK_DIR: SHIP_NIGHT_ROOT }, '/srv')).toThrow(/inside Ship Night's own repository/);
  });

  it("refuses a WORK_DIR inside the git repository that holds SHIP_NIGHT_HOME, symlinks resolved", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ship-night-home-')));
    try {
      mkdirSync(join(root, '.git'));
      mkdirSync(join(root, 'night'));
      symlinkSync(join(root, 'night'), join(root, 'alias'));
      const env = { TARGET_REPO: 'a/b', SHIP_NIGHT_HOME: join(root, 'night'), HOME: join(root, 'user') };
      expect(() => loadConfig({ ...env, WORK_DIR: join(root, 'alias', 'work') }, '/srv')).toThrow(/inside the git repository that holds SHIP_NIGHT_HOME/);
      // The default (~/.ship-night/work/...) is fine as long as that is not inside the repository either.
      expect(() => loadConfig(env, '/srv')).toThrow(/SHIP_NIGHT_HOME/);
      expect(loadConfig({ ...env, HOME: '/home/night' }, '/srv').workDir).toBe('/home/night/.ship-night/work/a_b');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('takes limits from the environment and rejects nonsense', () => {
    expect(loadConfig({ TARGET_REPO: 'a/b', CYCLE_MINUTES: '5', MAX_CYCLES: '2', RUN_HOURS: '8' })).toMatchObject({ cycleMinutes: 5, maxCycles: 2, runHours: 8 });
    expect(() => loadConfig({})).toThrow(/TARGET_REPO/);
    expect(loadConfig({ TARGET_REPO: 'a/b', MORNING_WEBHOOK_URL: ' https://example.test/hook ' }).morningWebhookUrl).toBe('https://example.test/hook');
    expect(loadConfig({ TARGET_REPO: 'a/b', MORNING_WEBHOOK_URL: '' }).morningWebhookUrl).toBeUndefined();
    expect(() => loadConfig({ TARGET_REPO: 'a/b', CYCLE_MINUTES: 'soon' })).toThrow(/CYCLE_MINUTES/);
  });
});
