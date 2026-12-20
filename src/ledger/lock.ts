import {
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';

/** Contents of `runs/.lock`. */
export interface LockInfo {
  pid: number;
  host: string;
  started_at: string;
  heartbeat_at: string;
}

/** The parts of `process` the lock needs to release itself on exit and on signals. */
export interface ExitHooks {
  once(event: 'exit' | 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  removeListener(event: 'exit' | 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  exit(code: number): void;
}

export interface LockOptions {
  /** Usually `runs/.lock`. */
  path: string;
  pid?: number;
  host?: string;
  now?: () => Date;
  isPidAlive?: (pid: number) => boolean;
  heartbeatMs?: number;
  staleMs?: number;
  /** Called when a stale lock is taken over, so the caller can log it. */
  onTakeover?: (previous: LockInfo | null) => void;
  /** Where to hook exit/SIGINT/SIGTERM; `null` disables the hooks (tests). */
  exitHooks?: ExitHooks | null;
}

export interface LockHandle {
  readonly info: LockInfo;
  /** Rewrites heartbeat_at; returns false if the lock is no longer ours. */
  heartbeat(): boolean;
  /** Stops the heartbeat and removes the lock file if it is still ours. Idempotent. */
  release(): void;
}

export type AcquireResult =
  | { acquired: true; lock: LockHandle; takenOver: boolean }
  | { acquired: false; holder: LockInfo | null };

export const HEARTBEAT_MS = 15_000;
export const STALE_MS = 60_000;

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;

/** Signal 0 checks for existence; EPERM means the process exists but belongs to someone else. */
export function isPidAliveOnThisHost(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface ResolvedOptions {
  path: string;
  pid: number;
  host: string;
  now: () => Date;
  isPidAlive: (pid: number) => boolean;
  heartbeatMs: number;
  staleMs: number;
  onTakeover: (previous: LockInfo | null) => void;
  exitHooks: ExitHooks | null;
}

function resolveOptions(options: LockOptions): ResolvedOptions {
  return {
    path: options.path,
    pid: options.pid ?? process.pid,
    host: options.host ?? hostname(),
    now: options.now ?? (() => new Date()),
    isPidAlive: options.isPidAlive ?? isPidAliveOnThisHost,
    heartbeatMs: options.heartbeatMs ?? HEARTBEAT_MS,
    staleMs: options.staleMs ?? STALE_MS,
    onTakeover: options.onTakeover ?? (() => undefined),
    exitHooks: options.exitHooks === undefined ? process : options.exitHooks,
  };
}

function readLockFile(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

function parseLock(raw: string): LockInfo | null {
  try {
    const value: unknown = JSON.parse(raw);
    return isLockInfo(value) ? value : null;
  } catch {
    return null;
  }
}

function isLockInfo(value: unknown): value is LockInfo {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.pid === 'number' &&
    typeof candidate.host === 'string' &&
    typeof candidate.started_at === 'string' &&
    typeof candidate.heartbeat_at === 'string'
  );
}

/** Reads the current lock file, or null if there is none or it is unreadable. */
export function readLock(path: string): LockInfo | null {
  const raw = readLockFile(path);
  return raw === null ? null : parseLock(raw);
}

/**
 * Stale means: heartbeat older than `staleMs`, or the holder is on this host and its pid is
 * dead (or is our own pid, which can only be a leftover from an earlier life). A lock file that
 * cannot be parsed is judged by its modification time.
 */
function isStale(raw: string, options: ResolvedOptions): boolean {
  const info = parseLock(raw);
  const nowMs = options.now().getTime();
  if (!info) {
    return nowMs - statSync(options.path).mtimeMs > options.staleMs;
  }
  if (nowMs - Date.parse(info.heartbeat_at) > options.staleMs) {
    return true;
  }
  return info.host === options.host && (info.pid === options.pid || !options.isPidAlive(info.pid));
}

function tryCreate(path: string, info: LockInfo): boolean {
  try {
    const fd = openSync(path, 'wx');
    try {
      writeSync(fd, JSON.stringify(info));
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

/**
 * Moves a stale lock aside atomically. Returns false if someone else replaced it in the
 * meantime, in which case their fresh lock is put back untouched.
 */
function moveStaleLockAside(path: string, staleRaw: string, pid: number): boolean {
  const tombstone = `${path}.stale-${pid}-${Date.now()}`;
  try {
    renameSync(path, tombstone);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return true;
    }
    throw error;
  }
  const moved = readLockFile(tombstone);
  if (moved !== staleRaw) {
    restoreLock(tombstone, path);
    return false;
  }
  unlinkSync(tombstone);
  return true;
}

function restoreLock(tombstone: string, path: string): void {
  try {
    linkSync(tombstone, path);
  } catch {
    // Someone has already created a newer lock; theirs wins.
  }
  unlinkSync(tombstone);
}

export function acquireLock(options: LockOptions): AcquireResult {
  const resolved = resolveOptions(options);
  mkdirSync(dirname(resolved.path), { recursive: true });
  const stamp = resolved.now().toISOString();
  const info: LockInfo = { pid: resolved.pid, host: resolved.host, started_at: stamp, heartbeat_at: stamp };

  if (tryCreate(resolved.path, info)) {
    return { acquired: true, lock: holdLock(info, resolved), takenOver: false };
  }
  const existingRaw = readLockFile(resolved.path);
  if (existingRaw !== null && !isStale(existingRaw, resolved)) {
    return { acquired: false, holder: parseLock(existingRaw) };
  }
  if (existingRaw !== null && !moveStaleLockAside(resolved.path, existingRaw, resolved.pid)) {
    return { acquired: false, holder: readLock(resolved.path) };
  }
  if (!tryCreate(resolved.path, info)) {
    return { acquired: false, holder: readLock(resolved.path) };
  }
  resolved.onTakeover(existingRaw === null ? null : parseLock(existingRaw));
  return { acquired: true, lock: holdLock(info, resolved), takenOver: true };
}

function isSameHolder(current: LockInfo | null, ours: LockInfo): boolean {
  return (
    current !== null &&
    current.pid === ours.pid &&
    current.host === ours.host &&
    current.started_at === ours.started_at
  );
}

function holdLock(initial: LockInfo, options: ResolvedOptions): LockHandle {
  let info = initial;
  let released = false;

  const heartbeat = (): boolean => {
    if (released || !isSameHolder(readLock(options.path), info)) {
      return false;
    }
    info = { ...info, heartbeat_at: options.now().toISOString() };
    // Write beside the lock and rename over it, so a reader never sees half a file.
    const temporary = `${options.path}.${options.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(info));
    renameSync(temporary, options.path);
    return true;
  };

  const timer = setInterval(heartbeat, options.heartbeatMs);
  timer.unref();

  const signalHandlers = createSignalHandlers(() => release(), options.exitHooks);

  const release = (): void => {
    if (released) {
      return;
    }
    released = true;
    clearInterval(timer);
    signalHandlers.detach();
    if (isSameHolder(readLock(options.path), info)) {
      unlinkSync(options.path);
    }
  };

  return {
    get info() {
      return info;
    },
    heartbeat,
    release,
  };
}

function createSignalHandlers(release: () => void, hooks: ExitHooks | null): { detach: () => void } {
  if (!hooks) {
    return { detach: () => undefined };
  }
  const onExit = (): void => release();
  const onSigint = (): void => {
    release();
    hooks.exit(SIGNAL_EXIT_CODES.SIGINT);
  };
  const onSigterm = (): void => {
    release();
    hooks.exit(SIGNAL_EXIT_CODES.SIGTERM);
  };
  hooks.once('exit', onExit);
  hooks.once('SIGINT', onSigint);
  hooks.once('SIGTERM', onSigterm);
  return {
    detach: () => {
      hooks.removeListener('exit', onExit);
      hooks.removeListener('SIGINT', onSigint);
      hooks.removeListener('SIGTERM', onSigterm);
    },
  };
}
