import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import type { ApiChange } from './compare.js';
import { hasFlag } from './flags.js';

/**
 * The second, precise pass over the `changed` entries of a text diff: asks the TypeScript checker
 * whether code written against the old API still compiles against the new one.
 *
 * One program per call: a generated probe file imports `* as B` from the before entry and `* as A`
 * from the after entry and holds one line per changed name:
 * - function / variable: `const _vN: typeof B.name = A.name;` Under `strict` this checks parameters
 *   contravariantly and return types covariantly. Assignability lets a function with fewer
 *   parameters stand in for one with more, but a caller passing the old extra arguments would no
 *   longer compile, so a lower maximum arity is breaking too.
 * - interface / type alias: assignable in both directions, because users both read and construct
 *   these types. A generic interface or alias (on either side) is not probed: it stays with the
 *   text rule, i.e. breaking, since instantiating its parameters with `any` would hide real changes.
 * - namespace: the text member rule (`namespaceChange` in `compare.ts`): compatible, and an
 *   extension, when every member present before is present after with an identical signature text;
 *   breaking when a member was removed or a member's signature changed, unless every changed
 *   member is also a top-level export (same name, same before/after text) the checker proved
 *   compatible: then the namespace is compatible too, `decidedBy: 'checker'`.
 * - class, enum, merged declarations, kind changes and names that are not identifiers:
 *   the text rule (breaking unless identical).
 * A probed name is compatible iff its line has no diagnostics. A compatible change is an extension
 * (feature evidence) only if it accepts more arguments or its type gained properties; one that only
 * loosens types (e.g. a required parameter made optional) is no evidence beyond the PR's label. If the probe itself does not build
 * (an entry is missing, an import does not resolve, a diagnostic lands on no name's line), every
 * probed name falls back to the text rule and records why.
 */

type ProbeMode = 'value' | 'type';

interface Probe {
  change: ApiChange;
  mode: ProbeMode;
  /** 0-based line of the probe statement for this name. */
  line: number;
}

export interface CheckInput {
  beforeDir: string;
  afterDir: string;
  /** Entry file, relative to each directory. */
  entry: string;
  changes: readonly ApiChange[];
}

const PROBE_OPTIONS: ts.CompilerOptions = {
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
};

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const VALUE_KINDS: ReadonlySet<string> = new Set(['function', 'variable']);
const TYPE_KINDS: ReadonlySet<string> = new Set(['interface', 'type']);
/** The two import lines come first. */
const FIRST_PROBE_LINE = 2;

/** Keeps the text decision for `change` and records why the checker did not decide it. */
export function decideByText(change: ApiChange, reason: string): ApiChange {
  return { ...change, extension: change.compatible && change.extension, decidedBy: 'text', reason };
}

function probeMode(change: ApiChange): ProbeMode | string {
  if (change.before.kind !== change.after.kind) {
    return `kind changed from ${change.before.kind} to ${change.after.kind}`;
  }
  if (!IDENTIFIER.test(change.name)) {
    return 'export name is not an identifier';
  }
  if (change.after.kind === 'namespace' && change.reason !== undefined) {
    return change.reason;
  }
  if (VALUE_KINDS.has(change.after.kind)) {
    return 'value';
  }
  return TYPE_KINDS.has(change.after.kind) ? 'type' : `${change.after.kind} changes are breaking unless identical`;
}

function statement(probe: Probe, index: number): string {
  const name = probe.change.name;
  if (probe.mode === 'value') {
    return `const _v${index}: typeof B.${name} = A.${name};`;
  }
  // Two initialized consts rather than `_b = _a; _a = _b;`: an assignment narrows a union-typed
  // variable, which would let the second direction pass when a union member was removed.
  return `declare const _a${index}: A.${name}; declare const _b${index}: B.${name}; const _ab${index}: B.${name} = _a${index}; const _ba${index}: A.${name} = _b${index};`;
}

function probeSource(beforeEntry: string, afterEntry: string, probes: readonly Probe[]): string {
  const imports = [`import * as B from ${JSON.stringify(beforeEntry)};`, `import * as A from ${JSON.stringify(afterEntry)};`];
  return [...imports, ...probes.map((probe, index) => statement(probe, index)), ''].join('\n');
}

