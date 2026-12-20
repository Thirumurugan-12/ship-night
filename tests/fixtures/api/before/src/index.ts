export * from './query';
export { joinURL as joinUrl } from './join';

export function removedHelper(input: string): string {
  return input;
}

export function oldName(value: number): number {
  return value;
}

export function changedSignature(input: string): string {
  return input;
}

export function withOptional(url: string): string {
  return url;
}

export interface Options {
  trailingSlash: boolean;
}
