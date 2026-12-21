/**
 * Rule: tau-suspect-sliver (suspicion; geometry, plus the word labels when there are some)
 *
 * A composition clip trimmed down until nothing is left in it — a few frames of
 * audio carrying no words at all. Residue, not an edit.
 *
 * WHERE THEY COME FROM. The fold's trim handles clamp rather than delete:
 * `TRIM_MIN = 0.03` (client/widgets/fold.ts) is "the smallest clip we let a trim
 * leave", so dragging a handle all the way across a clip does not remove the clip,
 * it parks it at the floor. The user's gesture said "delete this"; the UI answered
 * with a 30ms stub that is too small to marquee and had, until now, no way to
 * select. On one episode's draft1 that left 90 of them; the same project's untouched
 * `pre-edit-draft1` build has 2. They are made by editing, never by building.
 *
 * WORDLESS **AND** SHORT, not either alone. Both halves are load-bearing:
 *   - Short alone flags real speech clipped tight — "have." living inside 0.150s
 *     is a legitimate (if abrupt) clip, and if it sounds wrong that is
 *     tau-energy-cut's call, judged against audio, not this rule's.
 *   - Wordless alone flags every deliberate hold. draft1 carries 30 wordless
 *     clips over half a second: carried pauses, room tone, beats someone placed
 *     on purpose. Flagging those would make the rule noise.
 * The conjunction is what isolates "you meant to delete this and the UI wouldn't
 * let you". Empirically the two populations barely touch: below 0.35s there are
 * 89 wordless clips, between 0.35s and the cut there is 1, and then the next
 * wordless clip is at 0.5s.
 *
 * SUSPICION, and it must stay one. A tiny wordless clip CAN be deliberate — a
 * breath kept between phrases, a plosive tail held back from a seam. The runner
 * enforces that suspicions never auto-fix (`collectFixEdits`), which is exactly
 * the behaviour wanted here: `lint --fix` must never silently shorten a
 * composition. Removal is one click per finding, from the panel, by a human.
 *
 * REMOVAL IS A COMP-FORM DELETE-RANGE over the clip's own span. A range that
 * fully covers an audio tau turns into `replaceTau` with `newTaus: []`
 * (`buildCompRangeDeleteEdits`) — the tau goes away outright, no spacer is left,
 * and the composition shortens by the sliver. That is why the finding files both
 * `compTime` and `compTimeEnd`: the panel arms the span for audition and the
 * Remove button posts the same span straight to /edit/delete-range.
 *
 * PAUSE PIECES ARE NOT CONCERNS. The silence trim cuts the middle of each long silence, and
 * where the silence holds a sound it keeps (a breath, room noise over the threshold) the
 * kept stretch is a clip with no words between two cuts: a piece of the pause, harmless. A
 * wordless clip that passes all three tests in lib/pause-piece.ts (source runs forward from
 * the clip before into the clip after; the labels call it silence on every track; no track
 * word, cut or kept, in it) is filed with `pause: true` and sits in the panel's info tier
 * (lib/fst/tier.ts); a short one is still reported so resolve-slivers can absorb it. One
 * that fails a test is filed `pause: false` with the reason and is a "check" — and that now
 * includes wordless clips of SLIVER_MAX and longer, which are otherwise not reported (a
 * 60:11-type piece, the start of a cut word on one track, can be any length). Without labels
 * to judge by (none, short of the track, no project id) the rule does what it always did:
 * every short wordless clip, no verdict, nothing longer.
 *
 * COMPOSITIONS ONLY. Track-scene taus can be trimmed to slivers too (the source
 * lane has its own edge drag), but removing one renames nothing while
 * `combinedRef…alignmentSource` cites scene tau ids by hand, and the comp-form
 * delete path does not apply there. Same reasoning as tau-contiguous-split's
 * `sequenceOnly` split; here the rule simply does not look at scenes rather than
 * reporting findings nobody can act on.
 */

import { tauCompStarts } from "../../coordinate-clock.js";
import { asSeq } from "../../clock-types.js";
import { seqSpan, type SeqSpan } from "../finding-span.js";
import { defineRule, type Issue } from "../types.js";
import type { DescriptDocument, Tau } from "../../types.js";
import { pauseJudge, type PauseJudge } from "../../pause-piece.js";

/** Longest a wordless clip can be and still read as trim residue rather than a
 *  held beat. Matches `SLIVER_MAX` in client/widgets/fold.ts, which gates the
 *  fold's own "remove clip" button — one number, two surfaces, so a clip the
 *  lint flags is exactly a clip the fold offers to remove. */
export const SLIVER_MAX = 0.5;

const mss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

/** Rendered length of a tau on the composition clock (source duration ÷ speed). */
function renderedDuration(tau: Tau): number {
  const seg = tau.audioSegment;
  if (!seg) return 0;
  return (seg.duration ?? 0) / (seg.speed || 1);
}

/**
 * True when this tau's span holds no transcript text.
 *
 * `refresh-composition.ts` writes a tau's text from the alignment words its span
 * covers, and emits `"\n"` when that set is empty — so an all-whitespace text IS
 * the document's own record of "no words in here". Reading the stored text rather
 * than re-deriving from alignment keeps this test on the document alone (no audio,
 * no media refs to resolve) and agrees with what the fold displays. (Whether a
 * wordless clip is a pause piece is the separate, label-backed question below.)
 */
