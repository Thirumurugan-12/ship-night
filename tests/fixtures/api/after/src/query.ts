export const QUERY_SEPARATOR = '&';

export function parseQuery(query: string): Record<string, string> {
  return Object.fromEntries(query.split(QUERY_SEPARATOR).map((pair) => pair.split('=') as [string, string]));
}

export function stringifyQuery(query: Record<string, string>): string {
  return Object.entries(query)
    .map(([key, value]) => `${key}=${value}`)
    .join(QUERY_SEPARATOR);
}
