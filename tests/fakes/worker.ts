import type { CodeResult, CodeTask, CodeWorker } from '../../src/agents/code-worker.js';

export type WorkerStep = (task: CodeTask) => Partial<CodeResult> | void | Promise<Partial<CodeResult> | void>;

/** A stand-in for Tirion that plays one step per call and remembers every task it was given. */
export class ScriptedWorker implements CodeWorker {
  readonly tasks: CodeTask[] = [];
  private readonly steps: WorkerStep[];

  constructor(...steps: WorkerStep[]) {
    this.steps = steps;
  }

  async run(task: CodeTask): Promise<CodeResult> {
    this.tasks.push(task);
    const step = this.steps[this.tasks.length - 1];
    if (!step) {
      throw new Error(`Worker called ${this.tasks.length} times, scripted for ${this.steps.length}`);
    }
    const result = await step(task);
    return { ok: true, sessionId: `session-${this.tasks.length}`, summary: 'done', changedFiles: [], ...result };
  }
}
