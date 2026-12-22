/**
 * health.ts — whether an edit made now could be saved.
 *
 * In: the backend's word (its token) and the save check's. Out: the verdict every write is held to, and
 * a call when it flips. Owns the last verdict. Must not know what a write is.
 *
 * Descript's session token lives minutes and only the Descript app renews it. Refusing the edit at the
 * door beats applying it and undoing it when the save fails.
 */
import type { Health } from "../../lib/fst/routes.js";

/** What a reader is told while the save check does not run; `why` is the check's own error. */
export const noCheckText = (why: string): string =>
  `Every document is checked before it is saved, so that a bad one cannot lock the project in Descript. That check failed twice (${why}). Until it runs again nothing is saved and edits are refused. It is tried again every 30 s and on every edit; restarting the server starts it afresh.`;

export interface HealthWatch {
  /** The last verdict. */
  now(): Health;
  /** Ask again. */
  check(): void;
}

export function healthWatch(o: {
  backend: () => Health;
  /** why the save check does not run; null = it does */
  checkDown: () => string | null;
  /** called only when `ok` changes */
  onFlip: (h: Health) => void;
}): HealthWatch {
  let health: Health = { ok: true };
  return {
    now: () => health,
    check: () => {
      const was = health.ok;
      health = o.backend();
      const down = o.checkDown();
      if (health.ok && down !== null) health = { ok: false, reason: "the save check is not running", why: noCheckText(down) };
      if (health.ok !== was) o.onFlip(health);
    },
  };
}
