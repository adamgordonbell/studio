import { describe, it, expect } from "vitest";
import { analyze } from "../src/analyze";
import type { TranscriptCaption } from "../src/compiler/resolve";

function makeTranscript(words: string[], startMs = 0, gapMs = 500): TranscriptCaption[] {
  return words.map((text, i) => ({
    text,
    startMs: startMs + i * gapMs,
    endMs: startMs + i * gapMs + gapMs - 10,
    timestampMs: startMs + i * gapMs,
    confidence: 0.99,
  }));
}

describe("analyze", () => {
  it("bold referenced by cue → used", () => {
    const script = ["VIDEO host.mp4", "", "We need **fast** builds.", '> [1]: title "Fast"'].join("\n") + "\n";
    const transcript = makeTranscript(["We", "need", "fast", "builds."]);

    const result = analyze(script, transcript);
    const anchor = result.phrases[0].anchors[0];

    expect(anchor.used).toBe(true);
    expect(anchor.reasons).toContain("referenced by cue");
  });

  it("bold unreferenced → unused", () => {
    const script =
      ["VIDEO host.mp4", "", "We need **fast** builds and **reliable** tests.", '> [2]: title "Reliable"'].join("\n") +
      "\n";
    const transcript = makeTranscript(["We", "need", "fast", "builds", "and", "reliable", "tests."]);

    const result = analyze(script, transcript);
    const anchors = result.phrases[0].anchors;

    expect(anchors[0].used).toBe(false); // "fast" — no cue
    expect(anchors[1].used).toBe(true); // "reliable" — cue [2]
    expect(anchors[1].reasons).toContain("referenced by cue");
  });

  it("rewrite unreferenced, captions on → used (display effect)", () => {
    const script = ["VIDEO host.mp4", "", "I asked [Hal|🤖] about this topic."].join("\n") + "\n";
    const transcript = makeTranscript(["I", "asked", "Hal", "about", "this", "topic."]);

    const result = analyze(script, transcript);
    const anchor = result.phrases[0].anchors[0];

    expect(anchor.type).toBe("rewrite");
    expect(anchor.used).toBe(true);
    expect(anchor.reasons).toContain("display effect (captions on)");
  });

  it("rewrite unreferenced, captions off → unused", () => {
    const script =
      ["VIDEO host.mp4", "", "> captions off", "", "[Right?|] This is captions-off mode."].join("\n") + "\n";
    const transcript = makeTranscript(["Right?", "This", "is", "captions-off", "mode."]);

    const result = analyze(script, transcript);
    const anchor = result.phrases[0].anchors[0];

    expect(anchor.type).toBe("rewrite");
    expect(anchor.used).toBe(false);
  });

  it("rewrite referenced, captions off → used", () => {
    const script =
      ["VIDEO host.mp4", "", "> captions off", "", "[Hal|🤖] does things.", "> [1]: sfx resources/beep.mp3"].join(
        "\n",
      ) + "\n";
    const transcript = makeTranscript(["Hal", "does", "things."]);

    const result = analyze(script, transcript);
    const anchor = result.phrases[0].anchors[0];

    expect(anchor.type).toBe("rewrite");
    expect(anchor.used).toBe(true);
    expect(anchor.reasons).toContain("referenced by cue");
  });

  it("sequence verb → referenced anchors used", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "**Step** **two** in the process.",
        '> [1]: sequence "Step One"',
        '> [2]: sequence "Step Two"',
      ].join("\n") + "\n";
    const transcript = makeTranscript(["Step", "two", "in", "the", "process."]);

    const result = analyze(script, transcript);
    const anchors = result.phrases[0].anchors;

    expect(anchors).toHaveLength(2);
    expect(anchors[0].used).toBe(true);
    expect(anchors[0].reasons).toContain("referenced by cue");
    expect(anchors[1].used).toBe(true);
    expect(anchors[1].reasons).toContain("referenced by cue");
  });

  it("explicit captions off overrides default → rewrite unused", () => {
    const script = ["VIDEO host.mp4", "", "I asked [Hal|🤖] about this topic.", "> captions off"].join("\n") + "\n";
    const transcript = makeTranscript(["I", "asked", "Hal", "about", "this", "topic."]);

    const result = analyze(script, transcript);
    const anchor = result.phrases[0].anchors[0];

    expect(anchor.type).toBe("rewrite");
    expect(anchor.used).toBe(false);
  });

  it("mixed bold + rewrite, captions off → both unused when unreferenced", () => {
    const script =
      ["VIDEO host.mp4", "", "> captions off", "", "[Hal|🤖] talked about **speed** today."].join("\n") + "\n";
    const transcript = makeTranscript(["Hal", "talked", "about", "speed", "today."]);

    const result = analyze(script, transcript);
    const anchors = result.phrases[0].anchors;

    expect(anchors).toHaveLength(2);
    expect(anchors[0]).toMatchObject({ type: "rewrite", used: false });
    expect(anchors[1]).toMatchObject({ type: "bold", used: false });
  });

  it("italic unreferenced → used: an italic phrase is a deck click", () => {
    const script = ["VIDEO host.mp4", "", "We need _fast_ builds."].join("\n") + "\n";
    const transcript = makeTranscript(["We", "need", "fast", "builds."]);

    const result = analyze(script, transcript);
    const anchor = result.phrases[0].anchors[0];

    expect(anchor.type).toBe("italic");
    expect(anchor.used).toBe(true);
    expect(anchor.reasons).toContain("deck click");
  });

  it("underline referenced by cue → used", () => {
    const script = ["VIDEO host.mp4", "", "We need __fast__ builds.", '> [1]: title "Fast"'].join("\n") + "\n";
    const transcript = makeTranscript(["We", "need", "fast", "builds."]);

    const result = analyze(script, transcript);
    const anchor = result.phrases[0].anchors[0];

    expect(anchor.type).toBe("underline");
    expect(anchor.used).toBe(true);
    expect(anchor.reasons).toContain("referenced by cue");
  });

  it("mixed bold + italic + underline usage", () => {
    const script =
      ["VIDEO host.mp4", "", "_first_ then **second** and __third__ word.", '> [2]: title "Second"'].join("\n") + "\n";
    const transcript = makeTranscript(["first", "then", "second", "and", "third", "word."]);

    const result = analyze(script, transcript);
    const anchors = result.phrases[0].anchors;

    expect(anchors).toHaveLength(3);
    expect(anchors[0]).toMatchObject({ type: "italic", used: true });
    expect(anchors[1]).toMatchObject({ type: "bold", used: true });
    expect(anchors[2]).toMatchObject({ type: "underline", used: false });
  });

  it("overlapping ranges: each anchor tracked independently", () => {
    // **here __are some** words__ — bold [1] used, underline [2] unused
    const script = ["VIDEO host.mp4", "", "**here __are some** words__ more.", '> [1]: title "X"'].join("\n") + "\n";
    const transcript = makeTranscript(["here", "are", "some", "words", "more."]);

    const result = analyze(script, transcript);
    const anchors = result.phrases[0].anchors;

    expect(anchors).toHaveLength(2);
    expect(anchors[0]).toMatchObject({ type: "bold", word: "here are some", used: true });
    expect(anchors[0].reasons).toContain("referenced by cue");
    expect(anchors[1]).toMatchObject({ type: "underline", word: "are some words", used: false });
  });

  it("mixed used/unused — only middle anchor has cue", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "Use **feature** flags and **canary** deploys for **safe** releases.",
        '> [2]: title "Canary"',
      ].join("\n") + "\n";
    const transcript = makeTranscript([
      "Use",
      "feature",
      "flags",
      "and",
      "canary",
      "deploys",
      "for",
      "safe",
      "releases.",
    ]);

    const result = analyze(script, transcript);
    const anchors = result.phrases[0].anchors;

    expect(anchors).toHaveLength(3);
    expect(anchors[0].used).toBe(false); // "feature" — no cue
    expect(anchors[1].used).toBe(true); // "canary" — cue [2]
    expect(anchors[2].used).toBe(false); // "safe" — no cue
  });
});

