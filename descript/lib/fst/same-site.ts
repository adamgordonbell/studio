/**
 * same-site.ts — is this write from the editor's own page (or from no page at all)?
 *
 * The server has no login: whoever can reach it can edit the open project. A browser will send a POST
 * to it from any page the user has open, and says where the page came from in `Origin`. So a write whose
 * `Origin` names another site is refused. A request with no `Origin` is no browser page: the command
 * line and the tests. Reads are not checked: a page on another site cannot read their answers.
 *
 * Pure. In: the method and two headers. Out: the reason to refuse, or null.
 */

const hostOf = (origin: string): string | null => {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return null; // "null" (a sandboxed page, a file) and anything unreadable
  }
};

/** `forwardedHost`: what a proxy in front says the page asked for, when it says. */
export function crossSiteRefusal(method: string | undefined, origin: string | undefined, host: string | undefined, forwardedHost?: string): string | null {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;
  if (origin === undefined) return null;
  const from = hostOf(origin);
  const here = [host, forwardedHost].filter((h): h is string => !!h).map((h) => h.toLowerCase());
  if (from !== null && here.includes(from)) return null;
  return `this write came from a page on ${from ?? "another site"}, not from the editor's own page: refused`;
}