function isWordless(tau: Tau): boolean {
  return (tau.text?.string ?? "").trim() === "";
}

export type TauSuspectSliverPayload = {
  compName: string;
  compTime: number;
  compTimeEnd: number;
  tauId: string;
  durationS: number;
  muted: boolean;
  /** lib/pause-piece.ts's verdict: true = a piece of a pause (info), false = not (check, with
   *  `pauseWhy`). Absent when there was nothing to judge by (no labels). */
  pause?: boolean;
  pauseWhy?: string;
} & SeqSpan;

/**
 * The rule's findings. `judge` (made on first need, so a composition with no wordless clip
 * reads no labels) is the pause-piece verdict; without one, every short wordless clip is
 * reported with no verdict, as before there was one.
 */
export function computeSlivers(doc: DescriptDocument, judge?: () => PauseJudge | undefined): Issue<"tau-suspect-sliver">[] {
  const issues: Issue<"tau-suspect-sliver">[] = [];
  let made = false;
  let j: PauseJudge | undefined;
  const getJudge = () => {
    if (!made) {
      made = true;
      j = judge?.();
    }
    return j;
  };
  for (const comp of doc.compositions ?? []) {
    const name = comp.name ?? "?";
    const taus = comp.timeline?.superTau?.taus ?? [];
    const starts = tauCompStarts(taus); // comp time of each clip
    for (const [ti, tau] of taus.entries()) {
      const dur = renderedDuration(tau);
      const start = starts[ti];
      // Text-only taus (no audioSegment) are script clips, not trim residue.
      if (!tau.audioSegment?.mediaRefId) continue;
      if (!(dur > 0)) continue;
      if (!isWordless(tau)) continue;
      const long = dur >= SLIVER_MAX;
      if (long && !judge) continue;
      const verdict = getJudge()?.judge(taus, ti);
      // a long wordless clip is a held beat unless the labels say it is not a clean pause
      if (long && (!verdict || verdict.pause)) continue;
      const len = long ? `${dur.toFixed(2)}s` : `${(dur * 1000).toFixed(0)}ms`;
      const message = !verdict
        ? `${mss(start)}: ${len} clip with no words in composition "${name}" — trim residue; remove it (comp shortens) or keep it as a beat`
        : verdict.pause
          ? `${mss(start)}: ${len} piece of a pause in composition "${name}" — silence between cuts in source order; nothing to do`
          : `${mss(start)}: ${len} clip with no words in composition "${name}" — not a clean pause (${verdict.why}); listen`;
      issues.push({
        rule: "tau-suspect-sliver",
        severity: "warn",
        message,
        location: `composition "${name}" @ ${mss(start)}`,
        // Never auto-fixable: suspicion class, and removal shortens the composition.
        fixable: false,
        data: {
          compName: name,
          // compTime + compTimeEnd = the clip's exact span. compTimeEnd's presence is
          // what switches the panel from a point jump to an armed audition range, and
          // it is also the Remove button's delete-range payload.
          compTime: start,
          compTimeEnd: start + dur,
          // STABLE IDENTITY, in the tau's own ref clock. The panel keys a finding by
          // srcStart/srcEnd (probKey) and falls back to rule+message without them — and
          // this rule's message embeds an mm:ss comp time, which MOVES every time an
          // earlier clip is removed. Working down a list of removals would then change
          // each remaining row's identity underneath the cursor and the ignore store.
          // Source offsets don't move when the composition shortens, so they don't.
          ...seqSpan(asSeq(tau.audioSegment.offset), asSeq(tau.audioSegment.offset + (tau.audioSegment.duration ?? 0))), // the clip's own offsets
          tauId: tau.id,
          durationS: dur,
          muted: Boolean(tau.isBlocked),
          ...(verdict ? { pause: verdict.pause, ...(verdict.pause ? {} : { pauseWhy: verdict.why }) } : {}),
        },
      });
    }
  }
  return issues;
}

export const tauSuspectSliverRule = defineRule({
  name: "tau-suspect-sliver",
  description:
    "A composition clip under 0.5s carrying no words — what a fold trim leaves when you drag a handle all the way across and TRIM_MIN clamps instead of deleting. With word labels, a piece of a pause (source in order, silence on every track, no track word in it) is marked as such (info), and a wordless clip of any length that is not one is a check. Suspicion, never auto-fixed: a tiny wordless clip can be a deliberate breath. Remove it one at a time from the panel (comp shortens by the sliver).",
  class: "suspicion",
  needs: ["project", "clocks", "labels"],
  // `inp`, not destructured: the project (and with it the clocks) is resolved only when a
  // wordless clip asks for a verdict.
  check: (inp) =>
    computeSlivers(inp.doc, () => {
      try {
        return pauseJudge(inp.project, inp.clocks, (name) => {
          try {
            return inp.labels.forTrack(name);
          } catch {
            return null; // a document with no project id has no labels folder
          }
        });
      } catch {
        return undefined; // a project that does not resolve, or tracks with no clock: no verdict
      }
    }),
});
