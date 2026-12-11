/**
 * Rule: comp-draft-missing (assertion; needs the composition's draft)
 *
 * A composition is built from a draft, and the draft is what the episode is meant to say.
 * This rule reads the composition's own transcript text against that draft and reports every
 * place where the draft has words the composition no longer plays.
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

import { defineRule, type Issue } from "../types.js";
import type { Tau } from "../../types.js";
import { tauCompStarts } from "../../coordinate-clock.js";
import { diffWords } from "../../text/word-diff.js";
import { DEFAULT_FILLERS } from "../../filler-detect.js";

export interface CompDraftMissingPayload {
  compName: string;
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
}

/** Past this share of the draft differing, the draft is not this composition's. */
const UNRELATED = 0.5;
const CONTEXT = 5; // words of draft shown either side

const mss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

/** Words as compared: lower-case, punctuation dropped, hyphens split, apostrophes kept. */
export function compareWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9' ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.replace(/'/g, "") !== "");
}
const squash = (ws: string[]) => ws.join("").replace(/'/g, "");

export const compDraftMissingRule = defineRule({
  name: "comp-draft-missing",
  description:
    "Words the composition's draft has that the composition no longer plays — a step removed speech it should have kept. Compared on the composition's own transcript text; spelling-only and filler-only differences are not reported. Needs the draft the composition was built from (recorded by `descript build`, or `descript lint --draft`).",
  class: "assertion",
  needs: ["drafts"],

  check({ doc, drafts }) {
    const issues: Issue<"comp-draft-missing">[] = [];
    for (const comp of doc.compositions ?? []) {
      const compName = comp.name ?? "?";
      const draft = drafts.forComp(compName);
      if (!draft) continue;
      const taus: Tau[] = comp.timeline?.superTau?.taus ?? [];
      const starts = tauCompStarts(taus);
      // the composition's words, each with the clip it is in and its place in that clip
      const words: string[] = [];
      const at: { tau: number; i: number; n: number }[] = [];
      taus.forEach((tau, k) => {
        // Only text that plays. A line the build could not place stays in the composition as a
        // script clip — text with no audio — and a blocked clip is skipped on playback; neither
        // is the draft's words being in the edit.
        if (!tau.audioSegment?.mediaRefId || tau.isScriptClip || tau.isBlocked) return;
        const ws = compareWords(tau.text?.string ?? "");
        ws.forEach((w, i) => {
          words.push(w);
          at.push({ tau: k, i, n: ws.length });
        });
      });
      const want = compareWords(draft.lines.join(" "));
      const hunks = diffWords(want, words, Math.ceil(want.length * UNRELATED));
      const location = `composition "${compName}"`;
      if (!hunks) {
        issues.push({
          rule: "comp-draft-missing",
          severity: "warn",
          message: `more than half of ${draft.path} is not in this composition — is it the draft this was built from?`,
          location,
          fixable: false,
          data: { compName, compTime: 0, tauId: undefined, draftWords: "", wordCount: 0, draftBefore: "", draftAfter: "", compHas: undefined },
        });
        continue;
      }
      for (const h of hunks) {
        if (h.a1 === h.a0) continue; // the composition has extra words — not this rule
        const missing = want.slice(h.a0, h.a1);
        const has = words.slice(h.b0, h.b1);
        if (has.length && squash(missing) === squash(has)) continue; // spelling only
        if (missing.every((w) => DEFAULT_FILLERS.has(w))) continue; // fillers: removed on purpose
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
          const dur = (tau.audioSegment?.duration ?? 0) / (tau.audioSegment?.speed || 1);
          compTime = starts[p.tau] + (p.i / p.n) * dur;
          tauId = tau.id;
        }
        const draftWords = missing.join(" ");
        const draftBefore = want.slice(Math.max(0, h.a0 - CONTEXT), h.a0).join(" ");
        const draftAfter = want.slice(h.a1, h.a1 + CONTEXT).join(" ");
        const shown = missing.length > 12 ? `${missing.slice(0, 6).join(" ")} … ${missing.slice(-4).join(" ")}` : draftWords;
        issues.push({
          rule: "comp-draft-missing",
          severity: "warn",
          message:
            `${mss(compTime)}: the draft has “${shown}” here (${missing.length} word${missing.length === 1 ? "" : "s"}) and the composition does not — ` +
            `“…${draftBefore} [${shown}] ${draftAfter}…”` +
            (has.length ? ` (composition has “${has.slice(0, 8).join(" ")}”)` : ""),
          location,
          fixable: false,
          data: { compName, compTime, tauId, draftWords, wordCount: missing.length, draftBefore, draftAfter, compHas: has.length ? has.join(" ") : undefined },
        });
      }
    }
    return issues;
  },
});
