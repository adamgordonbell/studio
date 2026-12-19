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