function exportsOf(program: ts.Program, entry: string): Map<string, ts.Symbol> {
  const checker = program.getTypeChecker();
  const sourceFile = program.getSourceFile(entry);
  const moduleSymbol = sourceFile ? checker.getSymbolAtLocation(sourceFile) : undefined;
  const symbols = moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : [];
  return new Map(
    symbols.map((symbol) => [
      symbol.getName(),
      hasFlag(symbol.flags, ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol,
    ]),
  );
}

function isGeneric(symbol: ts.Symbol | undefined): boolean {
  return (symbol?.declarations ?? []).some(
    (declaration) =>
      (ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration)) &&
      (declaration.typeParameters?.length ?? 0) > 0,
  );
}

function isRestParameter(parameter: ts.Symbol): boolean {
  const declaration = parameter.valueDeclaration;
  return declaration !== undefined && ts.isParameter(declaration) && declaration.dotDotDotToken !== undefined;
}

/** The most arguments any call signature of the value accepts; a rest parameter accepts any number. */
function maxArity(checker: ts.TypeChecker, symbol: ts.Symbol | undefined): number {
  if (!symbol) {
    return 0;
  }
  const arities = checker
    .getTypeOfSymbol(symbol)
    .getCallSignatures()
    .map((signature) => {
      const parameters = signature.getParameters();
      return parameters.some(isRestParameter) ? Number.POSITIVE_INFINITY : parameters.length;
    });
  return Math.max(0, ...arities);
}

/** Whether the declared type after the change has a property the type before it lacked. */
function hasNewProperties(checker: ts.TypeChecker, before: ts.Symbol | undefined, after: ts.Symbol | undefined): boolean {
  if (!before || !after) {
    return false;
  }
  const names = (symbol: ts.Symbol): string[] =>
    checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol)).map((property) => property.getName());
  const known = new Set(names(before));
  return names(after).some((name) => !known.has(name));
}

function diagnosticText(diagnostic: ts.Diagnostic): string {
  return ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
}

interface ProbeOutcome {
  /** Diagnostic messages per probe line. */
  byLine: Map<number, string[]>;
  /** Set when the probe did not build; every probed name then falls back to the text rule. */
  failure?: string;
}

function runProbe(program: ts.Program, probePath: string, probes: readonly Probe[]): ProbeOutcome {
  const sourceFile = program.getSourceFile(probePath);
  if (!sourceFile) {
    return { byLine: new Map(), failure: 'probe file was not part of the program' };
  }
  const probeLines = new Set(probes.map((probe) => probe.line));
  const byLine = new Map<number, string[]>();
  const diagnostics = [...program.getSyntacticDiagnostics(sourceFile), ...program.getSemanticDiagnostics(sourceFile)];
  for (const diagnostic of diagnostics) {
    const line = diagnostic.start === undefined ? -1 : sourceFile.getLineAndCharacterOfPosition(diagnostic.start).line;
    if (!probeLines.has(line)) {
      return { byLine, failure: `probe did not build: ${diagnosticText(diagnostic)}` };
    }
    byLine.set(line, [...(byLine.get(line) ?? []), diagnosticText(diagnostic)]);
  }
  return { byLine };
}

function decide(program: ts.Program, entries: { before: string; after: string }, probes: readonly Probe[], outcome: ProbeOutcome): ApiChange[] {
  const checker = program.getTypeChecker();
  const beforeExports = exportsOf(program, entries.before);
  const afterExports = exportsOf(program, entries.after);
  return probes.map(({ change, mode, line }): ApiChange => {
    if (outcome.failure !== undefined) {
      return decideByText(change, outcome.failure);
    }
    const beforeSymbol = beforeExports.get(change.name);
    const afterSymbol = afterExports.get(change.name);
    if (mode === 'type' && (isGeneric(beforeSymbol) || isGeneric(afterSymbol))) {
      return decideByText(change, 'generic types are breaking unless identical');
    }
    const errors = outcome.byLine.get(line) ?? [];
    if (errors.length > 0) {
      return { ...change, compatible: false, extension: false, decidedBy: 'checker', reason: errors.join(' / ') };
    }
    if (mode === 'type') {
      const extension = hasNewProperties(checker, beforeSymbol, afterSymbol);
      return { ...change, compatible: true, extension, decidedBy: 'checker' };
    }
    const arity = { before: maxArity(checker, beforeSymbol), after: maxArity(checker, afterSymbol) };
    if (arity.after < arity.before) {
      return { ...change, compatible: false, extension: false, decidedBy: 'checker', reason: 'accepts fewer arguments than before' };
    }
    return { ...change, compatible: true, extension: arity.after > arity.before, decidedBy: 'checker' };
  });
}

