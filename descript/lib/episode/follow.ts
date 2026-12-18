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

import { spawnSync } from "node:child_process";
import path from "node:path";

export function followEpisode(dataToml: string, inStepBefore: string[]): void {
  console.log(`\nEpisode files (descript sync, then descript pull; --no-sync skips)...`);
  const r = spawnSync("npx", ["tsx", path.join("cli", "sync-episode.ts"), dataToml], { stdio: "inherit" });
  if (r.status !== 0) {
    console.warn(`   sync did not finish clean (exit ${r.status}): run \`descript sync\` and \`descript check\` on the episode`);
    return;
  }
  for (const comp of inStepBefore) {
    const p = spawnSync("npx", ["tsx", path.join("cli", "pull-draft.ts"), dataToml, "--composition", comp, "--after-edit", "--quiet-in-step"], { stdio: "inherit" });
    if (p.status !== 0) console.warn(`   pull "${comp}" did not finish clean (exit ${p.status}): run \`descript check\``);
  }
}
