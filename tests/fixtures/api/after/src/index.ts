export * from './query';
export { joinURL as joinUrl } from './join';

// removedHelper is gone; oldName was renamed to newName.
export function newName(value: number): number {
  return value;
}

export function changedSignature(input: string, strict: boolean): string {
  return strict ? input.trim() : input;
}

export function withOptional(url: string, base?: string): string {
  return base ? `${base}${url}` : url;
}

export interface Options {
  trailingSlash: boolean;
}

export function addedHelper(): boolean {
  return true;
}
