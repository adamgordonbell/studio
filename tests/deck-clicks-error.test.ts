import { describe, expect, it } from "vitest";
import { DeckClicksError } from "../src/deck/browser";

describe("DeckClicksError", () => {
  it("says why a script reaches past a slide's clicks and what to do", () => {
    const e = new DeckClicksError(["slide 4 has 2 clicks, the script reaches click 5"]);
    expect(e.message).toContain("slide 4 has 2 clicks");
    expect(e.message).toContain("clicks: <n>");
  });
  it("leaves other problems alone", () => {
    expect(new DeckClicksError(["slide 30: the deck has 29 slides"]).message).not.toContain("clicks: <n>");
  });
});
