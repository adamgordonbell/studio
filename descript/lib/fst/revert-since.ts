/**
 * lib/fst/revert-since.ts — what the project's commit log says happened after a recorded edit
 * that makes undoing it wrong: a composition rebuilt, or built on top of it, or the sequence
 * text rewritten. `descript revert` (cli/revert.ts, whose header has the reasons) refuses on
 * these unless told to go ahead. A partial log cannot say that none of them happened: that is
 * refused too, as `build --replace` and the return gate do, and the same flags go past it.
 */

import { mainLine, PARTIAL_LOG, type LogView } from "../commit-log.js";
import { parseCommitNote } from "../commit-note.js";
import type { StageCommit } from "../episode/stage.js";
import type { ActionEntry } from "./resolved.js";
import { rewritesSince } from "./run-check.js";

/** The compositions a row was aimed at: its lanes say (a lane on a composition clip names it).
 *  A row with none edited the sequence or a track, which no rebuild replaces. */
export const compsOf = (e: Pick<ActionEntry, "applied">): string[] => [...new Set((e.applied ?? []).flatMap((l) => (l.comp ? [l.comp] : [])))];

export interface SinceFlags {
  /** --built-on-ok */
  builtOnOk: boolean;
  /** --past-rebuild */
  pastRebuild: boolean;
}

const when = (iso: string) => iso.slice(0, 16).replace("T", " ");

export interface RevertGuards {
  /** A run made at `from`: the sequence rewrites since (its undo is not exact past them), and
   *  why the whole run is refused, if it is (`short`: the same in a few words). */
  run(from: string): { rewrites: string[]; refused?: { short: string; why: string } };
  /** Why one row is refused, or null. */
  row(row: Pick<ActionEntry, "applied" | "at">): string | null;
}

export function revertGuards(log: LogView<StageCommit>, flags: SinceFlags): RevertGuards {
  // when each composition was last built
  const builtAt = new Map<string, string>();
  for (const c of mainLine(log.commits)) {
    if (parseCommitNote(c.edit?.message)?.ops.includes("build") && c.server?.timestamp) for (const name of c.touched?.whole ?? []) builtAt.set(name, c.server.timestamp);
  }
  return {
    run(from) {
      const { rewrites, cannotTell } = rewritesSince(log, from);
      if (flags.pastRebuild || (!rewrites.length && !cannotTell)) return { rewrites };
      if (!rewrites.length) {
        return {
          rewrites,
          refused: {
            short: "the commit log cannot say what happened since",
            why: `${PARTIAL_LOG}, so whether the sequence text was rewritten, or a composition built, since cannot be told. Pass --past-rebuild to undo anyway (with --built-on-ok as well for a fix on the sequence or a track)`,
          },
        };
      }
      return {
        rewrites,
        refused: {
          short: "sequence text rewritten since",
          why: `the sequence text was rewritten since (${rewrites.join(", ")}): the undo would not give the stored text back as it was. Pass --past-rebuild to undo anyway (the audio comes back; the text is merged as it is now)`,
        },
      };
    },
    row(row) {
      const rebuilt = compsOf(row).find((c) => (builtAt.get(c) ?? "") > row.at);
      if (rebuilt) return `"${rebuilt}" was rebuilt since (${when(builtAt.get(rebuilt)!)}): the clips this row changed are gone`;
      if (log.partial && compsOf(row).length > 0 && !flags.pastRebuild) return `${PARTIAL_LOG}, so whether ${compsOf(row).map((c) => `"${c}"`).join(", ")} was rebuilt since cannot be told. Pass --past-rebuild to undo anyway`;
      // A fix made under the compositions (a redacted bleed, a silenced backchannel) that a
      // composition was BUILT on afterwards: the build placed its cuts around the silence, and
      // undoing the fix brings the words back under those cuts, where they now play in full or
      // in part. That is a change to how the composition sounds, so it is asked for by name.
      if (compsOf(row).length === 0 && !flags.builtOnOk) {
        const since = [...builtAt].filter(([, t]) => t > row.at).map(([name, t]) => `"${name}" (${when(t)})`);
        if (since.length) return `built on since: ${since.join(", ")} was built after this fix, with its cuts placed around the silence. Undoing brings the words back under those cuts. Pass --built-on-ok to undo anyway, then rebuild (or listen to) that composition`;
        if (log.partial) return `${PARTIAL_LOG}, so whether a composition was built after this fix cannot be told. Pass --built-on-ok to undo anyway, then listen to the compositions`;
      }
      return null;
    },
  };
}
