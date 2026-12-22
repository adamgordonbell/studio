/**
 * head-watch.ts — whether the project still is, in Descript, what the editor holds.
 *
 * In: where the backend's head is, and where ours was left. Out: a call when someone else has moved it, and
 * the fact itself, which refuses every undo until the project is loaded again. Owns that fact and whether
 * the pages have been told. Must not know how a save is made or a page is told.
 */
import { shouldReportForeignHead } from "../../lib/fst/head-poll.js";

/** Our side, read before and after asking the backend. */
export interface KnownHead {
  /** which opening of a project this is: an answer that comes after a load is about the one before */
  opening: object;
  projectId: string;
  headRef: string;
  /** writes taken in and not answered, and edits applied and not saved: a head that moved may be theirs */
  inflight: number;
  pending: number;
}

export interface HeadWatch {
  /** Someone else has moved the head since the project was opened. */
  diverged(): boolean;
  poll(): Promise<void>;
  /** A page connected. It has been told nothing yet, so it is told of a divergence there is, or one is looked for. */
  newPage(): void;
  /** A save was refused because the head had moved: that is proof. */
  proven(): void;
  /** The project was loaded (again). */
  opened(): void;
}

export function headWatch(o: {
  known: () => KnownHead;
  live: (projectId: string) => Promise<string | undefined>;
  /** no use asking: nobody is there, or the session is unusable */
  resting: () => boolean;
  /** tell the pages */
  tell: () => void;
}): HeadWatch {
  let foreign = false;
  let told = false;
  const found = (): void => {
    foreign = true;
    told = true;
    o.tell();
  };
  const poll = async (): Promise<void> => {
    if (told) return;
    if (foreign) return found();
    if (o.resting()) return;
    // The answer is for the moment it was asked: a save of ours can land while it is on its way.
    const asked = o.known();
    let liveHeadRef: string | undefined;
    try {
      liveHeadRef = await o.live(asked.projectId);
    } catch {
      return; // a read that failed says nothing
    }
    const now = o.known();
    if (now.opening !== asked.opening) return;
    const moved = shouldReportForeignHead({
      liveHeadRef,
      knownHeadRef: now.headRef,
      knownHeadRefAtSend: asked.headRef,
      pendingPersistsAtSend: asked.pending,
      inflightWrites: now.inflight,
      pendingPersists: now.pending,
      alreadyReported: told,
    });
    if (!moved) return;
    console.warn(`   ⚠ project moved on the server (head ${liveHeadRef?.substring(0, 12)} != ours ${now.headRef.substring(0, 12)}) — telling clients to reload`);
    found();
  };
  return {
    diverged: () => foreign,
    poll,
    newPage: () => {
      told = false;
      void poll();
    },
    proven: () => {
      console.warn(`   ⚠ stale base on persist — project moved in Descript; telling clients to reload`);
      found();
    },
    opened: () => {
      foreign = false;
      told = false;
    },
  };
}
