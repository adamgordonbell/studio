/**
 * tabs.ts — the pages connected to /events, and sending them events.
 *
 * In: a connection, or an event of the /events contract (lib/fst/routes.ts SseEvents). Out: the event on
 * every connection. Owns the set of connections. Must not know what any event means.
 */
import { sseBroadcast, sseSend, type SseWritable } from "../sse.js";
import type { SseEvent, SseEvents } from "../../lib/fst/routes.js";

/** Tells every connected page of an event. */
export type Broadcast = <E extends SseEvent>(event: E, data: SseEvents[E]) => void;

export interface Tabs {
  count(): number;
  add(tab: SseWritable): void;
  drop(tab: SseWritable): void;
  /** One event to one tab. */
  send<E extends SseEvent>(tab: SseWritable, event: E, data: SseEvents[E]): void;
  broadcast: Broadcast;
  /** A comment to every tab: proxies cut a connection that says nothing for 30–60 s. */
  ping(): void;
}

export function tabs(): Tabs {
  const open = new Set<SseWritable>();
  return {
    count: () => open.size,
    add: (tab) => void open.add(tab),
    drop: (tab) => void open.delete(tab),
    send: (tab, event, data) => void sseSend(open, tab, event, data),
    broadcast: (event, data) => sseBroadcast(open, event, data),
    ping: () => {
      for (const tab of [...open]) {
        try {
          tab.write(": ping\n\n");
        } catch {
          open.delete(tab);
        }
      }
    },
  };
}
