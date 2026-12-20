import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SYSTEM_BIN_DIRS, gitBin, resolveExecutable } from '../../src/system/executables.js';

describe('resolveExecutable', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ship-night-bin-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function tool(dir: string, name: string, mode = 0o755): string {
    mkdirSync(join(root, dir), { recursive: true });
    const path = join(root, dir, name);
    writeFileSync(path, '#!/bin/sh\n');
    chmodSync(path, mode);
    return path;
  }

  it('searches only the fixed system directories', () => {
    expect(SYSTEM_BIN_DIRS).toEqual(['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', '/bin']);
  });

  it('takes the first directory that holds an executable of that name', () => {
    tool('b', 'tool', 0o644);
    const second = tool('c', 'tool');
    tool('d', 'tool');
    const dirs = ['a', 'b', 'c', 'd'].map((dir) => join(root, dir));
    expect(resolveExecutable('tool', 'TOOL_BIN', {}, dirs)).toBe(second);
  });

  it('ignores PATH entirely', () => {
    tool('onpath', 'tool');
    expect(() => resolveExecutable('tool', 'TOOL_BIN', { PATH: join(root, 'onpath') }, [join(root, 'none')])).toThrow(
      /tool not found .*set TOOL_BIN/,
    );
  });

  it('prefers an absolute override from the environment', () => {
    const custom = tool('custom', 'tool');
    tool('sys', 'tool');
    expect(resolveExecutable('tool', 'TOOL_BIN', { TOOL_BIN: ` ${custom} ` }, [join(root, 'sys')])).toBe(custom);
  });

  it('rejects a relative or non-executable override', () => {
    expect(() => resolveExecutable('tool', 'TOOL_BIN', { TOOL_BIN: 'tool' }, [])).toThrow(/must be an absolute path/);
    const plain = tool('plain', 'tool', 0o644);
    expect(() => resolveExecutable('tool', 'TOOL_BIN', { TOOL_BIN: plain }, [])).toThrow(/is not an executable file/);
    expect(() => resolveExecutable('tool', 'TOOL_BIN', { TOOL_BIN: join(root, 'plain') }, [])).toThrow(/is not an executable file/);
  });

  it('resolves git to the same absolute path every time', () => {
    const path = gitBin();
    expect(isAbsolute(path)).toBe(true);
    expect(gitBin()).toBe(path);
  });
});
