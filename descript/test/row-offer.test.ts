import { describe, it, expect } from "vitest";
import { rowOffer } from "../lib/fst/row-offer";
import { PANEL } from "../lib/fst/row-policy";
import { movedFrom } from "../lib/offer";
import { asRef } from "../lib/clock-types";
import type { LintRow } from "../lib/fst/routes";

const row = (rule: string, more: object = {}): LintRow =>
  ({ rule, speaker: "adam", srcStart: 1, srcEnd: 2, spanClock: "seq", ...more }) as unknown as LintRow;
const kinds = (r: LintRow): string[] => rowOffer(r, true, PANEL).actions.map((a) => a.kind);
const main = (r: LintRow): string | undefined => rowOffer(r, true, PANEL).main?.kind;

const mute = (speaker: string) => ({ speaker, s0: 1, s1: 2 });
const spread = (first: string, second: string) => ({ first, second, d: 0.3 });
const both = { mutes: [mute("adam"), mute("don")], spreads: [spread("adam", "don"), spread("don", "adam")], turnFirst: "don" };
const seam = { tauId: "t", seamGap: 0.31, seamEdge: "end", seamFrom: 5, seamTo: 5.31 };
const move = { moveEdge: { tauId: "t", edge: "end", toSrcTime: 3, by: 0.12, why: "out to the breath" } };
const filler = (more: object = {}) => row("tau-filler", { category: "free", text: "um", spanClock: "track", ...more });
const sliver = { tauId: "t", durationS: 0.04 };

describe("rowOffer", () => {
  it.each<[string, LintRow, string[], string | undefined]>([
    ["cut sound, seam narrow enough", row("tau-cut-sound", { ...seam, ...move }), ["close-seam", "move-edge"], "close-seam"],
    ["cut sound, a mute", row("tau-cut-sound", { redact: true, mutes: [mute("don")] }), ["mute"], "mute"],
    ["cut sound, two mutes", row("tau-cut-sound", { redact: true, mutes: both.mutes }), ["mute", "mute"], undefined],
    ["cut sound, a spread", row("tau-cut-sound", { spreadOut: spread("adam", "don"), tauId: "t", cutEdge: "end" }), ["spread-out"], "spread-out"],
    ["cut sound, only a better edge", row("tau-cut-sound", move), ["move-edge"], "move-edge"],
    ["cut sound, nothing worked out", row("tau-cut-sound"), [], undefined],
    ["crosstalk", row("tau-crosstalk", both), ["mute", "mute", "spread", "spread"], undefined],
    ["continuer", row("tau-crosstalk", { ...both, category: "continuer" }), ["mute", "mute", "spread", "spread"], undefined],
    ["tight seam", row("tau-tight-seam", { spreads: both.spreads }), ["spread", "spread"], undefined],
    ["split", row("tau-contiguous-split", { headTauId: "t" }), ["merge"], "merge"],
    ["suspect seam", row("tau-suspect-seam", move), ["move-edge"], "move-edge"],
    ["sliver that fits a neighbour", row("tau-suspect-sliver", { ...sliver, absorb: { side: "prev", gainS: 0.04 } }), ["absorb", "remove-sliver"], "absorb"],
    ["sliver", row("tau-suspect-sliver", sliver), ["remove-sliver"], "remove-sliver"],
    ["silence", row("tau-silence", { savedS: 0.3 }), ["trim-silence"], "trim-silence"],
    ["filler", filler(), ["remove-filler", "silence-filler"], "remove-filler"],
    ["filler under the other speaker", filler({ otherTalking: true }), ["silence-filler"], "silence-filler"],
    ["filler inside speech", filler({ category: "embedded" }), [], undefined],
    ["filler with a loud edge and quiet beside it", filler({ category: "embedded", quiet: { t0: 1, t1: 2 } }), ["silence-filler"], "silence-filler"],
    ["a rule with no fix", row("alignment-suspect-gap"), [], undefined],
  ])("%s", (_name, r, actions, first) => {
    expect(kinds(r)).toEqual(actions);
    expect(main(r)).toBe(first);
    expect(rowOffer(r, true, PANEL).dismiss, "x dismisses whatever the rule").toBe("ignore");
  });

  it("a resolved row offers nothing, an ignored one only its return", () => {
    for (const r of [filler(), row("tau-silence"), row("tau-suspect-sliver", sliver), row("tau-crosstalk", both)]) {
      expect(rowOffer({ ...r, resolved: true } as LintRow, true, PANEL)).toEqual({ actions: [], main: null, dismiss: null });
      expect(rowOffer({ ...r, ignored: true } as LintRow, true, PANEL)).toEqual({ actions: [], main: null, dismiss: "unignore" });
    }
  });

  it("closing a seam names the word it brings back", () => {
    const label = (more: object) => rowOffer(row("tau-cut-sound", { ...seam, ...more }), true, PANEL).actions[0].label;
    expect([label({}), label({ seamWords: "of," })]).toEqual(["Close seam (310ms)", "Close seam (310ms, + “of,”)"]);
  });

  it("a row that may not be edited can still be dismissed", () => {
    expect(rowOffer(filler(), false, PANEL)).toEqual({ actions: [], main: null, dismiss: "ignore" });
  });

  it("a row with no span, and a question, can't be dismissed", () => {
    expect(rowOffer(row("track-sync", { srcStart: null, srcEnd: null }), true, PANEL).dismiss).toBeNull();
    expect(rowOffer(row("mark-cuts", { mark: { id: "a" } }), true, PANEL)).toEqual({ actions: [], main: null, dismiss: null });
  });

  it("an edge moved in says it takes audio away, not that more plays", () => {
    const inward = row("tau-cut-sound", { moveEdge: { ...move.moveEdge, why: "in to the quiet 0.12 s away" } });
    const [a] = rowOffer(inward, true, PANEL).actions;
    expect(a.label).toBe("⇥ Move end (−0.12s)");
    expect(a.title).toMatch(/0\.12s of sound no longer plays/);
    const [out] = rowOffer(row("tau-cut-sound", move), true, PANEL).actions;
    expect(out.label).toBe("⇥ Move end (+0.12s)");
    expect(out.title).toMatch(/0\.12s more of the removed audio plays/);
  });

  it("where a moved edge was, on either side of the clip and in either direction", () => {
    const m = (edge: "start" | "end", why: string) => movedFrom({ tauId: "t", edge, toSrcTime: asRef(3), by: 0.5, why });
    expect([m("end", "out to the breath"), m("start", "back to the breath"), m("end", "in to the quiet"), m("start", "in to the quiet")]).toEqual([2.5, 3.5, 3.5, 2.5]);
  });

  it("names the turn direction and the sizes on the buttons", () => {
    expect(rowOffer(row("tau-crosstalk", both), true, PANEL).actions.map((a) => a.label)).toEqual([
      "Redact adam", "Redact don", "adam ⇄ don +0.3s", "★ don ⇄ adam +0.3s",
    ]);
    expect(rowOffer(row("tau-cut-sound", { ...seam, ...move }), true, PANEL).actions.map((a) => a.label)).toEqual(["Close seam (310ms)", "⇥ Move end (+0.12s)"]);
    expect(rowOffer(filler({ category: "near" }), true, PANEL).actions.map((a) => a.label)).toEqual(["Remove “um” (near)", "Silence “um”"]);
  });
});
