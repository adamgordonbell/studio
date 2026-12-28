/**
 * Rule: comp-draft-missing (needs the composition's draft)
 *
 * A composition is built from a draft, and the draft is what the episode is meant to say.
 * This rule reads the composition's own transcript text against that draft and reports, in one
 * row, that the draft has words the composition no longer plays: how many, in how many places,
 * and the longest. One row and not one a place, because every cut made by hand is such a place
 * until the draft is pulled, and a list of them says nothing the editor's user did not just do.
 * The places are in its data, and `descript check` prints them.
 *
 * Why it exists: on a real episode (2026-12-04) a silence trim read loudness on the wrong clock and cut
 * 493 spoken words out of the middle of sentences, including the sign-off. Every audio rule
 * saw only its own symptom (loud cuts at the new seams); nothing compared the result to the
 * draft, which would have shown the damage the moment the trim ran. Run it after each step
 * that edits a composition: a step that removes draft words has gone wrong.
 *
 * What it does NOT report:
 *   - a difference that is only spelling ("cause" / "'cause", "bf" / "b f");
 *   - a place where only filler words are missing — removing those is what remove-fillers does;
 *   - words the composition has that the draft lacks (a spread brings overlapped words back;
 *     that is the draft falling behind, and is fixed by exporting the text back to the draft).
 *
 * A composition with no recorded draft (build/draft-registry.ts) is not checked. No fix():
 * the repair is restoring the audio, which is an edit, not a text change.
 */

import { wordKeys } from "../../word-key.js";
import { asComp } from "../../clock-types.js";
import { atComp, timeLabel } from "../finding-time.js";
import { defineRule, type Issue } from "../types.js";
import { compositionSubject } from "../subject.js";
import { isActiveAudioTau, playsFor } from "../../coordinate-clock.js";
import { diffWords } from "../../text/word-diff.js";
import { HESITATIONS } from "../../filler-detect.js";

/** One place where the draft has words the composition does not. */
export interface DraftPlace {
  /** where the missing words would play: the seam they were cut from, or thereabouts */
  compTime: number;
  /** the clip that follows the missing words */
  tauId: string | undefined;
  /** the draft's words that the composition does not have here */
  draftWords: string;
  wordCount: number;
  /** the draft either side, for finding the place */
  draftBefore: string;
  draftAfter: string;
  /** what the composition has in their place, when it has something else */
  compHas: string | undefined;
  /** all of it as a line, as `descript check` prints it */
  said: string;
}
export interface CompDraftMissingPayload {
  /** in the composition's order; none when the draft is not this composition's */
  places: DraftPlace[];
}

/** Past this share of the draft differing, the draft is not this composition's. */
const UNRELATED = 0.5;
const CONTEXT = 5; // words of draft shown either side

/** Words as compared: the one comparison rule (`lib/word-key.ts`). */
export function compareWords(text: string): string[] {
  return wordKeys(text);
}
const squash = (ws: string[]) => ws.join("").replace(/'/g, "");

const plural = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;
type Found = Omit<DraftPlace, "said">;
const shownWords = (p: Found): string => {
  const ws = p.draftWords.split(" ");
  return ws.length > 12 ? `${ws.slice(0, 6).join(" ")} … ${ws.slice(-4).join(" ")}` : p.draftWords;
};
function placeText(p: Found): string {
  const has = p.compHas?.split(" ") ?? [];
  return timeLabel(atComp(asComp(p.compTime))) +
    `: the draft has “${shownWords(p)}” here (${plural(p.wordCount, "word")}) and the composition does not — ` +
    `“…${p.draftBefore} [${shownWords(p)}] ${p.draftAfter}…”` +
    (has.length ? ` (composition has “${has.slice(0, 8).join(" ")}”)` : "");
}

export const compDraftMissingRule = defineRule({
  name: "comp-draft-missing",
  description:
    "Words the composition's draft has that the composition no longer plays — the draft is behind the edit (`descript pull` brings it up to date), or a step removed speech it should have kept. One row a composition. Compared on the composition's own transcript text; spelling-only differences and hesitations (um, uh) are not reported. Needs the draft the composition was built from (recorded by `descript build`, or `descript lint --draft`).",
  needs: ["drafts"],

  check({ comps, drafts }) {
    const issues: Issue<"comp-draft-missing">[] = [];
    for (const { id: compId, name: compName, taus, starts } of comps) {
      const subject = compositionSubject(compId);
      const draft = drafts.forComp(compName);
      if (!draft) continue;
      // the composition's words, each with the clip it is in and its place in that clip
      const words: string[] = [];
      const at: { tau: number; i: number; n: number }[] = [];
      taus.forEach((tau, k) => {
        // Only text that plays. A line the build could not place stays in the composition as a
        // script clip — text with no audio — and a blocked clip is skipped on playback; neither
        // is the draft's words being in the edit.
        if (!isActiveAudioTau(tau)) return;
        const ws = compareWords(tau.text?.string ?? "");
        ws.forEach((w, i) => {
          words.push(w);
          at.push({ tau: k, i, n: ws.length });
        });
      });
      const want = compareWords(draft.lines.join(" "));
      const hunks = diffWords(want, words, Math.ceil(want.length * UNRELATED));
      if (!hunks) {
        issues.push({
          rule: "comp-draft-missing",
          severity: "warn",
          message: `more than half of ${draft.path} is not in this composition — is it the draft this was built from?`,
          subject,
          fixable: false,
          data: { places: [] },
        });
        continue;
      }
      const places: DraftPlace[] = [];
      for (const h of hunks) {
        if (h.a1 === h.a0) continue; // the composition has extra words — not this rule
        const missing = want.slice(h.a0, h.a1);
        const has = words.slice(h.b0, h.b1);
        if (has.length && squash(missing) === squash(has)) continue; // spelling only
        if (missing.every((w) => HESITATIONS.has(w))) continue; // hesitations: removed on purpose; a dropped "like"/"right" changes what is said
        // Where they would play. At a clip's first word that is the seam itself; inside a
        // clip, as far through it as the word is through its text.
        const p = at[h.b0];
        let compTime: number;
        let tauId: string | undefined;
        if (!p) {
          compTime = starts.length ? starts[starts.length - 1] : 0; // past the last word
          tauId = taus[taus.length - 1]?.id;
        } else {
          const tau = taus[p.tau];
          const dur = playsFor(tau);
          compTime = starts[p.tau] + (p.i / p.n) * dur;
          tauId = tau.id;
        }
        const found: Found = {
          compTime,
          tauId,
          draftWords: missing.join(" "),
          wordCount: missing.length,
          draftBefore: want.slice(Math.max(0, h.a0 - CONTEXT), h.a0).join(" "),
          draftAfter: want.slice(h.a1, h.a1 + CONTEXT).join(" "),
          compHas: has.length ? has.join(" ") : undefined,
        };
        places.push({ ...found, said: placeText(found) });
      }
      if (!places.length) continue;
      const longest = places.reduce((a, b) => (b.wordCount > a.wordCount ? b : a));
      issues.push({
        rule: "comp-draft-missing",
        severity: "warn",
        // no `at`: it is about the whole composition, and has no place to jump to
        message:
          `the draft is behind this composition: ${plural(places.reduce((n, p) => n + p.wordCount, 0), "word")} it has, in ${plural(places.length, "place")}, no longer play. ` +
          `\`descript pull\` brings it up to date. ${places.length > 1 ? "The longest" : "They are"}: “${shownWords(longest)}”`,
        subject,
        which: "draft",   // the same row while the draft is behind, whatever is cut next
        fixable: false,
        data: { places },
      });
    }
    return issues;
  },
});
