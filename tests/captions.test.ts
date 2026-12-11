import { describe, it, expect } from "vitest";
import { planCaptionPages } from "../src/planner/captions";
import type { Token } from "../src/types/timeline";

function makeToken(text: string, startMs: number, endMs: number, displayText?: string): Token {
  return { text, startMs, endMs, ...(displayText !== undefined ? { displayText } : {}) };
}

describe("planCaptionPages", () => {
  it("groups tokens within 800ms into one page", () => {
    const tokens = [makeToken("Hello", 1000, 1200), makeToken("beautiful", 1200, 1500), makeToken("world", 1500, 1800)];

    const pages = planCaptionPages(tokens);
    expect(pages).toHaveLength(1);
    expect(pages[0].tokens).toHaveLength(3);
    expect(pages[0].startMs).toBe(1000);
    expect(pages[0].endMs).toBe(1800);
  });

  it("splits into multiple pages when enough tokens are present", () => {
    // createTikTokStyleCaptions splits by text density, not time gaps
    const words = "The quick brown fox jumps over the lazy dog".split(" ");
    const tokens = words.map((w, i) => makeToken(w, i * 500, (i + 1) * 500));

    const pages = planCaptionPages(tokens);
    expect(pages.length).toBeGreaterThanOrEqual(2);
    // All tokens should be covered across pages
    const totalTokens = pages.reduce((sum, p) => sum + p.tokens.length, 0);
    expect(totalTokens).toBe(tokens.length);
  });

  it("hidden rewrite tokens get empty displayText in pages", () => {
    const tokens = [
      makeToken("Hello", 1000, 1200),
      makeToken("um", 1200, 1400, ""), // hidden rewrite
      makeToken("world", 1400, 1600),
    ];

    const pages = planCaptionPages(tokens);
    expect(pages.length).toBeGreaterThanOrEqual(1);
    // The hidden token should be included for timing but with empty displayText
    const allPageTokens = pages.flatMap((p) => p.tokens);
    const hiddenToken = allPageTokens.find((t) => t.text === "um");
    expect(hiddenToken).toBeDefined();
    expect(hiddenToken!.displayText).toBe("");
  });

  it("single token produces one page", () => {
    const tokens = [makeToken("Hello", 1000, 1500)];

    const pages = planCaptionPages(tokens);
    expect(pages).toHaveLength(1);
    expect(pages[0].tokens).toHaveLength(1);
    expect(pages[0].text).toContain("Hello");
    expect(pages[0].startMs).toBe(1000);
    expect(pages[0].endMs).toBe(1500);
  });

  it("page text reflects displayText when set", () => {
    const tokens = [makeToken("gonna", 1000, 1200, "going to"), makeToken("work", 1200, 1500)];

    const pages = planCaptionPages(tokens);
    expect(pages[0].text).toContain("going to");
  });

  it("computes longestWordText per page", () => {
    const tokens = [makeToken("Hi", 1000, 1200), makeToken("beautiful", 1200, 1500), makeToken("world", 1500, 1800)];

    const pages = planCaptionPages(tokens);
    expect(pages[0].longestWordText).toBe("beautiful");
  });

  it("longestWordText uses displayText when set", () => {
    const tokens = [makeToken("gonna", 1000, 1200, "going to"), makeToken("work", 1200, 1500)];

    const pages = planCaptionPages(tokens);
    expect(pages[0].longestWordText).toBe("going to");
  });
});
