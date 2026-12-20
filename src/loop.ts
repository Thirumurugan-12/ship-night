import type { CycleResult } from './crew.js';
import type { Logger } from './log/logger.js';

export const HEARTBEAT_LOG_MS = 10 * 60_000;

export interface LoopOptions {
  logger: Logger;
  runCycle: () => Promise<CycleResult>;
  cycleMinutes: number;
  maxCycles?: number;
  runHours?: number;
  /** Becomes true when the process is asked to stop. */
  stopRequested: () => boolean;
  /** Waits `ms` or until a stop is requested. */
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
}

export type LoopEnd = 'max_cycles' | 'run_hours' | 'stopped';

export function describeCycle(result: CycleResult): string {
  switch (result.status) {
    case 'nothing':
      return `nothing to release (${result.reason})`;
    case 'shipped':
      return `v${result.version} shipped`;
    case 'refused':
      return `v${result.version} refused; see the morning brief`;
    case 'failed':
      return `${result.version ? `v${result.version} ` : ''}failed${result.step ? ` at ${result.step}` : ''}: ${result.error}; will resume next cycle`;
  }
}

/**
 * The crew's loop: run a cycle, sleep CYCLE_MINUTES, repeat until MAX_CYCLES, RUN_HOURS or a stop.
 * A cycle that throws is logged and the loop goes on; nothing here ends the process silently.
 */
export async function runLoop(options: LoopOptions): Promise<LoopEnd> {
  const now = options.now ?? Date.now;
  const deadline = options.runHours === undefined ? Infinity : now() + options.runHours * 3_600_000;
  const { logger } = options;
  for (let cycle = 1; ; cycle++) {
    if (options.stopRequested()) {
      return 'stopped';
    }
    if (cycle > 1 && now() >= deadline) {
      logger.log({ agent: 'system', message: `RUN_HOURS (${options.runHours}) reached, stopping` });
      return 'run_hours';
    }
    logger.log({ agent: 'system', message: `cycle ${cycle} started` });
    try {
      const result = await options.runCycle();
      logger.log({ agent: 'system', status: result.status, detail: result, message: `cycle ${cycle}: ${describeCycle(result)}` });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.log({ agent: 'system', status: 'failed', detail: { error: message }, message: `cycle ${cycle} crashed: ${message}; will resume next cycle` });
    }
    if (options.maxCycles !== undefined && cycle >= options.maxCycles) {
      logger.log({ agent: 'system', message: `MAX_CYCLES (${options.maxCycles}) reached, stopping` });
      return 'max_cycles';
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      logger.log({ agent: 'system', message: `RUN_HOURS (${options.runHours}) reached, stopping` });
      return 'run_hours';
    }
    const pause = Math.min(options.cycleMinutes * 60_000, remaining);
    logger.log({ agent: 'system', message: `sleeping ${Math.round(pause / 60_000)} min until the next cycle` });
    await options.sleep(pause);
  }
}
