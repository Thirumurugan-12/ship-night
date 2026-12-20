/**
 * The timeout and retry policy for every network call the crew makes (git, GitHub, SonarQube).
 * An overnight crew must never wait forever on a dead connection: each attempt has a wall-clock
 * limit, a transient failure is retried a few times with backoff, and then the error surfaces so
 * the step fails and the next cycle resumes it from the ledger.
 */

export const DEFAULT_ATTEMPTS = 3;
export const DEFAULT_HTTP_TIMEOUT_MS = 60_000;

/**
 * What to do after a failed attempt: `false` gives up, `true` retries after the backoff, and a
 * number retries after that many milliseconds (a server's `retry-after`).
 */
export type RetryVerdict = boolean | number;

export interface RetryPolicy {
  /** Total attempts, the first included. */
  attempts: number;
  /** The backoff before retry n is `baseDelayMs * 2^(n-1)`, capped at `maxDelayMs`. */
  baseDelayMs: number;
  maxDelayMs: number;
  /** A server asking to wait longer than this is not retried; the call fails instead. */
  maxRetryAfterMs: number;
  sleep: (ms: number) => Promise<void>;
}

export const defaultSleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export function retryPolicy(overrides: Partial<RetryPolicy> = {}): RetryPolicy {
  return {
    attempts: DEFAULT_ATTEMPTS,
    baseDelayMs: 2_000,
    maxDelayMs: 30_000,
    maxRetryAfterMs: 120_000,
    sleep: defaultSleep,
    ...overrides,
  };
}

export interface RetryClassifier<T> {
  /** May a thrown error be retried? */
  error: (error: unknown) => RetryVerdict;
  /** May a returned value (e.g. a 503 response) be retried? Defaults to never. */
  result?: (value: T) => RetryVerdict;
  /** Releases a value that is about to be retried (e.g. cancels a response body). */
  discard?: (value: T) => Promise<void> | void;
  /** Called before each retry, e.g. to log it. */
  onRetry?: (attempt: number, delayMs: number, reason: unknown) => void;
}

/** How long to wait before retry number `retry` (1-based), or null when the verdict says stop. */
function delayFor(verdict: RetryVerdict, retry: number, policy: RetryPolicy): number | null {
  if (verdict === false) {
    return null;
  }
  if (typeof verdict === 'number') {
    return verdict > policy.maxRetryAfterMs ? null : Math.max(0, verdict);
  }
  return Math.min(policy.baseDelayMs * 2 ** (retry - 1), policy.maxDelayMs);
}

/**
 * Runs `work` up to `policy.attempts` times. The last attempt's error is thrown unchanged and its
 * value is returned unchanged, so callers still see the real status of a final failure.
 */
export async function retrying<T>(work: (attempt: number) => Promise<T>, policy: RetryPolicy, classify: RetryClassifier<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const last = attempt >= policy.attempts;
    let delay: number | null;
    let reason: unknown;
    try {
      const value = await work(attempt);
      delay = last || !classify.result ? null : delayFor(classify.result(value), attempt, policy);
      if (delay === null) {
        return value;
      }
      reason = value;
      await classify.discard?.(value);
    } catch (error) {
      delay = last ? null : delayFor(classify.error(error), attempt, policy);
      if (delay === null) {
        throw error;
      }
      reason = error;
    }
    classify.onRetry?.(attempt, delay, reason);
    await policy.sleep(delay);
  }
}

