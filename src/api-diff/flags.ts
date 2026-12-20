/** Whether `flags` (a TypeScript bit set such as `ts.SymbolFlags` or `ts.ModifierFlags`) has any bit of `flag` set. */
export function hasFlag(flags: number, flag: number): boolean {
  return (flags & flag) !== 0;
}
