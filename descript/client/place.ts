// client/place.ts — where the playhead was in each composition, kept in the browser, so a page that is loaded
// again opens there.
//
// In: the playhead's time. Out: the last one kept. Must not know: the page, or what moves the playhead.

const KEY = "fstPlace", MOST = 50;
type Places = Record<string, { t: number; at: number }>;
type Store = Pick<Storage, "getItem" | "setItem">;

const nameOf = (project: string, comp: string): string => project + "|" + comp;
function read(store: Store): Places {
  try { return (JSON.parse(store.getItem(KEY) ?? "{}") ?? {}) as Places; } catch { return {}; }
}

/** Where the playhead was, or null. A time past the end (the composition got shorter) is no place. */
export function lastPlace(store: Store, project: string, comp: string, total: number): number | null {
  const t = read(store)[nameOf(project, comp)]?.t;
  return typeof t === "number" && t > 0 && t < total ? t : null;
}

/** Keep it, with the MOST compositions seen last. A browser that keeps nothing is no error. */
export function keepPlace(store: Store, project: string, comp: string, t: number, now: number): void {
  const all = { ...read(store), [nameOf(project, comp)]: { t: Math.round(t * 100) / 100, at: now } };
  const last = Object.entries(all).sort(([, a], [, b]) => b.at - a.at).slice(0, MOST);
  try { store.setItem(KEY, JSON.stringify(Object.fromEntries(last))); } catch { /* full, or not allowed */ }
}
