import { describe, it, expect } from "vitest";
import { splitHyphens, normalizeWord } from "../lib/build/match-quote.js";

describe("splitHyphens", () => {
  it("hyphens/dashes become word boundaries", () => {
    expect(splitHyphens("perhaps the best-known success")).toBe("perhaps the best known success");
    expect(splitHyphens("tic-tac-toe")).toBe("tic tac toe");
    expect(splitHyphens("state—of—the—art and em–dash")).toBe("state of the art and em dash");
  });
  it("hyphen-free text is unchanged", () => {
    const s = "no dashes here at all";
    expect(splitHyphens(s)).toBe(s);
  });
  it("composes with normalizeWord to match the glued STT token word-by-word", () => {
    const draftTokens = splitHyphens("best known").split(/\s+/).map(normalizeWord);
    const sttTokens = splitHyphens("best-known").split(/\s+/).map(normalizeWord);
    expect(sttTokens).toEqual(draftTokens);
  });
});
