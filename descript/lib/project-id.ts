/** The project id a typed word is or holds (a URL), or null. */
export function parseProjectId(input: string): string | null {
  if (/^[0-9a-f-]{36}$/.test(input)) return input;
  const match = input.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/);
  return match ? match[1] : null;
}
