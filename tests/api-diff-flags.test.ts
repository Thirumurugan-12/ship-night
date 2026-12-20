import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { hasFlag } from '../src/api-diff/flags.js';

describe('hasFlag', () => {
  it('is true when the flag bit is set', () => {
    expect(hasFlag(ts.SymbolFlags.Alias | ts.SymbolFlags.Function, ts.SymbolFlags.Alias)).toBe(true);
  });

  it('is false when the flag bit is not set', () => {
    expect(hasFlag(ts.SymbolFlags.Function, ts.SymbolFlags.Alias)).toBe(false);
    expect(hasFlag(0, ts.ModifierFlags.Private)).toBe(false);
  });
});
