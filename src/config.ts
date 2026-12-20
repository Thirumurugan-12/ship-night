import { resolve } from 'node:path';
import { parseRepo } from './github/client.js';

export interface Config {
  repo: string;
  baseBranch: string;
  sonarProjectKey: string;
  sonarToken?: string;
  sonarUrl?: string;
  /** Root everything below is relative to (`work/`, `runs/`, `state/`, `reports/`). */
  home: string;
  repoDir: string;
  worktreesDir: string;
  runsDir: string;
  stateDir: string;
  briefPath: string;
  cycleMinutes: number;
  /** Undefined means unlimited. */
  maxCycles?: number;
  runHours?: number;
  testCommand?: string;
  tirionCommand: string;
  tirionTimeoutSeconds: number;
  analysisTimeoutMinutes: number;
}

function optionalNumber(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number, got "${raw}"`);
  }
  return value;
}

const optionalText = (env: NodeJS.ProcessEnv, name: string): string | undefined => env[name]?.trim() || undefined;

/** Reads the crew's configuration from the environment (`.env` is loaded by `npm start`). */
export function loadConfig(env: NodeJS.ProcessEnv, cwd = process.cwd()): Config {
  const repo = optionalText(env, 'TARGET_REPO');
  if (!repo) {
    throw new Error('TARGET_REPO is not set (owner/name of the repository to release); see .env.example');
  }
  const { owner, repo: name } = parseRepo(repo);
  const home = resolve(cwd, optionalText(env, 'SHIP_NIGHT_HOME') ?? '.');
  return {
    repo: `${owner}/${name}`,
    baseBranch: optionalText(env, 'BASE_BRANCH') ?? 'main',
    sonarProjectKey: optionalText(env, 'SONAR_TARGET_PROJECT_KEY') ?? `${owner}_${name}`,
    sonarToken: optionalText(env, 'SONAR_TOKEN'),
    sonarUrl: optionalText(env, 'SONAR_URL'),
    home,
    repoDir: resolve(home, 'work/target'),
    worktreesDir: resolve(home, 'work/worktrees'),
    runsDir: resolve(home, 'runs'),
    stateDir: resolve(home, 'state'),
    briefPath: resolve(home, 'reports/morning.md'),
    cycleMinutes: optionalNumber(env, 'CYCLE_MINUTES') ?? 60,
    maxCycles: optionalNumber(env, 'MAX_CYCLES'),
    runHours: optionalNumber(env, 'RUN_HOURS'),
    testCommand: optionalText(env, 'TEST_COMMAND'),
    tirionCommand: optionalText(env, 'TIRION_COMMAND') ?? 'tirion',
    tirionTimeoutSeconds: optionalNumber(env, 'TIRION_TIMEOUT_SECONDS') ?? 30 * 60,
    analysisTimeoutMinutes: optionalNumber(env, 'SONAR_ANALYSIS_TIMEOUT_MINUTES') ?? 30,
  };
}
