import { join } from 'node:path';
import { writeJsonAtomic } from '../fs/atomic.js';

/** Where an agent's handoff files go: `runs/<runId>/`. */
export interface RunContext {
  runsDir: string;
  runId: string;
}

export type ArtifactName = 'plan.json' | 'draft.json' | 'pr.json' | 'proof.json' | 'ship.json';

export function artifactPath(run: RunContext, name: ArtifactName): string {
  return join(run.runsDir, run.runId, name);
}

/** Writes the artifact atomically and returns its path. */
export function writeArtifact(run: RunContext, name: ArtifactName, data: unknown): string {
  const path = artifactPath(run, name);
  writeJsonAtomic(path, data);
  return path;
}
