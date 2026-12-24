/**
 * lib/episode/follow.ts — after an edit to a project, bring the episode's files back in step.
 *
 * Two programs, run one after the other, because the audio tools know nothing of these files:
 *
 *   descript sync   the sequence's words changed → the transcript, and every draft cut from it
 *   descript pull   what a composition plays changed → its draft
 *
 * `pull` is run only for compositions whose drafts were in step BEFORE the edit
 * (compositionsInStep, asked by the caller while it still holds the old document): for those,
 * whatever differs now came from this edit. A draft that already differed has edits of its
 * own waiting, and is left alone.
 */

import { advice } from "../command-line.js";
import { spawnSync } from "node:child_process";

/** What was carried, so that it is not owed any more. */
export interface Carried {
  synced: boolean;
  pulled: string[];
}

/** `quiet`: stdout is the receipt's, and the two commands print on stderr. */
export function followEpisode(dataToml: string, inStepBefore: string[], quiet = false): Carried {
  console.log(`\nEpisode files (descript sync, then descript pull; --no-sync skips)...`);
  const stdio: ("inherit" | number)[] = ["inherit", quiet ? 2 : "inherit", "inherit"];
  const carried: Carried = { synced: false, pulled: [] };
  const r = spawnSync("npx", ["tsx", "cli/sync-episode.ts", dataToml], { stdio });
  if (r.status !== 0) {
    console.warn(`   sync did not finish clean (exit ${r.status}): run ${advice("sync", dataToml)}, then ${advice("check", dataToml)}`);
    return carried;
  }
  carried.synced = true;
  for (const comp of inStepBefore) {
    const p = spawnSync("npx", ["tsx", "cli/pull-draft.ts", dataToml, "--composition", comp, "--after-edit", "--quiet-in-step"], { stdio });
    if (p.status !== 0) console.warn(`   pull "${comp}" did not finish clean (exit ${p.status}): run ${advice("check", dataToml)}`);
    else carried.pulled.push(comp);
  }
  return carried;
}