// Panel directive tests removed — panel directive has been replaced by verbs.

// --- Redundant directives ---
//
// Directives that repeat unchanged from the previous phrase. Removing these
// reduces script clutter without changing the rendered output.

describe("analyze — redundant directives", () => {
  it("flags directive repeated across consecutive same-mode phrases", () => {
    // Two tiktok phrases both set captions off — second is redundant
    const script =
      ["VIDEO host.mp4", "", "First phrase here.", "> captions off", "", "Second phrase here.", "> captions off"].join(
        "\n",
      ) + "\n";
    const transcript = makeTranscript(["First", "phrase", "here.", "Second", "phrase", "here."]);

    const result = analyze(script, transcript);

    expect(result.phrases[1].redundantDirectives).toContainEqual({
      name: "captions",
      value: "off",
      reason: "unchanged from previous phrase",
    });
  });

  it("flags logo repeated after same mode switch", () => {
    // Two sections with same logo — second logo is redundant because
    // value hasn't changed.
    const script =
      [
        "VIDEO host.mp4",
        "",
        "> logo watermark.png",
        "",
        "First phrase.",
        "",
        "Second phrase.",
        "> logo watermark.png",
      ].join("\n") + "\n";
    const transcript = makeTranscript(["First", "phrase.", "Second", "phrase."]);

    const result = analyze(script, transcript);

    expect(result.phrases[1].redundantDirectives).toContainEqual({
      name: "logo",
      value: "watermark.png",
      reason: "unchanged from previous phrase",
    });
  });

  it("does not flag directive that changes value", () => {
    const script =
      ["VIDEO host.mp4", "", "First phrase.", "> bg #2B3A67", "", "Second phrase.", "> bg #1a1a2e"].join("\n") + "\n";
    const transcript = makeTranscript(["First", "phrase.", "Second", "phrase."]);

    const result = analyze(script, transcript);

    const redundant = result.phrases[1].redundantDirectives ?? [];
    expect(redundant.filter((d: any) => d.name === "bg")).toHaveLength(0);
  });
});
