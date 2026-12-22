/**
 * ignore-row.ts — which finding the row of an Ignore or Unignore click is (/ignore, /unignore).
 *
 * A row carries the times its lint gave it. On the sequence clock those go stale with every edit
 * upstream, and working the finding's place on the tracks out from them against the document as it
 * is now stored the ignore for whatever sits at those times today. So the row is looked up among the
 * findings of the open document's lint, and the place stored is the one that finding was stamped
 * with. A row that is none of them is refused, as a silence row is (silence-row.ts). A track-clock
 * rule's times never move: such a row is its own place.
 */
import { spanClockOfRule } from "../lint/finding-span.js";
import { currentRule, identitySpeaker, type RuleName } from "../lint/rule-names.js";
import { probeOfRow, sameFinding, stamped, type FindingProbe, type RawSpans } from "./finding-id.js";
import type { IgnoreEntry } from "./ignores.js";

/** The row as the request carries it: as it was listed, with no place on the tracks. */
export type IgnoreRowRef = Pick<FindingProbe, "rule" | "speaker" | "s0" | "s1" | "run">;

const STALE = "that finding is not where this row says: the row is from before an edit that moved or changed it — reload the problems list and try again";

/** The place on the tracks of the finding the row lists. Throws when the lint has no such finding. */
export function placeOfRow(issues: readonly { rule: RuleName; data?: unknown }[], row: IgnoreRowRef): RawSpans | undefined {
  if (spanClockOfRule(row.rule) !== "seq") return undefined;
  for (const i of issues) {
    if (currentRule(i.rule) !== currentRule(row.rule)) continue;
    const { speaker, srcStart, srcEnd, runStart, runEnd, raw } = stamped(i);
    const listed = probeOfRow({ rule: i.rule, speaker, srcStart, srcEnd, runStart, runEnd, raw: undefined });
    if (listed && sameFinding(listed, row)) return raw;
  }
  throw new Error(STALE);
}

/** What /unignore takes back: a History row names a stored ignore by the times it was stored with,
 *  a panel row by where its finding is now. */
export function unignoreProbe(issues: Parameters<typeof placeOfRow>[0], stored: readonly IgnoreEntry[], row: IgnoreRowRef): FindingProbe {
  const named = stored.find((e) => currentRule(e.rule) === currentRule(row.rule) && identitySpeaker(e) === identitySpeaker(row) && e.s0 === row.s0 && e.s1 === row.s1);
  return named ?? { ...row, raw: placeOfRow(issues, row) };
}
