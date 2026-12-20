import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gitBin } from '../../src/system/executables.js';

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync(gitBin(), args, { cwd, env: { ...process.env, ...IDENTITY }, encoding: 'utf8' }).trim();
}

export interface UpstreamRepo {
  root: string;
  dir: string;
  /** Writes the files and commits them; returns the commit sha. */
  commit(message: string, files: Record<string, string>): string;
}

/** A fresh repository on `main` inside a new temp directory. */
export function createUpstream(prefix = 'ship-night-git-'): UpstreamRepo {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dir = join(root, 'upstream');
  mkdirSync(dir);
  git(dir, 'init', '--quiet', '--initial-branch=main');
  return {
    root,
    dir,
    commit(message, files) {
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
      }
      git(dir, 'add', '--all');
      git(dir, 'commit', '--quiet', '-m', message);
      return git(dir, 'rev-parse', 'HEAD');
    },
  };
}
