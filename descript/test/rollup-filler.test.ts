/**
 * Our roll-up honours Descript's per-word Filler flag (`attrs & 4` on a recording's word), as well
 * as the merge's own word list (um, uh, …): a filler loses to a real word over it. The app's
 * merge has the same rule; the input builder now passes the flag on (lib/resolve-formatted-words.ts
 * rollupInputs).
 *
 * On the ui-edit fixture, whose sequence text the Descript app re-rolled (it carries no energy,
 * so only the merge's rules decide), our roll-up then gives back the stored words but one.
 */
import { asTrack } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { makeTau, resolveProject } from "../lib/doc-helpers.js";
import { asRawWords } from "../lib/text-layer.js";
import { sequenceRollup, rollupTracksOf, rollupInputs, FILLER_ATTR } from "../lib/resolve-formatted-words.js";
import { loadDoc } from "./fst-commit-fuzz-util.js";
import type { DescriptDocument } from "../lib/types.js";

describe("the Filler flag", () => {
  // at the clips' start, so no placeholder comes before them to take a step of its own
  const taus = (text: string) => [makeTau({ text, mediaRefId: "rec", offset: asTrack(0), duration: 3 })];
  const a = asRawWords([{ word: "like", startTime: 0, endTime: 0.5, speaker: { speakerId: "a" }, attrs: FILLER_ATTR }]);
  const b = asRawWords([{ word: "so", startTime: 0.05, endTime: 0.4, speaker: { speakerId: "b" } }]);

  it("reaches the merge's word", () => {
    const [ta] = rollupInputs([{ taus: taus("like"), alignment: a }]);
    expect(ta.alignment.find((w) => !w.placeholder)?.filler).toBe(true);
  });

  it("a flagged word loses to an unflagged one over it, though it is not on the word list", () => {
    const out = sequenceRollup([{ taus: taus("like"), alignment: a }, { taus: taus("so"), alignment: b }]);
    expect(out.map((w) => w.bare)).toEqual(["so"]);
    const plain = asRawWords([{ ...a[0], attrs: 0 }]);
    // unflagged, the earlier word takes the step (no energy here to say otherwise)
    expect(sequenceRollup([{ taus: taus("like"), alignment: plain }, { taus: taus("so"), alignment: b }]).map((w) => w.bare)).toEqual(["like"]);
  });
});

describe("the ui-edit fixture's app-written sequence text", () => {
  const key = (w: { speaker?: { speakerId: string }; bare: string; startTime: number }) => `${w.speaker?.speakerId}|${w.bare}|${w.startTime.toFixed(3)}`;
  const diff = (doc: DescriptDocument) => {
    const p = resolveProject(doc);
    const seq = p.sequences[0];
    const ours = sequenceRollup(rollupTracksOf(seq));
    const st = new Set(seq.formattedWords.map(key)), ou = new Set(ours.map(key));
    return { onlyStored: seq.formattedWords.filter((w) => !ou.has(key(w))).map(key), onlyOurs: ours.filter((w) => !st.has(key(w))).map(key) };
  };

  it("our roll-up gives back every stored word, and 100 more: words the app's silence swallowed", () => {
    const { onlyStored, onlyOurs } = diff(loadDoc());
    expect(onlyStored).toEqual([]);
    // "Go was | that pigeon": the other speaker's "that" starts at 6539.441, exactly where "was"
    // ends. The app's summed clock put it at 6539.440999…, inside the first track's silent
    // placeholder from 6539.441, which won the step and swallowed it (docs/app-rollup.md
    // "Swallowed words"). Our clock is to the microsecond, so it starts at the placeholder's
    // start and gets its own step. The other 99 are words this fixture's app merge (no energy
    // here) let a silent placeholder swallow mid-sentence, e.g. "cause he" in "really upset cause
    // he thought he ruined it"; rule 3 never lets silence swallow a word.
    expect(onlyOurs).toHaveLength(100);
    expect(onlyOurs.some((k) => /\|that\|6539\.441$/.test(k))).toBe(true);
  });

  it("without the flag the picks differ in dozens of places (what the old input builder gave)", () => {
    const doc = loadDoc();
    let n = 0;
    for (const ref of doc.mediaLibrary?.mediaRefs ?? []) {
      for (const w of ref.voiceover?.metadata?.alignment ?? []) if (w.attrs && w.attrs & FILLER_ATTR) { w.attrs &= ~FILLER_ATTR; n++; }
    }
    expect(n).toBeGreaterThan(1000);
    const { onlyStored, onlyOurs } = diff(doc);
    expect([onlyStored.length, onlyOurs.length]).toEqual([58, 152]);
  });
});
