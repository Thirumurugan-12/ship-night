export const QUERY_SEPARATOR = '&';

export function parseQuery(query: string): Record<string, string> {
  return Object.fromEntries(query.split(QUERY_SEPARATOR).map((pair) => pair.split('=') as [string, string]));
}
