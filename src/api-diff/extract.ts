import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { hasFlag } from './flags.js';

export type ApiKind = 'function' | 'class' | 'interface' | 'type' | 'enum' | 'variable' | 'namespace';

export interface ApiParameter {
  type: string;
  optional: boolean;
  rest: boolean;
}

export interface ApiCallSignature {
  typeParameters: string[];
  parameters: ApiParameter[];
  returnType: string;
}

/** One exported name of the public API. */
export interface ApiEntry {
  name: string;
  /** Every meaning of the name, e.g. `interface+variable` for a merged declaration. */
  kind: string;
  /** Normalized signature: parameter names are dropped, whitespace collapsed, file paths removed. */
  signature: string;
  /** The call signatures of a function, used to spot compatible extensions. */
  callSignatures: ApiCallSignature[];
  /**
   * The members of a namespace (kind exactly `namespace`, not circular), sorted as in `signature`,
   * so a change can be judged member by member: see `namespaceChange` in `compare.ts`.
   */
  members?: ApiNamespaceMember[];
}

export interface ApiNamespaceMember {
  name: string;
  /** The member's normalized signature, as for a top-level export. */
  signature: string;
}

export const DEFAULT_ENTRY = 'src/index.ts';

const FORMAT_FLAGS =
  ts.TypeFormatFlags.NoTruncation |
  ts.TypeFormatFlags.WriteArrayAsGenericType |
  ts.TypeFormatFlags.UseSingleQuotesForStringLiteralType;

const KIND_FLAGS: readonly [ts.SymbolFlags, ApiKind][] = [
  [ts.SymbolFlags.Function, 'function'],
  [ts.SymbolFlags.Class, 'class'],
  [ts.SymbolFlags.Interface, 'interface'],
  [ts.SymbolFlags.TypeAlias, 'type'],
  [ts.SymbolFlags.Enum, 'enum'],
  [ts.SymbolFlags.Variable, 'variable'],
  [ts.SymbolFlags.Module, 'namespace'],
];

/**
 * Collapses whitespace, drops `import("/abs/path").`, makes any remaining `import("/abs/path")` reference
 * machine-independent (see {@link stripImportPaths}) and rewrites unique-symbol keys such as
 * `__@name@123` (the id differs per program) to `[name]`, so the same type prints the same in any checkout.
 */
