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
  /**
   * How long after the sandbox's own kill (Tirion's `--timeout` plus a minute) the wrapper gives up
   * waiting, cancels the session and fails the run anyway. Default 30 s.
   */
  hardKillGraceMs?: number;
}

export const DEFAULT_HARD_KILL_GRACE_MS = 30_000;

/** Resolves with `promise`, or with `undefined` once `ms` have passed. */
function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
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

/**
 * Fields of the documented `--format result-json` shape (schema_version 1): `session_id`,
 * `outcome.status`, `exit_classification`, `final_text`, and `usage.session` with
 * `input_tokens`, `output_tokens` and `estimated_usd_micros`.
 */
interface DocumentedFields {
  sessionId?: string;
  outcomeStatus?: string;
  exitClassification?: string;
  finalText?: string;
  costUsd?: number;
  input?: number;
  output?: number;
}

function documentedFields(result: JsonRecord): DocumentedFields {
  const outcome = isRecord(result.outcome) ? result.outcome : undefined;
  const usage = isRecord(result.usage) ? result.usage : undefined;
  const session = usage && isRecord(usage.session) ? usage.session : undefined;
  const micros = session?.estimated_usd_micros;
  return {
    sessionId: isText(result.session_id) ? result.session_id : undefined,
    outcomeStatus: isText(outcome?.status) ? outcome.status.toLowerCase() : undefined,
    exitClassification: isText(result.exit_classification) ? result.exit_classification.toLowerCase() : undefined,
    finalText: isText(result.final_text) ? result.final_text : undefined,
    costUsd: isNumber(micros) ? micros / 1_000_000 : undefined,
    input: isNumber(session?.input_tokens) ? session.input_tokens : undefined,
    output: isNumber(session?.output_tokens) ? session.output_tokens : undefined,
  };
}

/** Tokens from `usage.session`, else whatever token fields can be found. */
function documentedTokens(doc: DocumentedFields, result: JsonRecord): TokenUsage | undefined {
  if (doc.input === undefined && doc.output === undefined) {
    return tokensOf(result);
  }
  const total = doc.input !== undefined && doc.output !== undefined ? doc.input + doc.output : undefined;
  return { input: doc.input, output: doc.output, total };
}

/** Success from `outcome.status` and `exit_classification` when present, else the guessed status fields. */
function isFailure(doc: DocumentedFields, result: JsonRecord): boolean {
  if (doc.outcomeStatus !== undefined || doc.exitClassification !== undefined) {
    return !(doc.outcomeStatus === 'completed' && doc.exitClassification === 'success');
  }
  const status = findValue(result, ['status', 'outcome', 'exit_classification'], isText)?.toLowerCase();
  return result.is_error === true || result.isError === true || (status !== undefined && FAILED_STATUSES.has(status));
}

/**
 * Reads session id, final message, cost and tokens from Tirion's result JSON: the documented
 * `result-json` fields first, then a search for likely field names at any nesting.
 */
export function parseTirionResult(stdout: string, exitCode: number): TirionResult {
  const result = findResultObject(stdout);
  if (!result) {
    return { ok: false, summary: `Tirion printed no result JSON (exit ${exitCode}): ${stdout.trim().slice(-500)}` };
  }
  const doc = documentedFields(result);
  return {
    ok: exitCode === 0 && !isFailure(doc, result),
    sessionId: doc.sessionId ?? findValue(result, ['session_id', 'sessionId'], isText),
    summary:
      doc.finalText ??
      findValue(result, ['final_text', 'final_message', 'finalMessage', 'last_message', 'answer', 'result', 'message', 'summary'], isText) ??
      `Tirion exited ${exitCode}`,
    costUsd: doc.costUsd ?? findValue(result, ['total_cost_usd', 'cost_usd', 'costUsd', 'cost'], isNumber),
    tokens: documentedTokens(doc, result),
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
    const parsed = run ? parseTirionResult(run.stdout, run.exitCode) : { ok: false, summary: 'Tirion did not start or did not finish (killed by the wrapper)' };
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
    // The sandbox SIGTERMs then SIGKILLs Tirion's process group at `timeoutMs`. Should that ever
    // fail to end the wait, the wrapper cancels the session itself shortly after and moves on.
    const grace = this.options.hardKillGraceMs ?? DEFAULT_HARD_KILL_GRACE_MS;
    const waiting = this.supervisor.wait(session.id);
    const finished = await settleWithin(waiting, this.timeoutMs + grace);
    if (finished) {
      return finished.result;
    }
    await settleWithin(this.supervisor.cancel(session.id, 'hard timeout: Tirion outlived its --timeout').catch(() => undefined), grace);
    return (await settleWithin(waiting, grace))?.result;
  }
}