/**
 * Re-decides `compatible` for each change with the type checker where it can (see the module
 * comment); the rest keep the text decision with `decidedBy: 'text'` and a reason. Order is kept.
 */
export function checkChanges(input: CheckInput): ApiChange[] {
  const paths = { before: resolve(input.beforeDir, input.entry), after: resolve(input.afterDir, input.entry) };
  const probes: Probe[] = [];
  const decided = new Map<ApiChange, ApiChange>();
  for (const change of input.changes) {
    const mode = probeMode(change);
    if (mode === 'value' || mode === 'type') {
      probes.push({ change, mode, line: FIRST_PROBE_LINE + probes.length });
    } else {
      decided.set(change, decideByText(change, mode));
    }
  }
  const missing = [paths.before, paths.after].find((path) => !existsSync(path));
  // Real paths, so the entries can be found in the program after module resolution follows symlinks.
  const probed = missing === undefined
    ? probeAll({ before: realpathSync(paths.before), after: realpathSync(paths.after) }, probes)
    : probes.map((probe) => decideByText(probe.change, `API entry missing: ${missing}`));
  probes.forEach((probe, index) => {
    const result = probed[index];
    if (result) {
      decided.set(probe.change, result);
    }
  });
  const results = input.changes.map((change) => decided.get(change) ?? change);
  return results.map((change) => namespaceByMembers(change, results) ?? change);
}

/**
 * A namespace whose members are the same symbols as top-level exports (`export * from './m'` next
 * to `export * as ns from './m'`) changes exactly when those exports do. When the only problem the
 * text rule found is changed members, and each changed member has a top-level change of the same
 * name with the same before/after signature text that the checker proved compatible, the namespace
 * is compatible too (an extension if it gained members). Removed members, or a changed member with
 * no such proof, keep the text decision. `undefined` when this does not apply.
 */
function namespaceByMembers(change: ApiChange, changes: readonly ApiChange[]): ApiChange | undefined {
  const { before, after } = change;
  if (change.compatible || before.kind !== 'namespace' || after.kind !== 'namespace' || !before.members || !after.members) {
    return undefined;
  }
  const afterMembers = new Map(after.members.map((member) => [member.name, member.signature]));
  if (before.members.some((member) => !afterMembers.has(member.name))) {
    return undefined;
  }
  const changed = before.members.filter((member) => afterMembers.get(member.name) !== member.signature);
  if (changed.length === 0) {
    return undefined;
  }
  const proven = changed.every((member) =>
    changes.some(
      (topLevel) =>
        topLevel.name === member.name &&
        topLevel.decidedBy === 'checker' &&
        topLevel.compatible &&
        topLevel.before.signature === member.signature &&
        topLevel.after.signature === afterMembers.get(member.name),
    ),
  );
  if (!proven) {
    return undefined;
  }
  const names = changed.map((member) => member.name).join(', ');
  return {
    ...change,
    compatible: true,
    extension: after.members.length > before.members.length,
    decidedBy: 'checker',
    reason: `namespace members ${names} proven compatible as top-level exports`,
  };
}

function probeAll(entries: { before: string; after: string }, probes: readonly Probe[]): ApiChange[] {
  if (probes.length === 0) {
    return [];
  }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ship-night-probe-')));
  try {
    const probePath = join(dir, 'probe.ts');
    writeFileSync(probePath, probeSource(entries.before, entries.after, probes));
    const program = ts.createProgram([probePath], PROBE_OPTIONS);
    return decide(program, entries, probes, runProbe(program, probePath, probes));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return probes.map((probe) => decideByText(probe.change, `type check failed: ${message}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
