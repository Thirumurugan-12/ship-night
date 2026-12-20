import { levelRank, strongestLevel, type ChangeLevel } from '../classification.js';
import type { ApiCallSignature, ApiEntry, ApiParameter } from './extract.js';

export type ApiClassification = 'breaking' | 'feature' | 'none';

export interface ApiChange {
  name: string;
  before: ApiEntry;
  after: ApiEntry;
  /** Whether code written against `before` still compiles against `after`. */
  compatible: boolean;
  /**
   * A compatible change that gives callers something new (parameters, properties): a feature.
   * A compatible change that only loosens or tidies types is no evidence of a feature, so a
   * `fix:` that makes an option optional stays a fix.
   */
  extension: boolean;
  /**
   * How `compatible` was decided: `text` is the cheap signature-text rule (only appended optional
   * parameters are compatible), `checker` the TypeScript assignability probe in `check.ts`.
   */
  decidedBy: 'checker' | 'text';
  /** Why: the checker's diagnostics, or why the text rule had to decide. */
  reason?: string;
}

export interface ApiDiff {
  removed: ApiEntry[];
  added: ApiEntry[];
  changed: ApiChange[];
  classification: ApiClassification;
}

const byName = (entries: readonly ApiEntry[]): Map<string, ApiEntry> =>
  new Map(entries.map((entry) => [entry.name, entry]));

function sameParameter(left: ApiParameter, right: ApiParameter): boolean {
  return left.type === right.type && left.optional === right.optional && left.rest === right.rest;
}

function onlyAppendsOptionalParameters(before: ApiCallSignature, after: ApiCallSignature): boolean {
  const kept = after.parameters.slice(0, before.parameters.length);
  const appended = after.parameters.slice(before.parameters.length);
  return (
    before.returnType === after.returnType &&
    before.typeParameters.join() === after.typeParameters.join() &&
    appended.length > 0 &&
    kept.every((parameter, index) => {
      const original = before.parameters[index];
      return original !== undefined && sameParameter(parameter, original);
    }) &&
    appended.every((parameter) => parameter.optional || parameter.rest)
  );
}

/**
 * A changed signature is breaking unless it is a plain function (one signature, before and
 * after) that only gained optional parameters at the end.
 */
export function isCompatibleChange(before: ApiEntry, after: ApiEntry): boolean {
  const [beforeSignature] = before.callSignatures;
  const [afterSignature] = after.callSignatures;
  return (
    before.kind === 'function' &&
    after.kind === 'function' &&
    before.callSignatures.length === 1 &&
    after.callSignatures.length === 1 &&
    beforeSignature !== undefined &&
    afterSignature !== undefined &&
    onlyAppendsOptionalParameters(beforeSignature, afterSignature)
  );
}

function classify(removed: number, added: number, changed: readonly ApiChange[]): ApiClassification {
  if (removed > 0 || changed.some((change) => !change.compatible)) {
    return 'breaking';
  }
  return added > 0 || changed.some((change) => change.extension) ? 'feature' : 'none';
}

export function compareApi(before: readonly ApiEntry[], after: readonly ApiEntry[]): ApiDiff {
  const beforeByName = byName(before);
  const afterByName = byName(after);
  const removed = before.filter((entry) => !afterByName.has(entry.name));
  const added = after.filter((entry) => !beforeByName.has(entry.name));
  const changed = after.flatMap((entry): ApiChange[] => {
    const original = beforeByName.get(entry.name);
    if (!original || (original.kind === entry.kind && original.signature === entry.signature)) {
      return [];
    }
    const compatible = isCompatibleChange(original, entry);
    return [{ name: entry.name, before: original, after: entry, compatible, extension: compatible, decidedBy: 'text' }];
  });
  return { removed, added, changed, classification: classify(removed.length, added.length, changed) };
}

/** `diff` with its changed entries replaced (e.g. by the checker pass) and its classification redone. */
export function withChanges(diff: ApiDiff, changed: ApiChange[]): ApiDiff {
  return { ...diff, changed, classification: classify(diff.removed.length, diff.added.length, changed) };
}

const LABEL_PATTERN = /^(\w+)(?:\([^)]*\))?(!)?:/;

/** What the PR says about itself: its conventional-commit prefix, or BREAKING CHANGE in the body. */
export function labelLevel(title: string, body = ''): ChangeLevel {
  const match = LABEL_PATTERN.exec(title.trim());
  if (match?.[2] === '!' || /^BREAKING[ -]CHANGE:/m.test(body)) {
    return 'breaking';
  }
  const type = match?.[1]?.toLowerCase();
  if (type === 'feat') {
    return 'feature';
  }
  return type === 'fix' ? 'fix' : 'chore';
}

/** What the code says: an unchanged API cannot tell a fix from a chore, so it says `chore`. */
export function evidenceLevel(apiDiff: ApiDiff): ChangeLevel {
  return apiDiff.classification === 'none' ? 'chore' : apiDiff.classification;
}

export interface PrClassification {
  evidence: ChangeLevel;
  label: ChangeLevel;
  /** The stronger of evidence and label. */
  final: ChangeLevel;
  /** The code shows a bigger change than the label admits. */
  disagreement: boolean;
}

export function classifyPr(input: { title: string; body?: string; apiDiff: ApiDiff }): PrClassification {
  const evidence = evidenceLevel(input.apiDiff);
  const label = labelLevel(input.title, input.body);
  return {
    evidence,
    label,
    final: strongestLevel([evidence, label]),
    disagreement: levelRank(evidence) > levelRank(label),
  };
}
