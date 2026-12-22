/** client-finding-keys.test.ts — which command a key gives, and what the keys tab lights (client/finding-keys.ts). */
import { describe, it, expect } from "vitest";
import { FINDING_KEYS, findingCommand, type FindingState } from "../client/finding-keys.js";
import { rowOffer } from "../lib/fst/row-offer.js";
import { PANEL } from "../lib/fst/row-policy.js";
import type { LintRow } from "../lib/fst/routes.js";

const offer = (rule: string, more: object, editable = true) => rowOffer({ rule, message: "m", speaker: "adam", srcStart: 1, srcEnd: 2, spanClock: "seq", tauId: "t", ...more } as unknown as LintRow, editable, PANEL);
const um = offer("tau-filler", { category: "free", spanClock: "track", seqStart: 1, seqEnd: 2 });
const NOTHING: FindingState = { armed: null, question: false, solo: [], frozen: false };
/** The first binding that takes the key, as the page runs them. */
function press(key: string, s: Partial<FindingState>, mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey", boolean>> = {}) {
  for (const k of Object.values(FINDING_KEYS)) {
    const c = findingCommand(k, { key, metaKey: false, ctrlKey: false, altKey: false, ...mods }, { ...NOTHING, ...s });
    if (c) return "solo" in c ? `solo ${c.solo}` : c.id;
  }
  return null;
}
const lit = (s: Partial<FindingState>) => Object.entries(FINDING_KEYS).filter(([, k]) => k.lit({ ...NOTHING, ...s })).map(([name]) => name);

describe("findingCommand", () => {
  it("f, m, x and i act on the armed finding, in either case, and on nothing else", () => {
    expect(["f", "F", "m", "x", "i"].map((k) => press(k, { armed: um }))).toEqual(["problems.actArmed", "problems.actArmed", "problems.silenceArmed", "problems.dismissArmed", "problems.dismissArmed"]);
    expect(["f", "m", "x", "1"].map((k) => press(k, {}))).toEqual([null, null, null, null]);
  });
  it("a press with a modifier is the browser's: ⌘M and ⌃M silence nothing", () => {
    for (const key of ["m", "f", "x", "1"])
      for (const mod of ["metaKey", "ctrlKey", "altKey"] as const) expect(press(key, { armed: um, question: true, solo: ["adam"] }, { [mod]: true })).toBeNull();
  });
  it("a digit answers the row's question before it solos a track", () => {
    expect(press("1", { question: true, solo: ["adam", "don"] })).toBe("problems.answerMark");
    expect([press("2", { solo: ["adam", "don"] }), press("2", { solo: ["adam"] })]).toEqual(["solo 1", null]);
  });
});

describe("the keys tab", () => {
  it("lights what would do something, and names what f does", () => {
    expect(lit({})).toEqual([]);
    expect(lit({ armed: um, solo: ["adam"] })).toEqual(["solo1", "dismiss", "act", "silence"]);
    expect(FINDING_KEYS.act.hint({ ...NOTHING, armed: um })).toBe(um.main!.label);
  });
  it("a choice between speakers, or a row with its edit on the way, has no f; frozen, no edit at all", () => {
    const spreads = [{ first: "adam", second: "don", d: 0.6 }, { first: "don", second: "adam", d: 0.3 }];
    expect(lit({ armed: offer("tau-crosstalk", { category: "crosstalk", spreads }) })).toEqual(["dismiss"]);
    expect(lit({ armed: offer("tau-filler", { category: "free" }, false) })).toEqual(["dismiss"]);
    expect(lit({ armed: um, frozen: true })).toEqual(["dismiss"]);
  });
});
