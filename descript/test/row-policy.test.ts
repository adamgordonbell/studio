/**
 * row-policy.test.ts — the choices the editor's panel and `descript problems` could make differently
 * with one row (lib/fst/row-policy.ts): what both do, and what the command line did before the owner
 * settled them on the panel's side. WAS keeps those answers working, so giving one back is naming it
 * in CLI.
 */
import { asComp, asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { rowOffer } from "../lib/fst/row-offer.js";
import { ignoreBody, rowCommand } from "../lib/fst/row-command.js";
import { CLI, PANEL, type RowPolicy } from "../lib/fst/row-policy.js";
import { planFix, suggest, whyNone } from "../lib/problem-loop.js";
import type { FindingRow } from "../lib/fst/routes.js";
import type { ClipLike } from "../lib/fst/sped-clips.js";

/** `descript problems` before. */
const WAS: RowPolicy = {
  cutFixOrder: ["spread-out", "move-edge", "mute", "close-seam"],
  speakerChoice: "apply",
  afterSpread: "every-clip",
  fillerUnderSpeech: "cut",
  spedClip: "edit",
  seamNeighbour: "next-clip",
  keptSliver: "remove",
  ignoreText: "text",
};

const row = (rule: string, more: object): FindingRow => ({ rule, message: "m", speaker: "adam", srcStart: 1, srcEnd: 2, spanClock: "seq", tauId: "me", ...more }) as unknown as FindingRow;
const clip = (tauId: string, sourceId: string, s0: number, s1: number, speed = 1): ClipLike => ({ type: "kept", tauId, sourceId, sourceStart: asRef(s0), sourceEnd: asRef(s1), outStart: asComp(s0), outEnd: asComp(s1), speed });
/** What `f` does, and what `problems fix` applies, under one policy. */
const pressF = (r: FindingRow, p: RowPolicy): string | undefined => rowOffer(r, true, p).main?.label;
const fixes = (r: FindingRow, p: RowPolicy): string | undefined => suggest(r, p)?.flag;
const spreads = [{ first: "adam", second: "don", d: 0.6 }, { first: "don", second: "adam", d: 0.3 }];
const mutes = [{ speaker: "adam", s0: 1, s1: 2 }, { speaker: "don", s0: 1, s1: 2 }];

it("the command line does what the panel does", () => expect(CLI).toEqual(PANEL));

describe("each choice, both ways", () => {
  it("cutFixOrder: the first fix of a cut that has all four", () => {
    const all = row("tau-cut-sound", {
      cutEdge: "end", seamGap: 0.2, seamEdge: "end", seamFrom: 2, seamTo: 2.2, redact: true, mutes: [mutes[1]],
      spreadOut: { ...spreads[0], s0: 1, s1: 2, overlap: 0.1 }, moveEdge: { tauId: "me", edge: "end", toSrcTime: 3, by: 0.1, why: "out to the dip" },
    });
    expect(rowOffer(all, true, PANEL).actions.map((a) => a.kind)).toEqual(["close-seam", "mute", "spread-out", "move-edge"]);
    expect(rowOffer(all, true, WAS).actions.map((a) => a.kind)).toEqual(["spread-out", "move-edge", "mute", "close-seam"]);
    expect([fixes(all, CLI), fixes(all, WAS)]).toEqual(["--close-seam", "--spread adam-first"]);
  });

  it("speakerChoice: nobody picks who gives way unasked; `fix` says what to use instead", () => {
    const crosstalk = row("tau-crosstalk", { category: "crosstalk", mutes, spreads, turnFirst: "adam" });
    const tight = row("tau-tight-seam", { spreads, turnFirst: "adam" });
    const twoMutes = row("tau-cut-sound", { redact: true, mutes });
    const all = [crosstalk, tight, twoMutes];
    expect(all.map((r) => [pressF(r, PANEL), fixes(r, CLI)])).toEqual(all.map(() => [undefined, undefined]));
    expect(all.map((r) => pressF(r, WAS))).toEqual(["★ adam ⇄ don +0.6s", "don ⇄ adam +0.3s", "Redact adam"]);
    expect(all.map((r) => fixes(r, WAS))).toEqual(["--spread adam-first", "--spread don-first", "--mute adam"]);
    expect(whyNone(crosstalk, CLI)).toMatch(/no automatic fix .* use --spread adam-first \(turn order, \+0\.6 s\)/);
    expect(whyNone(tight, CLI)).toMatch(/use --spread don-first \(the smaller move, \+0\.3 s\)/);
    expect(whyNone(twoMutes, CLI)).toBe("no automatic fix: use --mute adam or --mute don");
    const plan = planFix(all.map((r, k) => ({ ...r, id: `r${k}` })), CLI, []);
    expect([plan.apply.length, plan.skip.length, plan.picks]).toEqual([0, 3, 2]);
  });

  it("speakerChoice: a continuer, or crosstalk under no word, was never picked for", () => {
    const shape = { mutes, spreads, turnFirst: "adam" };
    for (const r of [row("tau-crosstalk", { ...shape, category: "continuer" }), row("tau-crosstalk", { ...shape, message: "adam 0w under" })])
      expect([pressF(r, WAS), fixes(r, WAS), whyNone(r, CLI)]).toEqual([undefined, undefined, "no one-step option: read it (`problems show`) and choose"]);
  });

  it("fillerUnderSpeech: a filler someone talks over is not cut", () => {
    const f = row("tau-filler", { category: "free", otherTalking: true, seqStart: 1, seqEnd: 2, spanClock: "track" });
    const act = (p: RowPolicy) => rowCommand(f, { kind: "remove-filler" }, [], "c", p);
    expect(rowOffer(f, true, PANEL).actions.map((a) => a.kind)).toEqual(["silence-filler"]);
    expect(act(CLI)).toMatchObject({ refused: "under-speech" });
    expect(act(WAS)).toMatchObject({ write: "cut" });
  });

  it("spedClip: a row on a clip at another speed takes no edit, and `fix` leaves it with the reason", () => {
    const clips = [clip("me", "seq", 1, 2, 1.5)];
    const act = (p: RowPolicy) => rowCommand(row("tau-silence", {}), { kind: "trim-silence" }, clips, "c", p);
    expect(act(CLI)).toMatchObject({ refused: "sped-clip" });
    expect(act(WAS)).toMatchObject({ write: "trim-silence" });
    const cut = { ...row("tau-cut-sound", { seamGap: 0.2 }), id: "a" };
    expect(planFix([cut], CLI, clips)).toMatchObject({ apply: [], skip: [{ id: "a", why: expect.stringMatching(/^sped clip/) as string }] });
    expect(planFix([cut], WAS, clips).apply).toHaveLength(1);
  });

  it("seamNeighbour: a seam is closed only against what plays right beside it, as the lint reads it", () => {
    const clips = [clip("me", "seq", 0, 10), clip("music", "bed", 10.1, 12), clip("next", "seq", 10.3, 20)];
    const close = (seamNeighbour: RowPolicy["seamNeighbour"], cs: ClipLike[]) => rowCommand(row("tau-cut-sound", { seamEdge: "end" }), { kind: "close-seam" }, cs, "c", { ...PANEL, seamNeighbour });
    const lands = (cs: ClipLike[]) => ([CLI.seamNeighbour, WAS.seamNeighbour, "nearest-same-recording"] as const).map((r) => { const c = close(r, cs); return "refused" in c ? c.refused : c.write === "trim" && c.body.toSrcTime; });
    expect(lands([clips[0], clips[2]])).toEqual([10.3, 10.3, 10.3]);
    expect(lands(clips), "another recording between them").toEqual(["no-neighbour", 10.1, 10.3]);
    expect(lands([clips[0], { type: "silence", outStart: asComp(10), outEnd: asComp(11) }, clips[2]]), "a silence between them").toEqual(["no-neighbour", 10.3, 10.3]);
    expect(lands([clips[0], { type: "visible-cut" }, clips[2]]), "a marker plays nothing").toEqual([10.3, 10.3, 10.3]);
  });

  it("keptSliver: f dismisses a sliver its plan keeps, as Resolve slivers does; the button still removes it", () => {
    const sliver = (sliverAction: string) => row("tau-suspect-sliver", { durationS: 0.2, sliverAction });
    expect([pressF(sliver("keep"), PANEL), pressF(sliver("keep"), WAS)]).toEqual(["Ignore: harmless silence", "Remove 200ms clip"]);
    const kept = rowOffer(sliver("keep"), true, PANEL);
    expect([kept.main?.kind, kept.actions.map((a) => a.kind)]).toEqual(["dismiss", ["remove-sliver"]]);
    for (const v of ["listen", "delete"]) expect(pressF(sliver(v), PANEL), v).toBe("Remove 200ms clip");
  });

  it("ignoreText: an ignore of a row with no words of its own keeps what the row says", () => {
    const r = row("tau-silence", { message: "0:12 1.4 s pause" });
    expect([ignoreBody(r, CLI), ignoreBody(r, WAS)]).toMatchObject([{ text: "0:12 1.4 s pause" }, { text: undefined }]);
  });
});
