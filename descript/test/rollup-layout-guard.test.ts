/**
 * The app's truncating energy layout ("app-truncating", lib/resolve-formatted-words.ts
 * EnergyLayout) is kept for the tests that pin the app-written fixtures, nothing else. Every
 * roll-up a tool writes is ours. This fails if a file under lib/, cli/ or client/ other than the
 * one that defines the layout names it.
 */
import { describe, it, expect } from "vitest";
import { ourText } from "./our-files.js";

const DEFINES = "lib/resolve-formatted-words.ts";

const source = ourText("lib/**", "cli/**", "client/**");

describe("the app's energy layout stays in tests", () => {
  it("nothing under lib/, cli/ or client/ asks for it", () => {
    const hits = Object.keys(source).filter((p) => p !== DEFINES && source[p].includes("app-truncating"));
    expect(hits).toEqual([]);
  });
  it("the file that defines it still does (so this guard is looking for the right name)", () => {
    expect(source[DEFINES]).toContain('"app-truncating"');
  });
});