/** One log line for a retry: `git fetch failed (...); retry 2 of 3 in 2 s`. */
export function describeRetry(what: string, attempt: number, attempts: number, delayMs: number, reason: unknown): string {
  let cause: string;
  if (reason instanceof Error) {
    cause = reason.message;
  } else if (reason instanceof Response) {
    cause = `HTTP ${reason.status}`;
  } else if (isRecord(reason) && typeof reason.status === 'number') {
    cause = `HTTP ${reason.status}`;
  } else {
    cause = String(reason);
  }
  return `${what} failed (${cause.split('\n')[0] ?? ''}); retry ${attempt + 1} of ${attempts} in ${Math.round(delayMs / 1000)} s`;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** HTTP statuses worth another try: request timeout, rate limiting and server errors. */
export function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** An abort from `AbortSignal.timeout` (TimeoutError) or any other abort of a hung request. */
export function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/**
 * A failed write whose outcome is unknown: it timed out, the connection dropped, or the server
 * answered 5xx (Octokit also reports a failed fetch as status 500). Such a write may have landed.
 */
export function mayHaveLanded(error: unknown): boolean {
  if (isNetworkError(error)) {
    return true;
  }
  const status = isRecord(error) ? error.status : undefined;
  return typeof status === 'number' && status >= 500;
}

/** `fetch` rejects with a TypeError ("fetch failed") on DNS, connection and TLS failures. */
export function isNetworkError(error: unknown): boolean {
  return error instanceof TypeError || isTimeoutError(error);
}

/** A `retry-after` header (seconds or an HTTP date) in milliseconds, or undefined. */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  const text = value?.trim();
  if (!text) {
    return undefined;
  }
  const seconds = Number(text);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const date = Date.parse(text);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** Thrown when a call outlives its wall-clock limit. */
export class TimeoutError extends Error {
  override readonly name = 'TimeoutError';
}

/**
 * Runs `call` with a signal that aborts after `timeoutMs` (or when `outer` aborts), and rejects
 * with a TimeoutError at the deadline even if `call` ignores the signal and never settles.
 */
export function callWithTimeout<T>(call: (signal: AbortSignal) => Promise<T>, timeoutMs: number, what: string, outer?: AbortSignal | null): Promise<T> {
  const controller = new AbortController();
  const signal = outer ? AbortSignal.any([outer, controller.signal]) : controller.signal;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new TimeoutError(`${what} timed out after ${Math.round(timeoutMs / 1000)} s`);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
    call(signal).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** Methods a retry cannot turn into a second write. POST, PATCH, PUT and DELETE are never retried blindly. */
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface ResilientFetchOptions {
  timeoutMs?: number;
  policy?: RetryPolicy;
  /** Told about each retry, e.g. to log it. */
  onRetry?: (message: string) => void;
}

/**
 * Wraps `fetch`: every request gets a wall-clock timeout; idempotent requests (GET, HEAD) are
 * retried on network errors, timeouts, 408, 429, 5xx and a 403 that carries `retry-after`
 * (GitHub's secondary rate limit), honouring `retry-after`. Writes get the timeout only: a write
 * that timed out may still have landed, so the caller must check the remote before writing again.
 */
export function resilientFetch(base: typeof fetch, options: ResilientFetchOptions = {}): typeof fetch {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const policy = options.policy ?? retryPolicy();
  return async (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const what = `${method} ${requestUrl(input)}`;
    const send = (): Promise<Response> => callWithTimeout((signal) => base(input, { ...init, signal }), timeoutMs, what, init?.signal);
    if (!IDEMPOTENT_METHODS.has(method)) {
      return send();
    }
    return retrying(send, policy, {
      error: (error) => isNetworkError(error) && !init?.signal?.aborted,
      result: (response) => responseVerdict(response.status, response.headers.get('retry-after')),
      discard: async (response) => {
        await response.body?.cancel().catch(() => undefined);
      },
      onRetry: (attempt, delayMs, reason) => options.onRetry?.(describeRetry(what, attempt, policy.attempts, delayMs, reason)),
    });
  };
}

function requestUrl(input: string | URL | Request): string {
  if (input instanceof Request) {
    return input.url;
  }
  return typeof input === 'string' ? input : input.href;
}

/** Whether a response with `status` is worth retrying, and after how long when the server says. */
export function responseVerdict(status: number, retryAfter: string | null | undefined): RetryVerdict {
  const after = parseRetryAfter(retryAfter);
  if (status === 403) {
    return after ?? false;
  }
  if (!isTransientStatus(status)) {
    return false;
  }
  return after ?? true;
}
