/**
 * row-policy.test.ts — what the editor's panel and `descript problems` each do today where they
 * differ (lib/fst/row-policy.ts). One test per value: settling a difference changes one word there
 * and the expectation here.
 */
import { describe, it, expect } from "vitest";
import { rowOffer } from "../lib/fst/row-offer.js";
import { ignoreBody, rowCommand } from "../lib/fst/row-command.js";
import { CLI, PANEL, type RowPolicy } from "../lib/fst/row-policy.js";
import { suggest, type Row } from "../lib/problem-loop.js";
import type { FindingRow } from "../lib/fst/routes.js";
import type { ClipLike } from "../lib/fst/sped-clips.js";

const row = (rule: string, more: object): FindingRow & Row => ({ rule, message: "m", speaker: "adam", srcStart: 1, srcEnd: 2, spanClock: "seq", tauId: "me", ...more }) as unknown as FindingRow & Row;
const clip = (tauId: string, sourceId: string, s0: number, s1: number, speed = 1): ClipLike => ({ type: "kept", tauId, sourceId, sourceStart: s0, sourceEnd: s1, outStart: s0, outEnd: s1, speed });
/** What `f` does / what `problems fix` applies, each under its own policy. */
const pressF = (r: FindingRow): string | undefined => rowOffer(r, true, PANEL).main?.kind;
const fixes = (r: Row): string | undefined => suggest(r, CLI)?.flag;
const spreads = [{ first: "adam", second: "don", d: 0.6 }, { first: "don", second: "adam", d: 0.3 }];
const mutes = [{ speaker: "adam", s0: 1, s1: 2 }, { speaker: "don", s0: 1, s1: 2 }];

describe("where the panel and the command line differ", () => {
  it("cutFixOrder: the first fix of a cut that has all four", () => {
    const all = row("tau-cut-sound", {
      cutEdge: "end", seamGap: 0.2, seamEdge: "end", seamFrom: 2, seamTo: 2.2, redact: true, mutes: [mutes[1]],
      spreadOut: { ...spreads[0], s0: 1, s1: 2, overlap: 0.1 }, moveEdge: { tauId: "me", edge: "end", toSrcTime: 3, by: 0.1, why: "out to the dip" },
    });
    expect(rowOffer(all, true, PANEL).actions.map((a) => a.kind)).toEqual(["close-seam", "mute", "spread-out", "move-edge"]);
    expect(rowOffer(all, true, CLI).actions.map((a) => a.kind)).toEqual(["spread-out", "move-edge", "mute", "close-seam"]);
    expect(pressF(all)).toBe("close-seam");
    expect(fixes(all)).toBe("--spread adam-first");
  });

  it("speakerChoice: the panel asks, the command line picks", () => {
    const crosstalk = row("tau-crosstalk", { category: "crosstalk", mutes, spreads, turnFirst: "adam" });
    const tight = row("tau-tight-seam", { spreads, turnFirst: "adam" });
    const twoMutes = row("tau-cut-sound", { redact: true, mutes });
    expect([crosstalk, tight, twoMutes].map(pressF)).toEqual([undefined, undefined, undefined]);
    expect([crosstalk, tight, twoMutes].map(fixes)).toEqual(["--spread adam-first", "--spread don-first", "--mute adam"]);
    // the value alone moves it, for either caller
    const asks: RowPolicy = { ...CLI, speakerChoice: "ask" }, picks: RowPolicy = { ...PANEL, speakerChoice: "apply" };
    expect([crosstalk, tight, twoMutes].map((r) => suggest(r, asks))).toEqual([undefined, undefined, undefined]);
    expect([crosstalk, tight, twoMutes].map((r) => rowOffer(r, true, picks).main?.label)).toEqual(["★ adam ⇄ don +0.6s", "don ⇄ adam +0.3s", "Redact adam"]);
  });

  it("speakerChoice: neither picks for a continuer, or crosstalk under no word", () => {
    const shape = { mutes, spreads, turnFirst: "adam" };
    for (const r of [row("tau-crosstalk", { ...shape, category: "continuer" }), row("tau-crosstalk", { ...shape, message: "adam 0w under" })]) {
      expect(pressF(r)).toBeUndefined();
      expect(fixes(r)).toBeUndefined();
    }
  });

  it("fillerUnderSpeech: removing a filler someone talks over", () => {
    const f = row("tau-filler", { category: "free", otherTalking: true, seqStart: 1, seqEnd: 2, spanClock: "track" });
    const act = (p: RowPolicy) => rowCommand(f, { kind: "remove-filler" }, [], "c", p);
    expect(rowOffer(f, true, PANEL).actions.map((a) => a.kind)).toEqual(["silence-filler"]);
    expect(act(PANEL)).toMatchObject({ refused: "under-speech" });
    expect(act(CLI)).toMatchObject({ write: "cut" });
  });

  it("spedClip: an edit on a clip at another speed", () => {
    const clips = [clip("me", "seq", 1, 2, 1.5)];
    const act = (p: RowPolicy) => rowCommand(row("tau-silence", {}), { kind: "trim-silence" }, clips, "c", p);
    expect(act(PANEL)).toMatchObject({ refused: "sped-clip" });
    expect(act(CLI)).toMatchObject({ write: "trim-silence" });
  });

  it("seamNeighbour: closing a seam with another recording between the two clips", () => {
    const clips = [clip("me", "seq", 0, 10), clip("music", "bed", 10.1, 12), clip("next", "seq", 10.3, 20)];
    const close = (seamNeighbour: RowPolicy["seamNeighbour"], cs = clips) => rowCommand(row("tau-cut-sound", { seamEdge: "end" }), { kind: "close-seam" }, cs, "c", { ...PANEL, seamNeighbour });
    expect(PANEL.seamNeighbour).toBe("nearest-same-recording");
    expect(close("nearest-same-recording")).toMatchObject({ body: { toSrcTime: 10.3 } });
    expect(CLI.seamNeighbour).toBe("next-clip");
    expect(close("next-clip")).toMatchObject({ body: { toSrcTime: 10.1 } });
    expect(close("beside"), "the lint's own rule offers nothing here").toMatchObject({ refused: "no-neighbour" });
    // a silence between them: only the lint's rule stops at it
    const pause = [clips[0], { type: "silence", outStart: 10, outEnd: 11 }, clips[2]];
    expect(["nearest-same-recording", "next-clip", "beside"].map((r) => "refused" in close(r as RowPolicy["seamNeighbour"], pause))).toEqual([false, false, true]);
  });

  it("ignoreText: what an ignore says for a row with no words of its own", () => {
    const r = row("tau-silence", { message: "0:12 1.4 s pause" });
    expect(ignoreBody(r, PANEL)).toMatchObject({ text: "0:12 1.4 s pause" });
    expect(ignoreBody(r, CLI)).toMatchObject({ text: undefined });
  });
});