export function normalize(text: string): string {
  return stripImportPaths(text.replace(/import\("[^"]*"\)\./g, ''))
    .replace(/__@(\w+)@\d+/g, '[$1]')
    .replace(/\s+/g, ' ')
    .trim();
}

const IMPORT_OPEN = 'import("';

/**
 * Rewrites the absolute path in every `import("<path>")` reference, e.g. `typeof import("/tmp/x/src/path")`,
 * to the part from its last `src/` segment on (`src/path`), or to its last segment when it has no `src/`.
 * Each side of a diff is checked out in a different temp directory, so the absolute prefix never matches.
 * Plain string scanning, no regex, so there is no backtracking to worry about.
 */
function stripImportPaths(text: string): string {
  let result = '';
  let from = 0;
  for (;;) {
    const open = text.indexOf(IMPORT_OPEN, from);
    const start = open + IMPORT_OPEN.length;
    const close = open === -1 ? -1 : text.indexOf('"', start);
    if (close === -1) {
      return result + text.slice(from);
    }
    result += text.slice(from, start) + relativeModulePath(text.slice(start, close));
    from = close;
  }
}

function relativeModulePath(path: string): string {
  const slashed = path.replaceAll('\\', '/');
  const absolute = slashed.startsWith('/') || (slashed.length > 2 && slashed[1] === ':' && slashed[2] === '/');
  if (!absolute) {
    return path;
  }
  const src = slashed.lastIndexOf('/src/');
  return src === -1 ? slashed.slice(slashed.lastIndexOf('/') + 1) : slashed.slice(src + 1);
}

/**
 * The public API of `entry` inside `dir`: every exported name, resolved through `export *`
 * and named re-exports, sorted by name.
 */
export function extractApi(dir: string, entry: string = DEFAULT_ENTRY): ApiEntry[] {
  const entryPath = resolve(join(dir, entry));
  if (!existsSync(entryPath)) {
    throw new Error(`API entry file not found: ${entryPath}`);
  }
  const program = ts.createProgram([entryPath], {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  });
  const checker = program.getTypeChecker();
  const sourceFile = program.getSourceFile(entryPath);
  const moduleSymbol = sourceFile ? checker.getSymbolAtLocation(sourceFile) : undefined;
  if (!moduleSymbol) {
    return [];
  }
  return checker
    .getExportsOfModule(moduleSymbol)
    .map((exported) => describeExport(checker, exported, new Set()))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function resolveAlias(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
  return hasFlag(symbol.flags, ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol;
}

/** `seen` holds the namespaces being described, so a namespace that (re-)exports itself does not recurse forever. */
function describeExport(checker: ts.TypeChecker, exported: ts.Symbol, seen: ReadonlySet<ts.Symbol>): ApiEntry {
  const symbol = resolveAlias(checker, exported);
  const kinds = KIND_FLAGS.filter(([flag]) => hasFlag(symbol.flags, flag)).map(([, kind]) => kind);
  const callSignatures = kinds.includes('function') ? functionSignatures(checker, symbol) : [];
  const members = kinds.includes('namespace') ? namespaceMembers(checker, symbol, seen) : undefined;
  const parts = kinds.map((kind) =>
    kind === 'namespace' ? formatNamespace(members) : describeKind(checker, symbol, kind),
  );
  return {
    name: exported.getName(),
    kind: kinds.join('+') || 'unknown',
    signature: normalize(parts.join(' & ')),
    callSignatures,
    ...(members !== undefined && kinds.length === 1 ? { members } : {}),
  };
}

function describeKind(checker: ts.TypeChecker, symbol: ts.Symbol, kind: Exclude<ApiKind, 'namespace'>): string {
  switch (kind) {
    case 'function':
      return functionSignatures(checker, symbol).map(formatCallSignature).join(' & ');
    case 'class':
      return describeClass(checker, symbol);
    case 'interface':
      return describeObjectType(checker, checker.getDeclaredTypeOfSymbol(symbol));
    case 'type':
      return typeText(checker, checker.getDeclaredTypeOfSymbol(symbol), ts.TypeFormatFlags.InTypeAlias);
    case 'enum':
      return describeEnum(checker, symbol);
    case 'variable':
      return `${kind} ${typeText(checker, checker.getTypeOfSymbol(symbol))}`;
  }
}

/**
 * A namespace (`export * as ns from './m'`, `export namespace ns {}`) as its sorted members, each
 * `name: <signature>` described like a top-level export. `typeToString` would print
 * `typeof import("<absolute path>")`, which differs between any two checkouts. Any added, removed or
 * changed member changes the text. `undefined` for a namespace that (re-)exports itself.
 */
function namespaceMembers(checker: ts.TypeChecker, symbol: ts.Symbol, seen: ReadonlySet<ts.Symbol>): ApiNamespaceMember[] | undefined {
  if (seen.has(symbol)) {
    return undefined;
  }
  const inner = new Set(seen).add(symbol);
  return checker
    .getExportsOfModule(symbol)
    .map((member) => describeExport(checker, member, inner))
    .map((entry) => ({ name: entry.name, signature: entry.signature }))
    .sort((a, b) => memberText(a).localeCompare(memberText(b)));
}

const memberText = (member: ApiNamespaceMember): string => `${member.name}: ${member.signature}`;

function formatNamespace(members: readonly ApiNamespaceMember[] | undefined): string {
  return members === undefined ? 'namespace <circular>' : `namespace { ${members.map(memberText).join('; ')} }`;
}

function typeText(checker: ts.TypeChecker, type: ts.Type, extraFlags: ts.TypeFormatFlags = 0): string {
  return normalize(checker.typeToString(type, undefined, FORMAT_FLAGS | extraFlags));
}

function functionSignatures(checker: ts.TypeChecker, symbol: ts.Symbol): ApiCallSignature[] {
  return checker
    .getTypeOfSymbol(symbol)
    .getCallSignatures()
    .map((signature) => toCallSignature(checker, signature));
}

function toCallSignature(checker: ts.TypeChecker, signature: ts.Signature): ApiCallSignature {
  return {
    typeParameters: (signature.getTypeParameters() ?? []).map((parameter) => typeText(checker, parameter)),
    parameters: signature.getParameters().map((parameter) => toParameter(checker, parameter)),
    returnType: typeText(checker, signature.getReturnType()),
  };
}

function toParameter(checker: ts.TypeChecker, parameter: ts.Symbol): ApiParameter {
  const declaration = parameter.valueDeclaration;
  const isParameter = declaration !== undefined && ts.isParameter(declaration);
  return {
    type: typeText(checker, checker.getTypeOfSymbol(parameter)),
    optional: isParameter && (declaration.questionToken !== undefined || declaration.initializer !== undefined),
    rest: isParameter && declaration.dotDotDotToken !== undefined,
  };
}

export function formatCallSignature(signature: ApiCallSignature): string {
  const typeParameters = signature.typeParameters.length > 0 ? `<${signature.typeParameters.join(', ')}>` : '';
  const parameters = signature.parameters
    .map((parameter) => `${parameter.rest ? '...' : ''}${parameter.type}${parameter.optional ? '?' : ''}`)
    .join(', ');
  return `${typeParameters}(${parameters}) => ${signature.returnType}`;
}

/**
 * A stable printable name for a member. A unique-symbol key has an internal name `__@k@<id>` whose id
 * changes with every program, so a computed key prints as its source expression, e.g. `[k]`.
 */
function memberName(member: ts.Symbol): string {
  const declaration = member.valueDeclaration ?? member.declarations?.[0];
  const name = declaration ? ts.getNameOfDeclaration(declaration) : undefined;
  if (name && ts.isComputedPropertyName(name)) {
    return `[${normalize(name.expression.getText())}]`;
  }
  if (name && ts.isPrivateIdentifier(name)) {
    return name.text;
  }
  return normalize(ts.symbolName(member));
}

function formatMember(checker: ts.TypeChecker, member: ts.Symbol): string {
  const optional = hasFlag(member.flags, ts.SymbolFlags.Optional) ? '?' : '';
  return `${memberName(member)}${optional}: ${typeText(checker, checker.getTypeOfSymbol(member))}`;
}

function isPublicMember(member: ts.Symbol): boolean {
  const modifiers = member.valueDeclaration ? ts.getCombinedModifierFlags(member.valueDeclaration) : 0;
  const hidden = hasFlag(modifiers, ts.ModifierFlags.Private) || hasFlag(modifiers, ts.ModifierFlags.Protected);
  const name = memberName(member);
  return !hidden && !name.startsWith('#') && name !== 'prototype';
}

function describeMembers(checker: ts.TypeChecker, members: readonly ts.Symbol[]): string {
  return members
    .filter(isPublicMember)
    .map((member) => formatMember(checker, member))
    .sort((a, b) => a.localeCompare(b))
    .join('; ');
}

function describeObjectType(checker: ts.TypeChecker, type: ts.Type): string {
  const calls = type.getCallSignatures().map((signature) => formatCallSignature(toCallSignature(checker, signature)));
  const members = describeMembers(checker, type.getProperties());
  return `{ ${[...calls, members].filter(Boolean).join('; ')} }`;
}

function describeClass(checker: ts.TypeChecker, symbol: ts.Symbol): string {
  const constructorType = checker.getTypeOfSymbol(symbol);
  const constructors = constructorType
    .getConstructSignatures()
    .map((signature) => `new ${formatCallSignature(toCallSignature(checker, signature))}`);
  const statics = describeMembers(checker, constructorType.getProperties());
  const instance = describeMembers(checker, checker.getDeclaredTypeOfSymbol(symbol).getProperties());
  return `class { ${constructors.join('; ')} } static { ${statics} } instance { ${instance} }`;
}

function describeEnum(checker: ts.TypeChecker, symbol: ts.Symbol): string {
  const members = checker
    .getExportsOfModule(symbol)
    .map((member) => {
      const declaration = member.valueDeclaration;
      const value = declaration && ts.isEnumMember(declaration) ? checker.getConstantValue(declaration) : undefined;
      return `${memberName(member)} = ${JSON.stringify(value ?? null)}`;
    })
    .sort((a, b) => a.localeCompare(b));
  return `enum { ${members.join('; ')} }`;
}
