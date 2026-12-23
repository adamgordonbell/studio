import { describe, it, expect } from "vitest";
import { spliceRebuild as splice, type PartialRebuildBase } from "../lib/store/partial-rebuild.js";
import type { FormattedWord } from "../lib/types.js";
import type { SeqT } from "../lib/clock-types.js";
import { asSeqWords, asTrackWords, type SeqWord, type TrackWord } from "../lib/text-layer.js";
// Each hand-built list says which layer it stands for: stored/fresh are the sequence's words,
// the per-track lists are track words already on the sequence clock.
const T = (ws: FormattedWord[]) => asTrackWords<SeqT>(ws);
const S = (ws: FormattedWord[]) => asSeqWords(ws);

/** The picks these lists are about are made next to the edit: our merge changed nothing further off. */
const spliceRebuild = (base: Omit<PartialRebuildBase, "rollUp">, fresh: SeqWord[], ...rest: [TrackWord<SeqT>[][], ([number, number][])?]) =>
  splice({ ...base, rollUp: () => fresh }, fresh, ...rest);

const w = (bare: string, s: number, e: number, sp: string, trailing = " "): FormattedWord =>
  ({ bare, formatted: bare, startTime: s, endTime: e, speaker: { speakerId: sp }, trailing });

describe("spliceRebuild — re-merge only where the tracks changed", () => {
  // Stored (the app's choice at 1s): Don's "like" kept, Adam's overlapping "yeah" hidden.
  // Our merge would choose the other way. At 10s Don's track loses "bleed" (a redact).
  const adam = T([w("yeah", 1.0, 1.4, "a"), w("so", 5, 5.3, "a")]);
  const donBefore = T([w("like", 1.1, 1.5, "d"), w("bleed", 10, 10.3, "d"), w("ok", 12, 12.3, "d")]);
  const donAfter = T([w("like", 1.1, 1.5, "d"), w("ok", 12, 12.3, "d")]);
  const stored = S([w("like", 1.1, 1.5, "d", "\n"), w("so", 5, 5.3, "a", "\n"), w("bleed", 10, 10.3, "d"), w("ok", 12, 12.3, "d", "")]);
  const freshAfter = S([w("yeah", 1.0, 1.4, "a", "\n"), w("so", 5, 5.3, "a", "\n"), w("ok", 12, 12.3, "d", "")]);

  it("keeps the stored crosstalk choice away from the edit, takes the fresh merge at it", () => {
    const out = spliceRebuild({ stored, tracks: [adam, donBefore] }, freshAfter, [adam, donAfter]);
    expect(out.map((x) => x.bare)).toEqual(["like", "so", "ok"]);
  });

  it("no track change → the stored words, unchanged", () => {
    const out = spliceRebuild({ stored, tracks: [adam, donBefore] }, freshAfter, [adam, donBefore]);
    expect(out.map((x) => x.bare)).toEqual(["like", "so", "bleed", "ok"]);
  });

  it("an edit inside an overlap cluster re-merges the whole cluster", () => {
    // a formatting fix on Adam's "yeah": the 1.0–1.5 cluster is decided by the fresh merge
    const adamAfter = T([{ ...adam[0], formatted: "Yeah." }, adam[1]]);
    const fresh = S([{ ...freshAfter[0], formatted: "Yeah." }, ...freshAfter.slice(1)]);
    const out = spliceRebuild({ stored, tracks: [adam, donBefore] }, fresh, [adamAfter, donBefore]);
    expect(out.map((x) => x.formatted)).toEqual(["Yeah.", "so", "bleed", "ok"]);
  });

  it("a span edge that lands inside a word grows to cover it", () => {
    // the edit is at "so" (5–5.3); padded it reaches 5.8, inside Don's "right" (5.7–6.4),
    // which the stored merge kept and the fresh merge hides
    const don = T([w("right", 5.7, 6.4, "d")]);
    const st = S([w("so", 5, 5.3, "a", "\n"), w("right", 5.7, 6.4, "d", "")]);
    const adamAfter = T([w("So,", 5, 5.3, "a")].map((x) => ({ ...x, bare: "so" })));
    const fresh = S([{ ...adamAfter[0], trailing: "" }]);
    const out = spliceRebuild({ stored: st, tracks: [T([w("so", 5, 5.3, "a")]), don] }, fresh, [adamAfter, don]);
    expect(out.map((x) => x.formatted)).toEqual(["So,"]);
  });

  it("speaker changes break the paragraph; a stale break where a speaker vanished is dropped", () => {
    const out = spliceRebuild({ stored, tracks: [adam, donBefore] }, freshAfter, [adam, donAfter]);
    expect(out.map((x) => x.trailing)).toEqual(["\n", "\n", ""]);
  });
});

describe("spliceRebuild — seeded spans (a repair at known spots)", () => {
  // No track changed. The stored words lack Adam's "but" at 20s (a gap an older merge left),
  // and at 1s keep an older crosstalk choice the fresh merge would flip.
  const adam = T([w("yeah", 1.0, 1.4, "a"), w("but", 20, 20.2, "a")]);
  const don = T([w("like", 1.1, 1.5, "d"), w("ok", 30, 30.3, "d")]);
  const stored = S([w("like", 1.1, 1.5, "d", "\n"), w("ok", 30, 30.3, "d", "")]);
  const fresh = S([w("yeah", 1.0, 1.4, "a", "\n"), w("but", 20, 20.2, "a", "\n"), w("ok", 30, 30.3, "d", "")]);

  it("takes the fresh merge inside the seed, keeps the stored choices elsewhere", () => {
    const out = spliceRebuild({ stored, tracks: [adam, don] }, fresh, [adam, don], [[19.5, 20.7]]);
    expect(out.map((x) => x.bare)).toEqual(["like", "but", "ok"]);
  });
});

describe("spliceRebuild — a stored text that lacks a track's paragraph break", () => {
  // Adam's track breaks a paragraph after "were..."; the stored combined text runs on (an older
  // roll-up's). Don's "bleed" is silenced: the span reaches back over "kind" but not "were...".
  const adam = T([w("were...", 1.0, 1.4, "a", "\n"), w("kind", 1.5, 1.8, "a"), w("of", 1.9, 2.0, "a")]);
  const stored = S([w("were...", 1.0, 1.4, "a"), w("kind", 1.5, 1.8, "a"), w("of", 1.9, 2.0, "a", "\n"), w("bleed", 2.2, 2.4, "d", "")]);
  const fresh = S([w("were...", 1.0, 1.4, "a", "\n"), w("kind", 1.5, 1.8, "a"), w("of", 1.9, 2.0, "a", "")]);

  it("an untouched word beside the same neighbour keeps its stored trailing, in the span or out of it", () => {
    const out = spliceRebuild({ stored, tracks: [adam, T([w("bleed", 2.2, 2.4, "d")])] }, fresh, [adam, T([])]);
    expect(out.map((x) => x.formatted + x.trailing).join("")).toBe("were... kind of");
  });

  it("a track word whose own spacing changed still brings its break up", () => {
    const adamBefore = T([adam[0], { ...adam[1], trailing: " " }, adam[2]]);
    const freshBreak = S([fresh[0], { ...fresh[1], trailing: "\n" }, fresh[2]]);
    const adamNow = T([adam[0], { ...adam[1], trailing: "\n" }, adam[2]]);
    const out = spliceRebuild({ stored: S(stored.slice(0, 3)), tracks: [adamBefore] }, freshBreak, [adamNow]);
    expect(out.map((x) => x.formatted + x.trailing).join("")).toBe("were... kind\nof");
  });
});
