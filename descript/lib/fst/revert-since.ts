/**
 * lib/fst/revert-since.ts — what the project's commit log says happened after a recorded edit
 * that makes undoing it wrong: a composition rebuilt, or built on top of it, or the sequence
 * text rewritten. `descript revert` (cli/revert.ts, whose header has the reasons) refuses on
 * these unless told to go ahead. A partial log cannot say that none of them happened: that is
 * refused too, as `build --replace` and the return gate do, and the same flags go past it. A log
 * that is all there but could not be replayed can: a rewrite or a build says so in its message.
 * Only WHICH composition a build made is lost, so a build since is refused as one that may count.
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
  // when something was last built, by a log that cannot say what
  let builtSomeAt = "";
  for (const c of mainLine(log.commits)) {
    if (!parseCommitNote(c.edit?.message)?.ops.includes("build") || !c.server?.timestamp) continue;
    if (c.touched) for (const name of c.touched.whole) builtAt.set(name, c.server.timestamp);
    else builtSomeAt = c.server.timestamp;
  }
  /** Why the log cannot say that no composition was built after `at`, or null. */
  const blindSince = (at: string): string | null =>
    log.partial ? PARTIAL_LOG : builtSomeAt > at ? `a composition was built since (${when(builtSomeAt)}), and the project's commit log could not be replayed to say which` : null;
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
      if (rebuilt) return `"${rebuilt}" was rebuilt since (${when(builtAt.get(rebuilt) ?? "")}): the clips this row changed are gone`;
      const blind = blindSince(row.at);
      if (blind && compsOf(row).length > 0 && !flags.pastRebuild) return `${blind}, so whether ${compsOf(row).map((c) => `"${c}"`).join(", ")} was rebuilt since cannot be told. Pass --past-rebuild to undo anyway`;
      // A fix made under the compositions (a redacted bleed, a silenced backchannel) that a
      // composition was BUILT on afterwards: the build placed its cuts around the silence, and
      // undoing the fix brings the words back under those cuts, where they now play in full or
      // in part. That is a change to how the composition sounds, so it is asked for by name.
      if (compsOf(row).length === 0 && !flags.builtOnOk) {
        const since = [...builtAt].filter(([, t]) => t > row.at).map(([name, t]) => `"${name}" (${when(t)})`);
        if (since.length) return `built on since: ${since.join(", ")} was built after this fix, with its cuts placed around the silence. Undoing brings the words back under those cuts. Pass --built-on-ok to undo anyway, then rebuild (or listen to) that composition`;
        if (blind) return `${blind}, so whether a composition was built on this fix cannot be told. Pass --built-on-ok to undo anyway, then listen to the compositions`;
      }
      return null;
    },
  };
}
