// client/audio-fill.ts — after the first play, bring the rest of the composition's audio into the browser.
//
// In: which pages the composition plays, and how to fetch one. Out: one fetch at a time, in the order they
// will be needed, and how far it is. Must not know: the audio element, the page, or where pages are kept.

/** One lane of one page: what a single request brings. */
export interface LanePage { ref: string; lane: number; page: number; key: string }

/** The composition's windows in the order they will be needed: from the one the head is in to the end, then
 *  from the start. `endOf` says where the window that starts at a time ends. */
export function windowsFrom(head: number, total: number, endOf: (c: number) => number): number[] {
  const starts: number[] = [];
  for (let c = 0; c < total; c = endOf(c)) starts.push(c);
  const at = Math.max(0, starts.filter((c) => c <= head).length - 1);
  return [...starts.slice(at), ...starts.slice(0, at)];
}

/** Each lane page once, at the first place it is needed. */
export const once = (pages: readonly LanePage[]): LanePage[] => [...new Map(pages.map((p) => [p.key, p])).values()];

export interface FillDeps {
  /** what the composition plays, the soonest needed first; asked again before every fetch, as edits change it */
  wanted(): readonly LanePage[];
  holds(key: string): boolean;
  /** Fetch and keep one. Rejects when the line failed. */
  fetch(p: LanePage): Promise<unknown>;
  /** a play is waiting for its own audio: stay off the line */
  busy(): boolean;
  show(done: number, of: number): void;
  wait(ms: number): Promise<void>;
  /** how many lane pages fit: past that a fill would put out its own */
  room: number;
}

const BUSY_MS = 250, DONE_MS = 5_000, RETRY_MS = 2_000, RETRY_MAX_MS = 30_000;

/** Runs for as long as the tab does, or until the browser will keep no more. */
export async function fill(d: FillDeps): Promise<void> {
  let failed = 0;
  for (;;) {
    const all = d.wanted(), next = all.slice(0, d.room).find((p) => !d.holds(p.key));
    d.show(all.filter((p) => d.holds(p.key)).length, all.length);
    if (!next) { await d.wait(DONE_MS); continue; }   // an edit can bring back a part that is not here
    if (d.busy()) { await d.wait(BUSY_MS); continue; }
    try {
      await d.fetch(next);
      failed = 0;
    } catch {
      await d.wait(Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** failed++));
      continue;
    }
    if (!d.holds(next.key)) return;   // it came and could not be kept: neither will the next
  }
}
