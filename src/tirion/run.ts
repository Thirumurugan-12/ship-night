import {
  CommandSubagentRunner,
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  type SubagentRunResult,
} from '@future-agi/omega-core';
import type { CodeResult, CodeTask, CodeWorker, TokenUsage } from '../agents/code-worker.js';
import type { Git } from '../git/repo.js';
import { isRecord, type JsonRecord } from '../json.js';

export const DEFAULT_TIRION_TIMEOUT_SECONDS = 30 * 60;

/** Host variables Tirion needs to start and find its config, models and credentials. */
export const TIRION_ENV_NAMES = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'SSH_AUTH_SOCK',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
];
const TIRION_ENV_PREFIXES = ['TIRION_', 'OMEGA_'];

export interface TirionWorkerOptions {
  git: Git;
  /** Usually `state/subagents.json`. */
  sessionStorePath: string;
  /** Defaults to `tirion` (resolved on PATH). */
  command?: string;
  timeoutSeconds?: number;
  /** The host environment to pick the pass-through variables from. */
  env?: NodeJS.ProcessEnv;
  /** More variable names to pass through. */
  passEnv?: readonly string[];
}

/** `tirion --prompt - -C <cwd> --mode build --format result-json ...`; the prompt goes on stdin. */
export function buildTirionArgs(cwd: string, timeoutSeconds: number): string[] {
  return [
    '--prompt',
    '-',
    '-C',
    cwd,
    '--mode',
    'build',
    '--format',
    'result-json',
    '--prompt-permission-mode',
    'allow-and-record',
    '--timeout',
    String(timeoutSeconds),
  ];
}

/** Names of the host variables the sandbox copies into Tirion's environment. */
export function passThroughEnvNames(env: NodeJS.ProcessEnv, extra: readonly string[] = []): string[] {
  const names = new Set([...TIRION_ENV_NAMES, ...extra]);
  for (const name of Object.keys(env)) {
    if (TIRION_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      names.add(name);
    }
  }
  return [...names].filter((name) => env[name] !== undefined).sort((a, b) => a.localeCompare(b));
}

export interface TirionResult {
  ok: boolean;
  sessionId?: string;
  summary: string;
  costUsd?: number;
  tokens?: TokenUsage;
}

/** The aggregate object of `--format result-json`: the whole stdout, or else its last JSON line. */
export function findResultObject(stdout: string): JsonRecord | undefined {
  const candidates = [stdout.trim(), ...stdout.trim().split('\n').reverse()];
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) {
        return parsed;
      }
    } catch {
      // not JSON; try the next candidate
    }
  }
  return undefined;
}

