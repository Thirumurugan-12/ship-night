/**
 * Absolute paths for the external programs Ship Night runs (git, gh), so nothing is ever looked up
 * through the inherited PATH. Each program comes from an explicit env override (GIT_BIN, GH_BIN),
 * which must be an absolute path, or else from the first of a fixed list of system directories that
 * holds it. Resolved once per process.
 *
 * Dependency-free on purpose: scripts/feeder.ts imports this file directly under Node's type stripping.
 */
import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

/** The only directories searched, in order. */
export const SYSTEM_BIN_DIRS: readonly string[] = ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', '/bin'];

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false;
    }
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The absolute path of `name`: `env[envVar]` when set (it must be an absolute path to an executable
 * file), else the first of `dirs` that holds an executable `name`. Throws when neither yields one.
 */
export function resolveExecutable(
  name: string,
  envVar: string,
  env: NodeJS.ProcessEnv = process.env,
  dirs: readonly string[] = SYSTEM_BIN_DIRS,
): string {
  const override = env[envVar]?.trim();
  if (override) {
    if (!isAbsolute(override)) {
      throw new Error(`${envVar} must be an absolute path, got "${override}"`);
    }
    if (!isExecutableFile(override)) {
      throw new Error(`${envVar}=${override} is not an executable file`);
    }
    return override;
  }
  for (const dir of dirs) {
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  throw new Error(`${name} not found in ${dirs.join(', ')}; set ${envVar} to its absolute path`);
}

const resolved = new Map<string, string>();

function cached(name: string, envVar: string): string {
  let path = resolved.get(name);
  if (path === undefined) {
    path = resolveExecutable(name, envVar);
    resolved.set(name, path);
  }
  return path;
}

/** The absolute path of git (GIT_BIN, or the system directories), resolved once. */
export const gitBin = (): string => cached('git', 'GIT_BIN');

/** The absolute path of the GitHub CLI (GH_BIN, or the system directories), resolved once. */
export const ghBin = (): string => cached('gh', 'GH_BIN');
