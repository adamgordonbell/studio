/**
 * lib/episode/rollup-version.ts — which roll-up rule wrote a project's sequence text, and has
 * anything rewritten it by another rule since? Answered from the project's own commit log, as
 * lib/episode/stage.ts answers a composition's stage; nothing is stored on this machine.
 *
 * Our roll-up rule has a version (ROLLUP_VERSION, lib/resolve-formatted-words.ts). A project's
 * text moves to a version only by a deliberate full rebuild, `descript edit adopt-rollup`,
 * whose commit note carries the op `rollup-<version>` (lib/commit-note.ts). The latest such note
 * on main is the version; a project with none was last written under rule 1 (the app's own,
 * which every earlier tool also used).
 *
 * After the adopting commit the text can still be rewritten by the old rule: any track edit
 * made in the Descript app re-rolls the whole sequence text by the app's rule
 * (docs/document-format.md "What makes the app rewrite the sequence text"), and a server merge
 * can fold in an app branch. So the reader also says whether an app or server commit changed
 * the tracks or the sequence since: `yes`, `no`, or `unknown` when the log could not be read
 * through (incomplete, or not replayed, so `touched` is missing) or a commit that changed them
 * says nothing of who made it. Our own commits (lib/transport/history.ts classifyCommit "cli")
 * do not count: every roll-up we write is under the current rule.
 *
 * The return gate (lib/episode/return-gate.ts) reads it through `returnLogState`, which adds
 * the question it asks first: has an app or server commit changed the tracks or the sequence
 * since OUR last commit? A commit whose note carries `return-gate` (the gate's own reset, words
 * then breaks to ours) also starts the window of `appTouchedTracksOrSequenceSince`: after it the
 * text is ours again, as after an adopting commit.
 *
 * What a commit changed is read from `touched` when the log was replayed (fetchStageLog), else
 * from the top-level keys of its own delta, which needs no replay (fetchCommitLog is enough).
 */

import { parseCommitNote } from "../commit-note.js";
import { classifyCommit, type LogCommit } from "../transport/history.js";
import { decodeDelta } from "../transport/validate-project-lib.js";

/** The commit-note op of the return gate's own reset (lib/episode/return-gate.ts). */
export const RETURN_GATE_OP = "return-gate";

/** The commit-note op of the full rebuild that adopts roll-up rule `v`. */
export const rollupNoteOp = (v: number): string => `rollup-${v}`;

/** Top-level sections of the document whose change can rewrite a sequence's text or its
 *  tracks: the track scenes, the transcripts (per track and combined), the media library (a
 *  recording's words, the combined ref's alignment), and "*" (the whole document replaced). */
export const TRACK_OR_SEQUENCE = ["sequenceScenes", "transcripts", "mediaLibrary", "*"];

export interface RollupState {
  /** the rule the sequence text was last written under by a full rebuild of ours (1: never adopted) */
  rollupVersion: number;
  /** the adopting commit's place in the log, when there is one */
  adoptedAt?: number;
  /** did a commit of the Descript app or the server change the tracks or the sequence after the
   *  adopting commit (after the log's start when nothing was adopted)? */
  appTouchedTracksOrSequenceSince: "yes" | "no" | "unknown";
}

/** The top-level sections a commit changed: `touched` when the log was replayed, else its own
 *  delta's keys ("*" for a whole-document delta); undefined when neither can be read. */
export function touchedSections(c: LogCommit): string[] | undefined {
  if (c.touched) return c.touched.sections;
  const raw = c.graph?.delta ?? c.delta;
  if (raw === undefined) return undefined;
  try {
    const d = decodeDelta(raw).delta;
    if (d === undefined) return [];
    if (Array.isArray(d)) return ["*"];
    return typeof d === "object" && d ? Object.keys(d).filter((k) => k !== "_t") : undefined;
  } catch {
    return undefined;
  }
}

type Touch = RollupState["appTouchedTracksOrSequenceSince"];

/** Did an app or server commit among `since` change the tracks or the sequence? */
function appTouched(since: LogCommit[], partial: boolean | undefined): Touch {
  if (partial) return "unknown";
  const secs = since.map(touchedSections);
  if (secs.some((x) => x === undefined)) return "unknown";
  const hit = since.filter((_, i) => secs[i]!.some((s) => TRACK_OR_SEQUENCE.includes(s))).map(classifyCommit);
  // a commit with nothing to say who made it (no message, no action) could be either
  return hit.some((src) => src === "app" || src === "server") ? "yes" : hit.includes("unknown") ? "unknown" : "no";
}

export function rollupState(commits: LogCommit[], opts?: { partial?: boolean }): RollupState {
  const main = commits.filter((c) => c.server?.main !== false);
  let version = 1;
  let adopted = -1;
  let baseline = -1;
  main.forEach((c, i) => {
    for (const op of parseCommitNote(c.edit?.message)?.ops ?? []) {
      const m = /^rollup-(\d+)$/.exec(op);
      if (m) { version = Number(m[1]); adopted = i; baseline = i; }
      // the gate's reset from the command line, or from the editor (whose notes read fst:<op>)
      if (op === RETURN_GATE_OP || op === `fst:${RETURN_GATE_OP}`) baseline = i;
    }
  });
  const touched = appTouched(main.slice(baseline + 1), opts?.partial);
  return { rollupVersion: version, ...(adopted >= 0 ? { adoptedAt: main[adopted].server?.index ?? adopted } : {}), appTouchedTracksOrSequenceSince: touched };
}

/** What the return gate reads from the log (lib/episode/return-gate.ts). */
export interface ReturnLogState extends RollupState {
  /** did an app or server commit change the tracks or the sequence after our own last commit
   *  (after the log's start when we have none)? */
  appTouchedSinceOurLast: Touch;
}

export function returnLogState(commits: LogCommit[], opts?: { partial?: boolean }): ReturnLogState {
  const main = commits.filter((c) => c.server?.main !== false);
  let last = -1;
  main.forEach((c, i) => { if (classifyCommit(c) === "cli") last = i; });
  return { ...rollupState(commits, opts), appTouchedSinceOurLast: appTouched(main.slice(last + 1), opts?.partial) };
}

/** One line for a report. */
export function describeRollupState(s: RollupState, current: number): string {
  const rule = s.rollupVersion === current ? `the current roll-up rule (${current})` : `roll-up rule ${s.rollupVersion} (current: ${current}; \`descript edit adopt-rollup\` moves it)`;
  const since = s.appTouchedTracksOrSequenceSince === "yes" ? "; the Descript app or the server has changed tracks or the sequence since, so its text may be the app's again"
    : s.appTouchedTracksOrSequenceSince === "unknown" ? "; whether the app has rewritten it since cannot be told (the commit log could not be read through)" : "";
  return `Sequence text written under ${rule}${since}.`;
}
