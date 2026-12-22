/**
 * lifecycle.ts — when this server process may stop, and why it should.
 *
 * In: that its code changed on disk, a request to restart, a signal; how many writes are in hand and when
 * none is left. Out: the exit, and what the pages are told. Owns the stale flag, the restart asked for and
 * the idle timer. Must not know how a write is applied or saved.
 *
 * A change to cli/ or lib/ takes effect only in a new process, and restarting on every save cut off
 * whoever was editing. So a change marks the process stale, says so in the log and on every page, and
 * waits: for `POST /restart`, or for nobody being there. An edit is answered before it is saved, so
 * every way out drains first, with no deadline: a slow save is waited for and said, never cut off.
 */
import type { StaleInfo } from "../../lib/fst/routes.js";
import type { Broadcast } from "./tabs.js";

const STALE_MAX_FILES = 8;
/** How long nobody must have been there before a stale server restarts by itself. */
const IDLE_MS = 3 * 60_000;
/** The same with no page open: nobody can be interrupted. */
const IDLE_NO_TABS_MS = 30_000;

export interface Lifecycle {
  /** What changed on disk since this process started; null = nothing. */
  stale(): StaleInfo | null;
  /** A source file of the server changed. */
  codeChanged(file: string): void;
  /** The server is up: from here a stale one restarts itself when idle. */
  serving(): void;
  /** Stop once every write is saved, so that the supervisor starts the new code. */
  restart(by: string): void;
  /** Stop once every write is saved. Asked a second time: at once, whatever is lost. */
  stop(reason: string): void;
  /** Stopping: new writes are refused, reads go on. */
  stopping(): boolean;
  restarting(): boolean;
}

export function lifecycle(o: {
  /** writes taken in and not answered yet */
  inflight: () => number;
  /** resolves when no write is applying, waiting to be saved or waiting for its answer */
  quiet: () => Promise<void>;
  idleMs: () => number;
  tabs: () => number;
  tell: Broadcast;
  exit: (code: number) => void;
}): Lifecycle {
  let stale: StaleInfo | null = null;
  let up = false;
  let stopping = false;
  let restarting = false;
  let timer: NodeJS.Timeout | null = null;

  const stop = (reason: string): void => {
    if (stopping) return o.exit(1);
    stopping = true;
    console.log(`\n   ${reason} — finishing background saves… (again to force quit)`);
    const t0 = Date.now();
    const nag = setInterval(() => {
      console.warn(`   still draining after ${Math.round((Date.now() - t0) / 1000)}s (${o.inflight()} write(s) in flight) — not exiting until they finish`);
    }, 10_000);
    nag.unref();
    void o.quiet().then(() => {
      clearInterval(nag);
      o.exit(0);
    });
  };
  const restart = (by: string): void => {
    if (restarting) return;
    restarting = true;
    o.tell("restarting", { by, inflight: o.inflight() });
    stop(`restart requested by ${by}`);
  };

  /** One timer while stale, set for when the idle time could next be up: requests do not touch it. */
  const arm = (ms: number): void => {
    timer = setTimeout(restartIfIdle, ms);
    timer.unref();
  };
  const restartIfIdle = (): void => {
    timer = null;
    if (stopping) return;
    const idle = o.idleMs();
    const target = o.tabs() === 0 ? IDLE_NO_TABS_MS : IDLE_MS;
    if (idle >= target && o.inflight() === 0) {
      console.log(`   stale code + idle ${Math.round(idle / 1000)}s (${o.tabs()} tab(s)) — applying pending restart`);
      restart("idle-auto");
    } else arm(Math.max(target - idle, 5_000));
  };
  const armIfStale = (): void => {
    if (up && stale !== null && timer === null) arm(1_000);
  };

  return {
    stale: () => stale,
    codeChanged: (file) => {
      if (stale === null) {
        console.warn(`\n   ⚠ SERVER CODE CHANGED (${file}) — this process is running STALE code.`);
        console.warn(`     Auto-applies after ~3 min of no FST activity (~30s if no tabs are connected),`);
        console.warn(`     or apply now with:  curl -X POST http://127.0.0.1:<port>/restart     (either way, never under an in-flight write)`);
      }
      const files = stale?.files ?? [];
      stale = { since: stale?.since ?? Date.now(), files: files.includes(file) || files.length >= STALE_MAX_FILES ? files : [...files, file] };
      o.tell("server-stale", stale);
      armIfStale();
    },
    serving: () => {
      up = true;
      armIfStale();
    },
    restart,
    stop,
    stopping: () => stopping,
    restarting: () => restarting,
  };
}
