/** Which highlights a piece of a clip keeps (lib/text-attributes.ts), and what `replaceTau` makes of them. */
import { asRef } from "../lib/clock-types.js";
import { describe, expect, it } from "vitest";
import type { TauSpec } from "../lib/store/types.js";
import type { Tau } from "../lib/types.js";
import { attributesOfPiece } from "../lib/text-attributes.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { CUT, FIXTURES } from "./edit-table-fixtures.js";

const lit = (string: string, part: string): Tau["text"] =>
  ({ string, attributes: [{ attribute: { name: "highlight", value: "yellow" }, range: { location: string.indexOf(part), length: part.length } }] });
const shown = (string: string, attributes: Tau["text"]["attributes"]) => attributes.map(({ range }) => string.slice(range.location, range.location + range.length));
const kept = (clip: Tau["text"], piece: string, first: "start" | "end" = "start") => shown(piece, attributesOfPiece(clip, piece, first));

describe("the highlights a piece keeps", () => {
  const clip = lit("One two, three four five.\n", "two, three four");
  it.each([
    ["the same text", "One two, three four five.\n", "start", ["two, three four"]],
    ["its start", "One two, three ", "start", ["two, three "]],
    ["its end", "three four five.\n", "end", ["three four"]],
    ["an end with none of them", "five.\n", "end", []],
    ["neither end", "two, three ", "start", []],
    ["both ends, a word between changed", "One two, tree four five.\n", "start", ["two, ", "four"]],
    ["both ends, a word between gone", "One two, four five.\n", "start", ["two, four"]],
    ["more words after it", "One two, three four five. Six seven.\n", "start", ["two, three four"]],
    ["no words", "\n", "start", []],
  ] as const)("%s", (_, piece, first, want) => expect(kept(clip, piece, first)).toEqual(want));

  it("a word said twice is taken from the end the piece holds", () => {
    expect(kept(lit("no yes no\n", "no"), "no\n", "end")).toEqual([]);
    expect(kept(lit("no yes no\n", "no"), "no\n", "start")).toEqual(["no"]);
  });
});

describe("replaceTau", () => {
  const cut = (light: string | undefined, specs: (a: NonNullable<Tau["audioSegment"]>) => TauSpec[], trim?: true) => {
    const doc = FIXTURES.plain();
    const tau = doc.compositions.find((c) => c.id === CUT)!.timeline.superTau.taus[0];
    tau.text = lit(tau.text.string, light ?? tau.text.string.trim());
    const a = tau.audioSegment!;
    const after = applyEdits(resolveProject(doc), [{ type: "replaceTau", tauId: tau.id, newTaus: specs(a), ...(trim ? { trim } : {}) }]);
    return after.doc.compositions.find((c) => c.id === CUT)!.timeline.superTau.taus.slice(0, specs(a).length).map((t) => [t.text.string.trim(), ...shown(t.text.string, t.text.attributes).map((s) => s.trim())]);
  };
  const span = (a: NonNullable<Tau["audioSegment"]>, from: number, to: number): TauSpec => ({ mediaRefId: a.mediaRefId, offset: asRef(a.offset + from), duration: to - from });

  it("a trim keeps them on the words left at the start or the end", () => {
    for (const [from, to] of [[0, 3], [2, 5]]) {
      const [[text, ...on]] = cut(undefined, (a) => [span(a, from, to)], true);
      expect(text).not.toBe("");
      expect(on).toEqual([text]);
    }
  });
  it("a trim of both edges at once writes the text anew", () => {
    const [[text, ...on]] = cut(undefined, (a) => [span(a, 1, 4)], true);
    expect(text).not.toBe("");
    expect(on).toEqual([]);
  });
  it("a split, in two or three, keeps them on every piece", () => {
    for (const cuts of [[0, 2, 5], [0, 1, 3, 5]]) {
      for (const [text, ...on] of cut(undefined, (a) => cuts.slice(1).map((to, i) => span(a, cuts[i], to)))) expect(on).toEqual([text]);
    }
  });
  it("a silence has none", () => {
    expect(cut(undefined, (a) => [span(a, 0, 2), { offset: asRef(0), duration: 1 }, span(a, 3, 5)]).map(([, ...on]) => on.length)).toEqual([1, 0, 1]);
  });
});
