import { writeSync } from 'node:fs';
import { join } from 'node:path';
import { SONAR_NUDGE_EFFECT } from './agents/prover.js';
import { loadConfig, type Config } from './config.js';
import { Crew } from './crew.js';
import { createExecGit, createGit } from './git/repo.js';
import { EFFECT } from './github/context.js';
import { createOctokitGitHub } from './github/octokit.js';
import { setAfterRemoteCreateHook } from './ledger/effects.js';
import { CRASH_AFTER_ENV, CRASH_MARKER_FILE, createFaultInjector, FAULT_INJECTION_ENV, parseCrashAfter } from './ledger/fault-injection.js';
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

/**
 * Arms `SHIP_NIGHT_CRASH_AFTER` when `SHIP_NIGHT_FAULT_INJECTION=1`, and says so loudly. Off by
 * default; without the second variable the first is ignored, and the log says that too.
 */
function armFaultInjection(env: NodeJS.ProcessEnv, config: Config, logger: Logger): void {
  const announce = (message: string): void => {
    // Both writes are synchronous (the logger fsyncs), so the line survives the SIGKILL after it.
    logger.log({ agent: 'system', status: 'fault', message });
    writeSync(process.stderr.fd, `ship-night: ${message}\n`);
  };
  const injector = createFaultInjector({
    env,
    stateDir: config.stateDir,
    knownTypes: [...Object.values(EFFECT), SONAR_NUDGE_EFFECT],
    announce,
  });
  if (injector) {
    setAfterRemoteCreateHook(injector.afterRemoteCreate);
    announce(
      `FAULT INJECTION ACTIVE (${FAULT_INJECTION_ENV}=1): SIGKILL after the remote ${injector.crashAfter.join(', ')}, ` +
        `before the ledger write, once per release (see state/${CRASH_MARKER_FILE}). For crash tests only.`,
    );
  } else if (parseCrashAfter(env[CRASH_AFTER_ENV]).length > 0) {
    logger.log({ agent: 'system', message: `${CRASH_AFTER_ENV} is set but ignored: fault injection also needs ${FAULT_INJECTION_ENV}=1` });
  }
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
      morningWebhookUrl: config.morningWebhookUrl,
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
  try {
    armFaultInjection(process.env, config, logger);
  } catch (error) {
    logger.close();
    throw error;
  }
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
