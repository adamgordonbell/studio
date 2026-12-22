/**
 * activity.ts — whether somebody is using the editor, judged by the requests.
 *
 * In: each request's path. Out: how long nobody has been there. Owns the time of the last request that
 * counts, and the last dozen for /status. Must not know what anyone does with it.
 */
/** The tab's background poll, and monitoring: neither means a person is there, and counting /status
 *  would let a status poller hold off the restart that waits for idle. */
const NOT_A_PERSON: ReadonlySet<string> = new Set(["/edit-state", "/status"]);
const IDLE_AFTER_MS = 5 * 60_000;
const KEPT = 12;

export interface Activity {
  /** A request came in. True: it counts, and is the first after a long idle. */
  note(path: string): boolean;
  lastAt(): number;
  idleMs(): number;
  /** Nobody has been there for five minutes: background work that serves a viewer can rest. */
  idle(): boolean;
  /** The last requests that counted, oldest first. A forgotten tab or a probe that keeps a server awake
   *  shows here and nowhere else. */
  recent(): { path: string; at: number }[];
}

export function activity(now: () => number = Date.now): Activity {
  let last = now();
  let recent: { path: string; at: number }[] = [];
  const idle = () => now() - last >= IDLE_AFTER_MS;
  return {
    note: (path) => {
      if (NOT_A_PERSON.has(path)) return false;
      const woke = idle();
      last = now();
      recent = [...recent.slice(1 - KEPT), { path, at: last }];
      return woke;
    },
    lastAt: () => last,
    idleMs: () => now() - last,
    idle,
    recent: () => recent,
  };
}
