export function joinURL(base: string, ...segments: string[]): string {
  return [base, ...segments].join('/');
}

export function internalOnly(): void {}
