/**
 * lib/episode/stage.ts — may a composition still be rebuilt from its draft, and what would
 * that lose? Answered from the project's own commit log; nothing is stored on this machine.
 *
 * A composition starts DRAFT-LED: `build` makes it from the draft, and the passes that follow
 * (silence trim, filler removal) can be run again on a fresh build. Rebuilding is then safe.
 * It becomes FROZEN (docs/comp-roundtrip.md's word) the moment it holds work a rebuild cannot
 * reproduce: a cut made by ear in FST, an `edit-comp`, a `comp-push`, an edit in the Descript
 * app. From then on the composition is the source, edits are made in place, and the draft
 * follows it (`descript pull`).
 *
 * Two things are read from each commit since the composition's last `build`:
 *
 *   which composition it changed   from the commit's own change (`touched`, worked out by
 *                                  lib/transport/history.ts → annotateTouched). True for the
 *                                  app's commits as much as ours, and nobody has to remember
 *                                  to say it.
 *   what made it                   from its message, when it is one of ours (lib/commit-note.ts).
 *
 * A commit that did not change this composition is nothing to it: an edit to a track, a
 * transcript correction, another composition. A rebuild keeps all of that. One that did is:
 *
 *   kept        a sequence-level pass that only moved this composition's anchors along.
 *   repeatable  a pass on this composition that can simply be run again after a rebuild.
 *   blocking    anything else: a hand edit here (FST, edit-comp, apply), or a commit that is
 *               not ours (the Descript app, a server merge). A rebuild would lose it.
 *
 * No blocking commit → rebuildable, and `rerun` lists the passes to run again. Any blocking
 * commit → frozen, and `blocking` lists exactly what a rebuild would throw away. No build of
 * it in the log → unknown: treated as frozen, since nothing says a rebuild is safe. The same
 * when the log is incomplete or could not be replayed.
 *
 * What this deliberately does not do: look inside the composition. An earlier version hashed
 * the clips into data.toml; it missed gain, effects and anything done on a track, and it
 * needed every command wired in by hand. The log sees every commit, whoever made it.
 */

import { mainLine, PARTIAL_LOG, type LogView } from "../commit-log.js";
import { parseCommitNote } from "../commit-note.js";

/** The part of a commit this reads (the shape of lib/transport/history.ts's LogCommit). */
export interface StageCommit {
  edit?: { message?: string; actionType?: string };
  server?: { index?: number; main?: boolean; timestamp?: string };
  /** what the commit changed; absent when the log was not replayed */
  touched?: { comps: string[]; whole: string[]; sections: string[] };
}

/** Passes on the sequence. When one of these changes a composition at all, it is only to
 *  carry its anchors along: a rebuild keeps what they did. */
const KEPT = [
  "silence-fillers", // the command that was; the commits it made are still in episodes' logs
  "spread-crosstalk", "spread-tight-seam", "remove-continuers", "redact-bleeds", "apply-effects",
  "replace-sequence-transcript", "carry-transcript", "repair-timings", "restore-alignment", "rename-voices",
  // `lint --fix` adds it beside lint-fix when a fix re-merged stored sequence text (lib/fst/fix-ops.ts)
  "seq-rewrite",
  // `adopt-rollup`: a full rebuild of the sequence text under our current roll-up rule
  // (lib/episode/rollup-version.ts); a composition it changed only had its text re-cited
  "rollup-2",
  "rollup-3",
  // the resets to our roll-up (lib/sequence-words.ts, lib/sequence-breaks.ts), by hand or by the
  // return gate (lib/episode/return-gate.ts): a composition they changed only had its text re-cited
  "reset-sequence-words", "reset-sequence-breaks", "return-gate", "fst:return-gate",
  // audio ↔ video: stamps dimensions and picture layers, changes no clip; build fills the layers itself
  "set-video",
  "fst:spread", "fst:redact", "fst:silence-range", "fst:silence-fillers", "revert:sequence",
  // `apply` writes the draft onto the composition: afterwards the draft holds everything the
  // composition plays, so a rebuild from the draft loses nothing the apply did. (What was
  // done by hand BEFORE it still blocks, by its own commit.)
  "apply",
];
/** Passes on a composition that can be run again on a fresh build. */
const REPEATABLE = ["silence", "remove-fillers", "merge-contiguous", "resolve-slivers", "apply-strikes", "lint-fix", "markers", "beds", "add-narration"];