/** Breadth-first search for the first of `keys` whose value passes `accept`, a few levels deep. */
function findValue<T>(root: JsonRecord, keys: readonly string[], accept: (value: unknown) => value is T): T | undefined {
  let level: JsonRecord[] = [root];
  for (let depth = 0; depth < 4 && level.length > 0; depth++) {
    for (const record of level) {
      for (const key of keys) {
        if (accept(record[key])) {
          return record[key];
        }
      }
    }
    level = level.flatMap((record) => Object.values(record).filter(isRecord));
  }
  return undefined;
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function tokensOf(result: JsonRecord): TokenUsage | undefined {
  const input = findValue(result, ['input_tokens', 'inputTokens', 'prompt_tokens'], isNumber);
  const output = findValue(result, ['output_tokens', 'outputTokens', 'completion_tokens'], isNumber);
  const total = findValue(result, ['total_tokens', 'totalTokens'], isNumber) ?? (input !== undefined && output !== undefined ? input + output : undefined);
  return input === undefined && output === undefined && total === undefined ? undefined : { input, output, total };
}

const FAILED_STATUSES = new Set(['error', 'failed', 'failure', 'cancelled', 'canceled', 'timed_out', 'timeout', 'refused']);

/** Reads session id, final message, cost and tokens from Tirion's result JSON, whatever its exact nesting. */
export function parseTirionResult(stdout: string, exitCode: number): TirionResult {
  const result = findResultObject(stdout);
  if (!result) {
    return { ok: false, summary: `Tirion printed no result JSON (exit ${exitCode}): ${stdout.trim().slice(-500)}` };
  }
  const status = findValue(result, ['status', 'outcome', 'exit_classification'], isText)?.toLowerCase();
  const isError = result.is_error === true || result.isError === true || (status !== undefined && FAILED_STATUSES.has(status));
  return {
    ok: exitCode === 0 && !isError,
    sessionId: findValue(result, ['session_id', 'sessionId'], isText),
    summary: findValue(result, ['final_message', 'finalMessage', 'last_message', 'answer', 'result', 'message', 'summary'], isText) ?? `Tirion exited ${exitCode}`,
    costUsd: findValue(result, ['total_cost_usd', 'cost_usd', 'costUsd', 'cost'], isNumber),
    tokens: tokensOf(result),
  };
}

/**
 * The real CodeWorker: Tirion as an Omega supervised CLI subagent. Sessions are recorded in a
 * `FileSubagentSessionStore`; the sandbox starts from an empty environment plus the variables
 * Tirion needs. After the run, git (not Tirion) says what changed; files outside `allowedFiles`
 * are reverted and reported.
 */
export class TirionWorker implements CodeWorker {
  private readonly supervisor: SubagentSupervisor;
  private readonly timeoutSeconds: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly options: TirionWorkerOptions) {
    this.timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIRION_TIMEOUT_SECONDS;
    this.env = options.env ?? process.env;
    const runner = new CommandSubagentRunner({ defaultTimeoutMs: this.timeoutMs });
    this.supervisor = new SubagentSupervisor({ runner, store: new FileSubagentSessionStore(options.sessionStorePath) });
  }

  /** Lets go of the supervisor's process-wide registration. */
  dispose(): void {
    this.supervisor.dispose();
  }

  /** Tirion's own `--timeout` plus a minute for it to write its result and exit. */
  private get timeoutMs(): number {
    return (this.timeoutSeconds + 60) * 1000;
  }

  async run(task: CodeTask): Promise<CodeResult> {
    const { git } = this.options;
    const dirtyBefore = new Set(await git.diffNameOnly(task.cwd));
    const started = Date.now();
    const run = await this.launch(task);
    const parsed = run ? parseTirionResult(run.stdout, run.exitCode) : { ok: false, summary: 'Tirion did not start' };
    const after = (await git.diffNameOnly(task.cwd)).filter((file) => !dirtyBefore.has(file));
    const allowed = new Set(task.allowedFiles);
    const outside = after.filter((file) => !allowed.has(file));
    await git.revertPaths(task.cwd, outside);
    const failure = run && run.status !== 'succeeded' ? ` [${run.status}${run.stderr ? `: ${run.stderr.trim().slice(-300)}` : ''}]` : '';
    return {
      ...parsed,
      ok: parsed.ok && run?.status === 'succeeded',
      summary: `${parsed.summary}${failure}`,
      changedFiles: after,
      revertedOutside: outside,
      durationMs: Date.now() - started,
    };
  }

  private async launch(task: CodeTask): Promise<SubagentRunResult | undefined> {
    const profile = createShellSubagentProfile({
      id: 'tirion',
      name: 'Tirion',
      runtime: 'code-agent',
      command: this.options.command ?? 'tirion',
      args: buildTirionArgs(task.cwd, this.timeoutSeconds),
      cwd: task.cwd,
      timeoutMs: this.timeoutMs,
      description: 'Makes every code change in the target repository',
    });
    const sandbox = new LocalSandbox({
      mode: 'local',
      root: task.cwd,
      inheritEnv: false,
      secretEnv: passThroughEnvNames(this.env, this.options.passEnv),
      timeoutMs: this.timeoutMs,
    });
    const session = await this.supervisor.start({
      task: task.prompt,
      stdin: task.prompt,
      profile,
      sandbox,
      cwd: task.cwd,
      timeoutMs: this.timeoutMs,
      metadata: { allowedFiles: task.allowedFiles },
    });
    const finished = await this.supervisor.wait(session.id);
    return finished.result;
  }
}
