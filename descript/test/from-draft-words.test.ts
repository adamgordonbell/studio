/** from-draft — a draft's words, as the build plays them, under the composition's names. */
import { describe, it, expect } from "vitest";
import { draftWords } from "../lib/comp-roundtrip/from-draft.js";

describe("draftWords", () => {
  const words = (draft: string) => draftWords(draft, new Map([["sam", "Sam"]]), new Set()).map((w) => w.t);

  it("a struck word, a comment and an anchor are not words; a join and a leading ... are not either", () => {
    expect(words("> Sam: ... one ~~two~~ three <!-- four --> five ... six {@1:02}\n")).toEqual(["one", "three", "five", "six"]);
  });

  it("a line struck out whole and a line inside a comment say nothing", () => {
    expect(words("~~> Sam: one two~~\n\n<!--\n> Sam: three\n-->\n\n> Sam: four\n")).toEqual(["four"]);
  });

  it("a speaker the composition does not have is reported", () => {
    const unknown = new Set<string>();
    draftWords("> Lee: hello\n", new Map([["sam", "Sam"]]), unknown);
    expect([...unknown]).toEqual(["Lee"]);
  });
});