/** What makes or removes a whole composition brings or takes the layers that are its own. */
const WHOLE = ["build", "copy-composition", "delete-composition"];

const has = (list: string[], op: string) => list.includes(op);

export interface Blocker {
  /** the commit's place in the log, and when */
  index?: number;
  at?: string;
  /** what it was, as far as the log says */
  what: string;
}
export type Stage =
  | { state: "rebuildable"; builtAt: number; rerun: string[] }
  | { state: "frozen"; builtAt: number; rerun: string[]; blocking: Blocker[] }
  | { state: "unknown"; reason: string };

/** A commit whose changes are known: the log was replayed. */
type ReplayedCommit = StageCommit & Required<Pick<StageCommit, "touched">>;
const replayed = (c: StageCommit): c is ReplayedCommit => c.touched !== undefined;

export function compositionStage(log: LogView<StageCommit>, compName: string): Stage {
  // An incomplete log cannot show that nothing happened since the build.
  if (log.partial) return { state: "unknown", reason: PARTIAL_LOG };
  const main = mainLine(log.commits);
  if (!main.every(replayed)) return { state: "unknown", reason: "the project's commit log was not replayed" };
  const here = (c: ReplayedCommit) => c.touched.comps.includes(compName);
  let built = -1;
  main.forEach((c, i) => {
    if (!here(c)) return;
    if (parseCommitNote(c.edit?.message)?.ops.includes("build")) built = i;
    // A composition put under this name some other way (a copy of another one, a duplicate
    // made in the app) or removed is not the one that was built: its history starts over.
    else if (c.touched.whole.includes(compName)) built = -1;
  });
  if (built < 0) return { state: "unknown", reason: `the log has no build of "${compName}" as it is now` };
  const rerun: string[] = [];
  const blocking: Blocker[] = [];
  for (const c of main.slice(built + 1)) {
    const where = { index: c.server?.index, at: c.server?.timestamp };
    const n = parseCommitNote(c.edit?.message);
    if (!here(c)) {
      // Layers (music beds, a patched word) live beside the compositions, and a change to one
      // does not say whose it is. Ours to run again is fine; anything else may be this one's.
      if (c.touched.sections.includes("pinScenes") && !n?.ops.every((op) => has(KEPT, op) || has(REPEATABLE, op) || has(WHOLE, op))) {
        blocking.push({ ...where, what: n ? `\`${n.ops.join(", ")}\` (layers)` : "a change to layers in the Descript app" });
      }
      continue;
    }
    if (!n) {
      const action = c.edit?.actionType;
      blocking.push({ ...where, what: action ? `an edit in the Descript app (${c.edit?.message ?? action})` : c.edit?.message ? `a commit these tools did not make (${JSON.stringify(c.edit.message)})` : "a commit with no message" });
      continue;
    }
    for (const op of n.ops) {
      if (has(KEPT, op)) continue;
      if (has(REPEATABLE, op)) {
        if (!rerun.includes(op)) rerun.push(op);
        continue;
      }
      blocking.push({ ...where, what: op.startsWith("fst:") ? `an FST edit (${op.slice(4)})` : `\`${op}\`` });
    }
  }
  return blocking.length ? { state: "frozen", builtAt: built, rerun, blocking } : { state: "rebuildable", builtAt: built, rerun };
}

/** One line for a report. */
export function describeStage(compName: string, s: Stage): string {
  if (s.state === "unknown") return `"${compName}": frozen as far as anyone can tell: ${s.reason}. Edit it in place; \`build --replace\` needs --discard-comp-edits.`;
  if (s.state === "rebuildable") return `"${compName}": draft-led. A rebuild is safe${s.rerun.length ? `; run again after it: ${s.rerun.join(", ")}` : ""}.`;
  return `"${compName}": frozen. A rebuild would lose ${s.blocking.length} edit(s) made since it was built (${[...new Set(s.blocking.map((b) => b.what))].slice(0, 4).join("; ")}${new Set(s.blocking.map((b) => b.what)).size > 4 ? "; …" : ""}). Edit it in place.`;
}
