/** word-key — the one word-comparison rule, held to the table the Python side shares. */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tokenKey, wordKey, wordKeys } from "../lib/word-key.js";

const TABLE = JSON.parse(readFileSync(join(__dirname, "..", "..", "episode-format", "conformance", "words", "word-keys.json"), "utf8")) as { cases: { text: string; keys: string[] }[] };

describe("wordKeys: episode-format/conformance/words/word-keys.json", () => {
  for (const c of TABLE.cases) it(JSON.stringify(c.text), () => expect(wordKeys(c.text)).toEqual(c.keys));
});

describe("wordKey / tokenKey", () => {
  it("an apostrophe inside a word is kept, one at its edge is not", () => {
    expect(wordKey("we're")).not.toBe(wordKey("were"));
    expect(wordKey("'Cause")).toBe(wordKey("Cause"));
    expect(wordKey("players'")).toBe("players");
    expect(wordKey("didn’t")).toBe(wordKey("didn't"));
  });

  it("a token that stays one unit runs its words' keys together", () => {
    expect(tokenKey("well-known")).toBe("wellknown");
    expect(tokenKey("'Cause,")).toBe("cause");
    expect(tokenKey("—")).toBe("");
  });
});

describe("the comparers that moved onto the rule", async () => {
  const { compareWords } = await import("../lib/lint/rules/comp-draft-missing.js");
  const { tokensForVerify } = await import("../lib/build/roundtrip-verify.js");
  const { normalizeWord, splitHyphens } = await import("../lib/build/match-quote.js");
  const text = "'Cause we’re well-known, players' $1,500 — um";
  const keys = wordKeys(text);

  it("lint, build and verify key a text the same way (verify drops fillers)", () => {
    expect(compareWords(text)).toEqual(keys);
    expect(splitHyphens(text).split(/\s+/).map(normalizeWord).filter(Boolean)).toEqual(keys);
    expect(tokensForVerify(text)).toEqual(keys.filter((k) => k !== "um"));
  });

  it("an apostrophe inside a word counts to the verify now", () => {
    expect(tokensForVerify("we're")).not.toEqual(tokensForVerify("were"));
  });
});
