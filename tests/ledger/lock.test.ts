import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STALE_MS,
  acquireLock,
  isPidAliveOnThisHost,
  readLock,
  type ExitHooks,
  type LockInfo,
  type LockOptions,
} from '../../src/ledger/lock.js';

const START = new Date('2026-12-20T01:00:00.000Z');
const HOST = 'night-box';

describe('single-writer lock', () => {
  let dir: string;
  let path: string;
  let now: Date;
  let alivePids: Set<number>;

  const options = (overrides: Partial<LockOptions> = {}): LockOptions => ({
    path,
    pid: 100,
    host: HOST,
    now: () => now,
    isPidAlive: (pid) => alivePids.has(pid),
    exitHooks: null,
    ...overrides,
  });

  /** Plants a lock file as another crew would, creating `runs/` the way the lock module does. */
  const writeLockFile = (contents: string): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  };

  const writeExisting = (info: Partial<LockInfo>): void => {
    const stamp = START.toISOString();
    writeLockFile(JSON.stringify({ pid: 200, host: HOST, started_at: stamp, heartbeat_at: stamp, ...info }));
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ship-night-lock-'));
    path = join(dir, 'runs', '.lock');
    now = START;
    alivePids = new Set([100, 200]);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('creates the lock file with pid, host and timestamps', () => {
    const result = acquireLock(options());
    expect(result).toMatchObject({ acquired: true, takenOver: false });
    expect(readLock(path)).toEqual({
      pid: 100,
      host: HOST,
      started_at: START.toISOString(),
      heartbeat_at: START.toISOString(),
    });
    if (result.acquired) result.lock.release();
  });

  it('does not take a fresh lock held by a live process', () => {
    writeExisting({});
    now = new Date(START.getTime() + STALE_MS - 1);
    expect(acquireLock(options())).toEqual({ acquired: false, holder: expect.objectContaining({ pid: 200 }) });
  });

  it('does not judge pids on another host, only their heartbeat', () => {
    writeExisting({ host: 'other-box', pid: 999 });
    expect(acquireLock(options()).acquired).toBe(false);
  });

  it('takes over a lock whose heartbeat is older than 60 s and reports it', () => {
    writeExisting({ host: 'other-box' });
    now = new Date(START.getTime() + STALE_MS + 1);
    const onTakeover = vi.fn();
    const result = acquireLock(options({ onTakeover }));
    expect(result).toMatchObject({ acquired: true, takenOver: true });
    expect(onTakeover).toHaveBeenCalledWith(expect.objectContaining({ pid: 200, host: 'other-box' }));
    expect(readLock(path)?.pid).toBe(100);
    if (result.acquired) result.lock.release();
  });

  it('takes over a fresh lock whose pid is dead on this host', () => {
    writeExisting({});
    alivePids.delete(200);
    const result = acquireLock(options());
    expect(result).toMatchObject({ acquired: true, takenOver: true });
    if (result.acquired) result.lock.release();
  });

  it('takes over an unreadable lock once its file is old', () => {
    writeLockFile('garbage');
    expect(acquireLock(options()).acquired).toBe(false);
    now = new Date(Date.now() + STALE_MS + 1_000);
    const onTakeover = vi.fn();
    const result = acquireLock(options({ onTakeover }));
    expect(result).toMatchObject({ acquired: true, takenOver: true });
    expect(onTakeover).toHaveBeenCalledWith(null);
    if (result.acquired) result.lock.release();
  });

  it('leaves no tombstone files behind after a takeover', () => {
    writeExisting({});
    alivePids.delete(200);
    const result = acquireLock(options());
    if (result.acquired) result.lock.release();
    expect(readdirSync(join(dir, 'runs'))).toEqual([]);
  });

  it('heartbeats while held and stops once another crew took over', () => {
    const result = acquireLock(options());
    if (!result.acquired) throw new Error('expected the lock');
    now = new Date(START.getTime() + 15_000);
    expect(result.lock.heartbeat()).toBe(true);
    expect(readLock(path)?.heartbeat_at).toBe(now.toISOString());

    writeExisting({ pid: 300, started_at: now.toISOString() });
    expect(result.lock.heartbeat()).toBe(false);
    result.lock.release();
    expect(readLock(path)?.pid).toBe(300);
  });

  it('removes the lock on release, once', () => {
    const result = acquireLock(options());
    if (!result.acquired) throw new Error('expected the lock');
    result.lock.release();
    result.lock.release();
    expect(existsSync(path)).toBe(false);
    expect(result.lock.heartbeat()).toBe(false);
    expect(acquireLock(options()).acquired).toBe(true);
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('releases on %s and exits with %i', (signal, code) => {
    const emitter = new EventEmitter();
    const exit = vi.fn();
    const exitHooks: ExitHooks = {
      once: (event, listener) => emitter.once(event, listener),
      removeListener: (event, listener) => emitter.removeListener(event, listener),
      exit,
    };
    expect(acquireLock(options({ exitHooks })).acquired).toBe(true);
    emitter.emit(signal);
    expect(existsSync(path)).toBe(false);
    expect(exit).toHaveBeenCalledWith(code);
    expect(emitter.listenerCount('exit')).toBe(0);
  });

  it('releases on process exit', () => {
    const emitter = new EventEmitter();
    const exitHooks: ExitHooks = {
      once: (event, listener) => emitter.once(event, listener),
      removeListener: (event, listener) => emitter.removeListener(event, listener),
      exit: vi.fn(),
    };
    acquireLock(options({ exitHooks }));
    emitter.emit('exit');
    expect(existsSync(path)).toBe(false);
  });
});

describe('isPidAliveOnThisHost', () => {
  it('sees this process and not an impossible pid', () => {
    expect(isPidAliveOnThisHost(process.pid)).toBe(true);
    expect(isPidAliveOnThisHost(2 ** 22 + 12345)).toBe(false);
  });
});
