import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomic } from '../fs/atomic.js';
import { isRecord, recordsField, stringField } from '../json.js';
import type { EffectTarget } from './effects.js';
import { idemKey } from './store.js';

/**
 * Deterministic fault injection for the pull-the-plug test: kill the crew with SIGKILL right after
 * a remote create succeeded and before the ledger records it, the window that `ensureEffect`'s
 * remote check exists for. A timed `kill -9` almost never lands there.
 *
 *   SHIP_NIGHT_FAULT_INJECTION=1 SHIP_NIGHT_CRASH_AFTER=merge,tag npm start
 *
 * Both variables are required: `SHIP_NIGHT_CRASH_AFTER` alone is ignored. Each effect key (repo,
 * version, effect type) crashes at most once: `state/crash-fired.json` is written before the kill,
 * so a restart with the same environment resumes instead of crashing again. Delete that file to
 * re-arm a key.
 */
export const FAULT_INJECTION_ENV = 'SHIP_NIGHT_FAULT_INJECTION';
export const CRASH_AFTER_ENV = 'SHIP_NIGHT_CRASH_AFTER';
export const CRASH_MARKER_FILE = 'crash-fired.json';

export interface FaultInjectionOptions {
  env: NodeJS.ProcessEnv;
  /** Directory of the marker file, usually `state`. */
  stateDir: string;
  /** Effect types that may be named; anything else is a configuration error (a typo never fires). */
  knownTypes?: readonly string[];
  /** Reports the crash; must write synchronously, since the kill follows at once. */
  announce: (message: string) => void;
  /** Ends the process; defaults to a real `kill -9` of itself. Tests inject a fake. */
  kill?: () => void;
  now?: () => Date;
}

export interface FaultInjector {
  /** The effect types that crash, as configured. */
  readonly crashAfter: readonly string[];
  /** Called after a remote create succeeded and before its ledger write. */
  afterRemoteCreate(target: EffectTarget, externalId: string): void;
}

interface FiredCrash {
  effectKey: string;
  effectType: string;
  repo: string;
  version: string;
  externalId: string;
  firedAt: string;
}

/** `merge, tag,,merge` -> `['merge', 'tag']`. */
export function parseCrashAfter(raw: string | undefined): string[] {
  const types = (raw ?? '')
    .split(',')
    .map((type) => type.trim())
    .filter((type) => type !== '');
  return [...new Set(types)];
}

/** True only for `SHIP_NIGHT_FAULT_INJECTION=1`; any other value leaves injection off. */
export function faultInjectionEnabled(env: NodeJS.ProcessEnv): boolean {
  return env[FAULT_INJECTION_ENV]?.trim() === '1';
}

function readFired(path: string): FiredCrash[] {
  if (!existsSync(path)) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`${path} is not valid JSON; delete it to re-arm fault injection`);
  }
  if (!isRecord(parsed)) {
    return [];
  }
  return recordsField(parsed, 'fired').map((entry) => ({
    effectKey: stringField(entry, 'effectKey') ?? '',
    effectType: stringField(entry, 'effectType') ?? '',
    repo: stringField(entry, 'repo') ?? '',
    version: stringField(entry, 'version') ?? '',
    externalId: stringField(entry, 'externalId') ?? '',
    firedAt: stringField(entry, 'firedAt') ?? '',
  }));
}

/** The type before any `:` qualifier, e.g. `sonar_nudge` for `sonar_nudge:2`. */
const baseType = (type: string): string => type.split(':', 1)[0] ?? type;

const killSelf = (): void => {
  process.kill(process.pid, 'SIGKILL');
};

/**
 * The injector configured by the environment, or null when fault injection is off (the default:
 * it needs `SHIP_NIGHT_FAULT_INJECTION=1` and at least one type in `SHIP_NIGHT_CRASH_AFTER`).
 */
export function createFaultInjector(options: FaultInjectionOptions): FaultInjector | null {
  const crashAfter = parseCrashAfter(options.env[CRASH_AFTER_ENV]);
  if (!faultInjectionEnabled(options.env) || crashAfter.length === 0) {
    return null;
  }
  const known = options.knownTypes;
  const unknown = known ? crashAfter.filter((type) => !known.includes(type)) : [];
  if (unknown.length > 0) {
    throw new Error(`${CRASH_AFTER_ENV} names unknown effect types: ${unknown.join(', ')} (known: ${known?.join(', ')})`);
  }
  const markerPath = join(options.stateDir, CRASH_MARKER_FILE);
  const kill = options.kill ?? killSelf;
  const now = options.now ?? (() => new Date());

  return {
    crashAfter,
    afterRemoteCreate(target, externalId) {
      if (!crashAfter.includes(target.type) && !crashAfter.includes(baseType(target.type))) {
        return;
      }
      const effectKey = idemKey(target.repo, target.version, target.type);
      const fired = readFired(markerPath);
      if (fired.some((crash) => crash.effectKey === effectKey)) {
        return;
      }
      const crash: FiredCrash = {
        effectKey,
        effectType: target.type,
        repo: target.repo,
        version: target.version,
        externalId,
        firedAt: now().toISOString(),
      };
      // The marker is on disk before the kill, so the restart does not crash on this key again.
      writeJsonAtomic(markerPath, { fired: [...fired, crash] });
      options.announce(`fault injection: SIGKILL after remote ${target.type}, before the ledger write`);
      kill();
    },
  };
}
