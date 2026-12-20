import { join } from 'node:path';
import { loadConfig, type Config } from './config.js';
import { Crew } from './crew.js';
import { createExecGit, createGit } from './git/repo.js';
import { createOctokitGitHub } from './github/octokit.js';
import { acquireLock, type LockHandle } from './ledger/lock.js';
import { openLedger, type Ledger } from './ledger/store.js';
import { openLogger, type Logger } from './log/logger.js';
import { HEARTBEAT_LOG_MS, runLoop } from './loop.js';
import { SonarClient } from './sonar/client.js';
import { TirionWorker } from './tirion/run.js';

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;

function processRunId(): string {
  return `pid${process.pid}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
}

const messageOf = (error: unknown): string => (error instanceof Error ? (error.stack ?? error.message) : String(error));

async function buildCrew(config: Config, ledger: Ledger, logger: Logger): Promise<{ crew: Crew; prepare: () => Promise<void> }> {
  const retried = (agent: string) => (message: string) => logger.log({ agent, status: 'retry', message });
  const git = createGit({
    runner: createExecGit({ networkTimeoutMs: config.gitNetworkTimeoutSeconds * 1000 }),
    onRetry: retried('git'),
  });
  const github = await createOctokitGitHub(config.repo, config.baseBranch, { onRetry: retried('github') });
  // Cloned at the start of each cycle (a no-op once done), so a network failure fails that cycle
  // and the next one tries again, instead of ending the process at startup.
  const prepare = (): Promise<void> => git.ensureClone(`https://github.com/${config.repo}.git`, config.repoDir);
  const crew = new Crew(
    {
      repo: config.repo,
      repoDir: config.repoDir,
      worktreesDir: config.worktreesDir,
      runsDir: config.runsDir,
      stateDir: config.stateDir,
      briefPath: config.briefPath,
      sonarProjectKey: config.sonarProjectKey,
      baseBranch: config.baseBranch,
      testCommand: config.testCommand,
      analysisTimeoutMs: config.analysisTimeoutMinutes * 60_000,
    },
    {
      github,
      git,
      sonar: new SonarClient({ token: config.sonarToken, baseUrl: config.sonarUrl, onRetry: retried('sonar') }),
      worker: new TirionWorker({
        git,
        sessionStorePath: join(config.stateDir, 'subagents.json'),
        command: config.tirionCommand,
        timeoutSeconds: config.tirionTimeoutSeconds,
      }),
      ledger,
      logger,
    },
  );
  return { crew, prepare };
}

/** `npm start`: one command, no flags. Reads its state and decides whether to resume or start. */
async function main(): Promise<number> {
  const config = loadConfig(process.env);
  const logger = openLogger({ dir: config.runsDir, runId: processRunId() });
  const acquired = acquireLock({
    path: join(config.runsDir, '.lock'),
    exitHooks: null,
    onTakeover: (previous) =>
      logger.log({ agent: 'system', message: `took over a stale lock${previous ? ` from pid ${previous.pid} on ${previous.host} (last heartbeat ${previous.heartbeat_at})` : ''}` }),
  });
  if (!acquired.acquired) {
    const holder = acquired.holder;
    logger.log({ agent: 'system', message: `another crew holds the lock${holder ? ` (pid ${holder.pid} on ${holder.host})` : ''}; exiting` });
    logger.close();
    return 0;
  }
  const lock: LockHandle = acquired.lock;
  logger.log({ agent: 'system', message: 'process started' });
  const ledger = openLedger(join(config.stateDir, 'ledger.db'));

  let stopping = false;
  let wake: (() => void) | null = null;
  const heartbeat = setInterval(() => logger.log({ agent: 'system', message: 'heartbeat' }), HEARTBEAT_LOG_MS);
  const cleanup = (): void => {
    clearInterval(heartbeat);
    lock.release();
    ledger.close();
    logger.close();
  };
  const onSignal = (signal: keyof typeof SIGNAL_EXIT_CODES): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    wake?.();
    logger.log({ agent: 'system', message: `${signal} received, releasing the lock and stopping; the next npm start resumes` });
    cleanup();
    process.exit(SIGNAL_EXIT_CODES[signal]);
  };
  process.once('SIGINT', () => onSignal('SIGINT'));
  process.once('SIGTERM', () => onSignal('SIGTERM'));
  process.on('unhandledRejection', (reason) => logger.log({ agent: 'system', status: 'failed', message: `unhandled rejection: ${messageOf(reason)}` }));

  try {
    const { crew, prepare } = await buildCrew(config, ledger, logger);
    const end = await runLoop({
      logger,
      runCycle: async () => {
        await prepare();
        return crew.runCycle();
      },
      cycleMinutes: config.cycleMinutes,
      maxCycles: config.maxCycles,
      runHours: config.runHours,
      stopRequested: () => stopping,
      sleep: (ms) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        }),
    });
    logger.log({ agent: 'system', message: `process stopping (${end})` });
    return 0;
  } catch (error) {
    logger.log({ agent: 'system', status: 'failed', message: `startup failed: ${messageOf(error)}` });
    return 1;
  } finally {
    if (!stopping) {
      cleanup();
    }
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    // Configuration errors land here before the logs exist: say so loudly.
    console.error(`ship-night: ${messageOf(error)}`);
    process.exitCode = 1;
  },
);
