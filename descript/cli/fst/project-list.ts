/**
 * project-list.ts — the picker's projects: the most recent ones, with the open project always among them.
 *
 * In: how to fetch the list, and which project is open. Out: the list to show now. Owns the last good
 * list and the one fetch in flight. Must not know the page, or the backend's other calls.
 */
export interface ListedProject {
  id: string;
  name: string;
}

export interface ProjectList {
  /** The list as last fetched, the open project first if the fetch did not have it. */
  items(): ListedProject[];
  /** Fetch it again, one fetch at a time and not twice in 3 s (`force`: whenever the last one was).
   *  Never rejects: a list that cannot be fetched leaves the one there is. */
  refresh(force?: boolean): Promise<void>;
  /** The name a project turned out to have when it was opened. */
  named(id: string, name: string): void;
}

const THROTTLE_MS = 3_000;

export function projectList(o: { fetch: () => Promise<ListedProject[]>; open: () => ListedProject; now?: () => number }): ProjectList {
  const now = o.now ?? Date.now;
  let list: ListedProject[] = [];
  let fetchedAt = -Infinity;
  let inflight: Promise<void> | null = null;
  const fetchList = async (): Promise<void> => {
    try {
      const fresh = await o.fetch();
      if (fresh.length > 0) list = fresh;
      fetchedAt = now();
    } catch {
      /* the list there is */
    }
  };
  return {
    items: () => {
      const open = o.open();
      if (!list.some((p) => p.id === open.id)) list = [open, ...list];
      return list;
    },
    refresh: (force = false) => {
      if (inflight) return inflight;
      if (!force && now() - fetchedAt < THROTTLE_MS) return Promise.resolve();
      inflight = fetchList().finally(() => {
        inflight = null;
      });
      return inflight;
    },
    named: (id, name) => {
      list = list.map((p) => (p.id === id ? { ...p, name } : p));
    },
  };
}
