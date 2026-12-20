import { describe, expect, it, vi } from 'vitest';
import {
  callWithTimeout,
  describeRetry,
  parseRetryAfter,
  resilientFetch,
  responseVerdict,
  retrying,
  retryPolicy,
  TimeoutError,
} from '../../src/net/retry.js';

/** A policy that records its sleeps instead of waiting. */
function instantPolicy(overrides: Parameters<typeof retryPolicy>[0] = {}) {
  const sleeps: number[] = [];
  const policy = retryPolicy({
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...overrides,
  });
  return { policy, sleeps };
}

const never = (): Promise<Response> => new Promise<Response>(() => undefined);

describe('retrying', () => {
  it('retries a transient error with exponential backoff, at most 3 attempts, then throws the last error', async () => {
    const { policy, sleeps } = instantPolicy();
    const work = vi.fn(async (attempt: number): Promise<string> => {
      throw new Error(`down ${attempt}`);
    });
    await expect(retrying(work, policy, { error: () => true })).rejects.toThrow('down 3');
    expect(work).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([2_000, 4_000]);
  });

  it('stops at once on an error that is not transient', async () => {
    const { policy } = instantPolicy();
    const work = vi.fn(async (): Promise<string> => {
      throw new Error('401 bad credentials');
    });
    await expect(retrying(work, policy, { error: () => false })).rejects.toThrow('401');
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('retries a retryable result, honours a server delay, and returns the last result unchanged', async () => {
    const { policy, sleeps } = instantPolicy();
    const discard = vi.fn();
    const work = vi.fn(async (attempt: number) => attempt);
    await expect(retrying(work, policy, { error: () => false, result: (value) => (value < 3 ? 1_500 : false), discard })).resolves.toBe(3);
    expect(sleeps).toEqual([1_500, 1_500]);
    expect(discard).toHaveBeenCalledTimes(2);
  });

  it('does not wait longer than maxRetryAfterMs for a server that asks it to', async () => {
    const { policy } = instantPolicy({ maxRetryAfterMs: 10_000 });
    const work = vi.fn(async () => 'rate limited');
    await expect(retrying(work, policy, { error: () => false, result: () => 3_600_000 })).resolves.toBe('rate limited');
    expect(work).toHaveBeenCalledTimes(1);
  });
});

describe('HTTP helpers', () => {
  it('reads retry-after as seconds or an HTTP date', () => {
    expect(parseRetryAfter('3')).toBe(3_000);
    expect(parseRetryAfter('Thu, 01 Jan 1970 00:00:10 GMT', 4_000)).toBe(6_000);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter('soon')).toBeUndefined();
  });

  it('retries 408, 429 and 5xx, and a 403 only when it carries retry-after (secondary rate limit)', () => {
    expect(responseVerdict(503, null)).toBe(true);
    expect(responseVerdict(429, '7')).toBe(7_000);
    expect(responseVerdict(408, null)).toBe(true);
    expect(responseVerdict(403, '60')).toBe(60_000);
    expect(responseVerdict(403, null)).toBe(false);
    expect(responseVerdict(404, null)).toBe(false);
    expect(responseVerdict(422, null)).toBe(false);
  });

  it('describes a retry in one log line', () => {
    expect(describeRetry('git fetch', 1, 3, 2_000, new Error('timed out\nmore'))).toBe('git fetch failed (timed out); retry 2 of 3 in 2 s');
    expect(describeRetry('GET /x', 2, 3, 4_000, new Response(null, { status: 502 }))).toBe('GET /x failed (HTTP 502); retry 3 of 3 in 4 s');
  });

  it('times out a call that never settles, even if it ignores its signal, and aborts the signal', async () => {
    let seen: AbortSignal | undefined;
    const call = callWithTimeout(
      (signal) => {
        seen = signal;
        return new Promise<never>(() => undefined);
      },
      20,
      'GET /hang',
    );
    await expect(call).rejects.toBeInstanceOf(TimeoutError);
    await expect(call).rejects.toThrow('GET /hang timed out');
    expect(seen?.aborted).toBe(true);
  });
});

describe('resilientFetch', () => {
  it('times out a GET that never resolves and retries it, 3 attempts in all', async () => {
    const { policy, sleeps } = instantPolicy();
    const base = vi.fn(never);
    const retried: string[] = [];
    const wrapped = resilientFetch(base, { timeoutMs: 20, policy, onRetry: (message) => retried.push(message) });
    await expect(wrapped('https://api.example.com/repos/a/b')).rejects.toBeInstanceOf(TimeoutError);
    expect(base).toHaveBeenCalledTimes(3);
    expect(sleeps).toHaveLength(2);
    expect(retried[0]).toMatch(/^GET https:\/\/api\.example\.com\/repos\/a\/b failed \(.*timed out.*\); retry 2 of 3/);
  });

  it('retries a GET after a 502 and a network error, then returns the good answer', async () => {
    const { policy } = instantPolicy();
    const base = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const response = await resilientFetch(base, { policy })('https://api.example.com/x');
    expect(response.status).toBe(200);
    expect(base).toHaveBeenCalledTimes(3);
  });

  it('honours retry-after on a 429', async () => {
    const { policy, sleeps } = instantPolicy();
    const base = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '5' } }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await resilientFetch(base, { policy })('https://api.example.com/x');
    expect(sleeps).toEqual([5_000]);
  });

  it('returns the last 5xx response unchanged once the attempts are used up', async () => {
    const { policy } = instantPolicy();
    const base = vi.fn(async () => new Response(null, { status: 503 }));
    const response = await resilientFetch(base, { policy })('https://api.example.com/x');
    expect(response.status).toBe(503);
    expect(base).toHaveBeenCalledTimes(3);
  });

  it('never retries a write: a POST that timed out may have landed', async () => {
    const { policy } = instantPolicy();
    const base = vi.fn(never);
    await expect(resilientFetch(base, { timeoutMs: 20, policy })('https://api.example.com/pulls', { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(TimeoutError);
    expect(base).toHaveBeenCalledTimes(1);
    const failing = vi.fn(async () => new Response(null, { status: 502 }));
    expect((await resilientFetch(failing, { policy })('https://api.example.com/merge', { method: 'PUT' })).status).toBe(502);
    expect(failing).toHaveBeenCalledTimes(1);
  });
});
