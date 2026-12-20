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
 * Collapses whitespace, drops `import("/abs/path").` and rewrites unique-symbol keys such as
 * `__@name@123` (the id differs per program) to `[name]`, so the same type prints the same in any checkout.
 */
function normalize(text: string): string {
  return text
    .replace(/import\("[^"]*"\)\./g, '')
    .replace(/__@(\w+)@\d+/g, '[$1]')
    .replace(/\s+/g, ' ')
    .trim();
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
    .map((exported) => describeExport(checker, exported))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function resolveAlias(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
  return hasFlag(symbol.flags, ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol;
}

function describeExport(checker: ts.TypeChecker, exported: ts.Symbol): ApiEntry {
  const symbol = resolveAlias(checker, exported);
  const kinds = KIND_FLAGS.filter(([flag]) => hasFlag(symbol.flags, flag)).map(([, kind]) => kind);
  const callSignatures = kinds.includes('function') ? functionSignatures(checker, symbol) : [];
  const parts = kinds.map((kind) => describeKind(checker, symbol, kind));
  return {
    name: exported.getName(),
    kind: kinds.join('+') || 'unknown',
    signature: normalize(parts.join(' & ')),
    callSignatures,
  };
}

function describeKind(checker: ts.TypeChecker, symbol: ts.Symbol, kind: ApiKind): string {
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
    case 'namespace':
      return `${kind} ${typeText(checker, checker.getTypeOfSymbol(symbol))}`;
  }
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
