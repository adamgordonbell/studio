/**
 * time-limit.ts — a limit on how long a command may run, which never stops it while it is saving.
 *
 *   in      the limit, and what to do when it is reached
 *   out     `saving`, which every save of the command goes through, and `done`
 *   owns    that `stop` is never called between a save's start and its end: a command killed there
 *           leaves nobody knowing whether the project was written, or a project written and no
 *           record of it. The limit passing meanwhile is said (`late`), and the save is let finish.
 */
export interface TimeLimit {
  /** Run a save. The limit reached during it stops the command, if it is still running, after it. */
  saving<T>(save: () => Promise<T>): Promise<T>;
  /** The command has nothing left to stop. */
  done(): void;
}

/** For a run with no limit: a test, or a command called by another. */
export const NO_LIMIT: TimeLimit = { saving: (save) => save(), done: () => {} };

export function timeLimit(ms: number, on: { stop: () => void; late: () => void }): TimeLimit {
  let inSave = false;
  let reached = false;
  const arm = (delay: number) => {
    const t = setTimeout(() => {
      if (!inSave) return on.stop();
      reached = true;
      on.late();
    }, delay);
    t.unref();
    return t;
  };
  let timer = arm(ms);
  return {
    async saving(save) {
      inSave = true;
      try {
        return await save();
      } finally {
        inSave = false;
        // a turn later: what the command writes down about its save comes straight after it
        if (reached) timer = arm(0);
      }
    },
    done: () => clearTimeout(timer),
  };
}
