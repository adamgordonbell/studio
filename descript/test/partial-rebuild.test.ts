import { describe, it, expect } from "vitest";
import { spliceRebuild } from "../lib/store/sequence-alignment.js";
import type { FormattedWord } from "../lib/types.js";

const w = (bare: string, s: number, e: number, sp: string, trailing = " "): FormattedWord =>
  ({ bare, formatted: bare, startTime: s, endTime: e, speaker: { speakerId: sp }, trailing });

describe("spliceRebuild — re-merge only where the tracks changed", () => {
  // Stored (the app's choice at 1s): Don's "like" kept, Adam's overlapping "yeah" hidden.
  // Our merge would choose the other way. At 10s Don's track loses "bleed" (a redact).
  const adam = [w("yeah", 1.0, 1.4, "a"), w("so", 5, 5.3, "a")];
  const donBefore = [w("like", 1.1, 1.5, "d"), w("bleed", 10, 10.3, "d"), w("ok", 12, 12.3, "d")];
  const donAfter = [w("like", 1.1, 1.5, "d"), w("ok", 12, 12.3, "d")];
  const stored = [w("like", 1.1, 1.5, "d", "\n"), w("so", 5, 5.3, "a", "\n"), w("bleed", 10, 10.3, "d"), w("ok", 12, 12.3, "d", "")];
  const freshAfter = [w("yeah", 1.0, 1.4, "a", "\n"), w("so", 5, 5.3, "a", "\n"), w("ok", 12, 12.3, "d", "")];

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
    const adamAfter = [{ ...adam[0], formatted: "Yeah." }, adam[1]];
    const fresh = [{ ...freshAfter[0], formatted: "Yeah." }, ...freshAfter.slice(1)];
    const out = spliceRebuild({ stored, tracks: [adam, donBefore] }, fresh, [adamAfter, donBefore]);
    expect(out.map((x) => x.formatted)).toEqual(["Yeah.", "so", "bleed", "ok"]);
  });

  it("a span edge that lands inside a word grows to cover it", () => {
    // the edit is at "so" (5–5.3); padded it reaches 5.8, inside Don's "right" (5.7–6.4),
    // which the stored merge kept and the fresh merge hides
    const don = [w("right", 5.7, 6.4, "d")];
    const st = [w("so", 5, 5.3, "a", "\n"), w("right", 5.7, 6.4, "d", "")];
    const adamAfter = [w("So,", 5, 5.3, "a")].map((x) => ({ ...x, bare: "so" }));
    const fresh = [{ ...adamAfter[0], trailing: "" }];
    const out = spliceRebuild({ stored: st, tracks: [[w("so", 5, 5.3, "a")], don] }, fresh, [adamAfter, don]);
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
  const adam = [w("yeah", 1.0, 1.4, "a"), w("but", 20, 20.2, "a")];
  const don = [w("like", 1.1, 1.5, "d"), w("ok", 30, 30.3, "d")];
  const stored = [w("like", 1.1, 1.5, "d", "\n"), w("ok", 30, 30.3, "d", "")];
  const fresh = [w("yeah", 1.0, 1.4, "a", "\n"), w("but", 20, 20.2, "a", "\n"), w("ok", 30, 30.3, "d", "")];

  it("takes the fresh merge inside the seed, keeps the stored choices elsewhere", () => {
    const out = spliceRebuild({ stored, tracks: [adam, don] }, fresh, [adam, don], [[19.5, 20.7]]);
    expect(out.map((x) => x.bare)).toEqual(["like", "but", "ok"]);
  });
});
