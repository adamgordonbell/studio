import { describe, it, expect } from "vitest";
import { normalizeScript, stripUnusedAnchors } from "../src/normalize";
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

describe("normalize", () => {
  it("converts dur= to a range anchor", () => {
    const script =
      ["VIDEO host.mp4", "", "Check out **this** great feature today.", '> [1]: title "Feature" dur=2'].join("\n") +
      "\n";

    // Words: Check(0-490) out(500-990) this(1000-1490) great(1500-1990) feature(2000-2490) today.(2500-2990)
    // Anchor on "this" at 1000ms. dur=2 → effectiveEnd = 1000 + 2000 = 3000ms
    // Last token by endMs closest to 3000ms → "today." (endMs=2990)
    const transcript = makeTranscript(["Check", "out", "this", "great", "feature", "today."]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBe(1);
    expect(result.warnings).toHaveLength(0);

    // Bold should span from "this" through "today."
    expect(result.script).toContain("**this great feature today.**");
    // dur= should be removed from the cue line
    expect(result.script).not.toContain("dur=");
  });

  it("absorbs negative pad= by moving the bold start earlier", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "We need to talk about **this** important topic right now.",
        '> [1]: title "Topic" dur=3 pad=-1',
      ].join("\n") + "\n";

    // Words: We(0-490) need(500-990) to(1000-1490) talk(1500-1990) about(2000-2490)
    //        this(2500-2990) important(3000-3490) topic(3500-3990) right(4000-4490) now.(4500-4990)
    // Anchor on "this" at 2500ms. pad=-1 → effectiveStart = 2500 - 1000 = 1500ms
    // effectiveEnd = 1500 + 3000 = 4500ms
    // First token: closest startMs to 1500ms → "talk" (idx 3, startMs=1500)
    // Last token: closest endMs to 4500ms → "right" (idx 8, endMs=4490)
    const transcript = makeTranscript([
      "We",
      "need",
      "to",
      "talk",
      "about",
      "this",
      "important",
      "topic",
      "right",
      "now.",
    ]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBe(1);
    expect(result.warnings).toHaveLength(0);
    expect(result.script).toContain("**talk about this important topic right**");
    expect(result.script).not.toContain("dur=");
    expect(result.script).not.toContain("pad=");
  });

  it("absorbs positive pad= by moving the bold start later", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "We **really** need to understand this concept well today.",
        '> [1]: title "Concept" dur=2 pad=1',
      ].join("\n") + "\n";

    // Words: We(0-490) really(500-990) need(1000-1490) to(1500-1990)
    //        understand(2000-2490) this(2500-2990) concept(3000-3490) well(3500-3990) today.(4000-4490)
    // Anchor on "really" at 500ms. pad=1 → effectiveStart = 500 + 1000 = 1500ms
    // effectiveEnd = 1500 + 2000 = 3500ms
    // First token: closest startMs to 1500ms → "to" (idx 3, startMs=1500)
    // Last token: closest endMs to 3500ms → "concept" (idx 6, endMs=3490)
    const transcript = makeTranscript([
      "We",
      "really",
      "need",
      "to",
      "understand",
      "this",
      "concept",
      "well",
      "today.",
    ]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBe(1);
    expect(result.warnings).toHaveLength(0);
    expect(result.script).toContain("**to understand this concept**");
    expect(result.script).not.toContain("dur=");
    expect(result.script).not.toContain("pad=");
  });

  it("warns when dur= exceeds all reachable phrases", () => {
    const script =
      ["VIDEO host.mp4", "", "First **phrase** here.", '> [1]: title "X" dur=10', "", "Second phrase there."].join(
        "\n",
      ) + "\n";

    // Words phrase 1: First(0-490) phrase(500-990) here.(1000-1490)
    // Words phrase 2: Second(1500-1990) phrase(2000-2490) there.(2500-2990)
    // Anchor on "phrase" at 500ms. dur=10 → effectiveEnd = 500 + 10000 = 10500ms
    // After combining, the single phrase endMs is 2990ms. dur=10 still exceeds → warn.
    const transcript = makeTranscript(["First", "phrase", "here.", "Second", "phrase", "there."]);

    const result = normalizeScript(script, transcript);

    // Phrases get combined (valid), but dur=10 still exceeds combined phrase → warning
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0].reason).toContain("phrase boundary");
    expect(result.script).toContain("dur=10");
  });

  it("leaves actions without dur= unchanged", () => {
    const script = ["VIDEO host.mp4", "", "Check **this feature** out.", '> [1]: title "Feature"'].join("\n") + "\n";

    const transcript = makeTranscript(["Check", "this", "feature", "out."]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBe(0);
    expect(result.warnings).toHaveLength(0);
    // Script unchanged
    expect(result.script).toBe(script);
  });

  it("handles single-word anchor where dur covers just that word", () => {
    const script =
      ["VIDEO host.mp4", "", "Check out **this** feature.", '> [1]: title "Feature" dur=0.4'].join("\n") + "\n";

    // Words: Check(0-490) out(500-990) this(1000-1490) feature.(1500-1990)
    // Anchor on "this" at 1000ms. dur=0.4 → effectiveEnd = 1000 + 400 = 1400ms
    // Last token by endMs closest to 1400ms → "this" (endMs=1490)
    // This is just the anchor word itself → remove dur= but keep single-word bold
    const transcript = makeTranscript(["Check", "out", "this", "feature."]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBe(1);
    expect(result.script).toContain("**this**");
    expect(result.script).not.toContain("dur=");
  });

  it("preserves other cue parameters when removing dur=/pad=", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "Look at **this** beautiful image right here today.",
        "> [1]: img resources/photo.jpg dur=2 pos=center anim=slide-down",
      ].join("\n") + "\n";

    // dur=2 → effectiveEnd = 1000 + 2000 = 3000ms
    const transcript = makeTranscript(["Look", "at", "this", "beautiful", "image", "right", "here", "today."]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBe(1);
    expect(result.script).toContain("pos=center");
    expect(result.script).toContain("anim=slide-down");
    expect(result.script).not.toContain("dur=");
  });

  it("preserves other bold anchors when expanding one", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "Use **feature** flags. Use **canary** deploys to send new code.",
        "> [1]: sfx resources/ding.mp3",
        '> [2]: title "Canary" dur=2',
      ].join("\n") + "\n";

    // Words: Use(0) feature(500) flags.(1000) Use(1500) canary(2000) deploys(2500) to(3000) send(3500) new(4000) code.(4500)
    // Anchor [1] on "feature" at 500ms, Anchor [2] on "canary" at 2000ms
    // dur=2 on [2] → effectiveEnd = 2000 + 2000 = 4000ms → covers "canary deploys to send"
    const transcript = makeTranscript([
      "Use",
      "feature",
      "flags.",
      "Use",
      "canary",
      "deploys",
      "to",
      "send",
      "new",
      "code.",
    ]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBe(1);
    // The first bold anchor **feature** must be preserved
    expect(result.script).toContain("**feature**");
    // The second anchor should be expanded
    expect(result.script).toContain("**canary deploys to send**");
    expect(result.script).not.toContain("dur=");
  });

  it("handles multiple non-overlapping cues on the same phrase", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "We need **fast** builds and then **reliable** tests every single day.",
        '> [1]: title "Fast" dur=1',
        '> [2]: title "Reliable" dur=1',
      ].join("\n") + "\n";

    // Words: We(0) need(500) fast(1000) builds(1500) and(2000) then(2500)
    //        reliable(3000) tests(3500) every(4000) single(4500) day.(5000)
    // [1] dur=1 → 1000+1000=2000 → covers fast, builds (indices 2-3, no overlap with "reliable" at idx 6)
    // [2] dur=1 → 3000+1000=4000 → covers reliable, tests (indices 6-7, no overlap with fast at idx 2)
    const transcript = makeTranscript([
      "We",
      "need",
      "fast",
      "builds",
      "and",
      "then",
      "reliable",
      "tests",
      "every",
      "single",
      "day.",
    ]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBe(2);
    expect(result.script).not.toContain("dur=");
    expect(result.script).toContain("**fast builds**");
    expect(result.script).toContain("**reliable tests**");
  });

  it("aligns correctly when punctuation splits line words from transcript tokens", () => {
    // Real-world case: line has **flags**. (period outside bold) but transcript has "flags."
    // The chunk parser sees "flags" and "." as separate words, but the transcript has one token.
    // The alignment must handle this so bold placement uses correct token indices.
    const script =
      [
        "VIDEO host.mp4",
        "",
        "Use **feature flags**. Use **canary deploys** to send new code to users.",
        "> [1]: sfx resources/ding.mp3",
        "> [2]: fullscreen resources/img/canary.webp dur=1.5",
      ].join("\n") + "\n";

    // Transcript tokens: Use(0) feature(500) flags.(1000) Use(1500) canary(2000) deploys(2500) to(3000) send(3500) new(4000) code(4500) to(5000) users.(5500)
    // Anchor [2] on "canary deploys" at 2000ms, endMs=2990
    // dur=1.5 → effectiveEnd = 2000 + 1500 = 3500ms
    // Closest endMs to 3500ms → "to" (token 6, endMs=3490)
    // Bold should cover tokens 4-6: "canary deploys to"
    const transcript = makeTranscript([
      "Use",
      "feature",
      "flags.",
      "Use",
      "canary",
      "deploys",
      "to",
      "send",
      "new",
      "code",
      "to",
      "users.",
    ]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBe(1);
    // "feature flags" bold must be preserved (different anchor group)
    expect(result.script).toContain("**feature flags**");
    // Canary anchor expanded — should NOT start at "Use" due to punctuation misalignment
    expect(result.script).toContain("**canary deploys to**");
    expect(result.script).not.toContain("dur=");
  });

  it("handles rewrite segments in the phrase line", () => {
    // Rewrite [Hal|🤖] creates anchor [1], bold **this** creates anchor [2]
    const script =
      [
        "VIDEO host.mp4",
        "",
        "I asked [Hal|🤖] about **this** important topic right here.",
        '> [2]: title "Topic" dur=1.5',
      ].join("\n") + "\n";

    // Words: I(0) asked(500) Hal,(1000) about(1500) this(2000) important(2500) topic(3000) right(3500) here.(4000)
    // Anchor [2] on "this" at 2000ms. dur=1.5 → effectiveEnd = 2000 + 1500 = 3500ms
    // Closest endMs to 3500ms → "topic" (token 6, endMs=3490)
    const transcript = makeTranscript(["I", "asked", "Hal,", "about", "this", "important", "topic", "right", "here."]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBe(1);
    // Rewrite segment must be preserved verbatim
    expect(result.script).toContain("[Hal|🤖]");
    expect(result.script).toContain("**this important topic**");
    expect(result.script).not.toContain("dur=");
  });

  it("expands an existing multi-word bold further", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "We need to **roll it back** before things get worse today.",
        '> [1]: title "Rollback" dur=3',
      ].join("\n") + "\n";

    // Words: We(0) need(500) to(1000) roll(1500) it(2000) back(2500) before(3000) things(3500) get(4000) worse(4500) today.(5000)
    // Anchor on "roll it back" at 1500ms, endMs=2990
    // dur=3 → effectiveEnd = 1500 + 3000 = 4500ms
    // Closest endMs to 4500ms → "worse" (token 9, endMs=4990) or "get" (token 8, endMs=4490)
    // 4490 is closer to 4500 than 4990 → token 8 "get"
    const transcript = makeTranscript([
      "We",
      "need",
      "to",
      "roll",
      "it",
      "back",
      "before",
      "things",
      "get",
      "worse",
      "today.",
    ]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBe(1);
    // Should expand from "roll" through "get"
    expect(result.script).toContain("**roll it back before things get**");
    expect(result.script).not.toContain("dur=");
  });

  it("skips when expanded range overlaps another anchor", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "**Facebook** uses static analysis to flag **thousands** of issues each year.",
        "> [1]: fullscreen resources/bg.jpg dur=6",
        "> [2]: sfx resources/ding.mp3",
      ].join("\n") + "\n";

    // Anchor [1] on "Facebook" at 0ms. dur=6 → end 6000ms → covers entire phrase
    // including "thousands" which is anchor [2]'s bold. Should skip.
    const transcript = makeTranscript([
      "Facebook",
      "uses",
      "static",
      "analysis",
      "to",
      "flag",
      "thousands",
      "of",
      "issues",
      "each",
      "year.",
    ]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBe(0);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0].reason).toContain("overlap");
  });
});

describe("stripUnusedAnchors", () => {
  it("strips unused bold anchor and renumbers cue indices", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "We need **fast** builds and **reliable** tests every day.",
        '> [2]: title "Reliable"',
      ].join("\n") + "\n";
    const transcript = makeTranscript(["We", "need", "fast", "builds", "and", "reliable", "tests", "every", "day."]);
    const analysis = analyze(script, transcript);

    const result = stripUnusedAnchors(script, analysis);

    expect(result.stripped).toBe(1);
    expect(result.script).toContain("We need fast builds and **reliable** tests every day.");
    expect(result.script).toContain('> [1]: title "Reliable"');
    expect(result.script).not.toContain("> [2]:");
  });

  it("preserves used bold anchor", () => {
    const script = ["VIDEO host.mp4", "", "We need **fast** builds.", '> [1]: title "Fast"'].join("\n") + "\n";
    const transcript = makeTranscript(["We", "need", "fast", "builds."]);
    const analysis = analyze(script, transcript);

    const result = stripUnusedAnchors(script, analysis);

    expect(result.stripped).toBe(0);
    expect(result.script).toContain("**fast**");
    expect(result.script).toContain('> [1]: title "Fast"');
  });

  it("preserves rewrite anchors when captions are on", () => {
    const script =
      ["VIDEO host.mp4", "", "I asked [Hal|🤖] about **this** topic.", '> [2]: title "Topic"'].join("\n") + "\n";
    const transcript = makeTranscript(["I", "asked", "Hal", "about", "this", "topic."]);
    const analysis = analyze(script, transcript);

    const result = stripUnusedAnchors(script, analysis);

    // Rewrite [Hal|🤖] is anchor [1], unreferenced but has display effect (captions on)
    expect(result.stripped).toBe(0);
    expect(result.script).toContain("[Hal|🤖]");
    expect(result.script).toContain("**this**");
    expect(result.script).toContain('> [2]: title "Topic"');
  });

  it("strips unused rewrite when captions are off and renumbers cues", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "> captions off",
        "",
        "Check out **this** feature. [Right?|]",
        '> [1]: title "Feature"',
      ].join("\n") + "\n";
    const transcript = makeTranscript(["Check", "out", "this", "feature.", "Right?"]);
    const analysis = analyze(script, transcript);

    const result = stripUnusedAnchors(script, analysis);

    // [Right?|] is anchor [2], captions off → unused → stripped to plain text
    expect(result.stripped).toBe(1);
    expect(result.script).toContain("Check out **this** feature. Right?");
    expect(result.script).not.toContain("[Right?|]");
    expect(result.script).toContain('> [1]: title "Feature"');
  });

  it("strips unused bold when phrase has no cues", () => {
    const script = ["VIDEO host.mp4", "", "You've heard of this **blameless** postmortems."].join("\n") + "\n";
    const transcript = makeTranscript(["You've", "heard", "of", "this", "blameless", "postmortems."]);
    const analysis = analyze(script, transcript);

    const result = stripUnusedAnchors(script, analysis);

    expect(result.stripped).toBe(1);
    expect(result.script).toContain("You've heard of this blameless postmortems.");
    expect(result.script).not.toContain("**");
  });

  it("strips unused italic anchor", () => {
    const script = ["VIDEO host.mp4", "", "We need _fast_ builds."].join("\n") + "\n";
    const transcript = makeTranscript(["We", "need", "fast", "builds."]);
    const analysis = analyze(script, transcript);

    const result = stripUnusedAnchors(script, analysis);

    expect(result.stripped).toBe(1);
    expect(result.script).toContain("We need fast builds.");
    expect(result.script).not.toContain("_");
  });

  it("strips unused underline anchor", () => {
    const script = ["VIDEO host.mp4", "", "We need __fast__ builds."].join("\n") + "\n";
    const transcript = makeTranscript(["We", "need", "fast", "builds."]);
    const analysis = analyze(script, transcript);

    const result = stripUnusedAnchors(script, analysis);

    expect(result.stripped).toBe(1);
    expect(result.script).toContain("We need fast builds.");
    expect(result.script).not.toContain("__");
  });

  it("strips unused italic but keeps used bold, renumbers cues", () => {
    const script =
      ["VIDEO host.mp4", "", "Use _feature_ flags and **canary** deploys.", '> [2]: title "Canary"'].join("\n") + "\n";
    const transcript = makeTranscript(["Use", "feature", "flags", "and", "canary", "deploys."]);
    const analysis = analyze(script, transcript);

    const result = stripUnusedAnchors(script, analysis);

    expect(result.stripped).toBe(1);
    expect(result.script).toContain("Use feature flags and **canary** deploys.");
    expect(result.script).toContain('> [1]: title "Canary"');
  });

  it("strips only unused bold on a line with mixed used + unused, renumbers cues", () => {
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
    const analysis = analyze(script, transcript);

    const result = stripUnusedAnchors(script, analysis);

    expect(result.stripped).toBe(2);
    expect(result.script).toContain("Use feature flags and **canary** deploys for safe releases.");
    expect(result.script).toContain('> [1]: title "Canary"');
  });
});

describe("normalize — integration", () => {
  it("combine eliminates dur= end-to-end", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "**Facebook** uses static analysis.",
        "> [1]: fullscreen resources/bg.jpg dur=6",
        "",
        "They flag thousands of issues each year.",
      ].join("\n") + "\n";
    const transcript = makeTranscript([
      "Facebook",
      "uses",
      "static",
      "analysis.",
      "They",
      "flag",
      "thousands",
      "of",
      "issues",
      "each",
      "year.",
    ]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBeGreaterThanOrEqual(1);
    expect(result.script).toContain("**Facebook** uses static analysis. They flag thousands of issues each year.");
    expect(result.script).not.toContain("dur=");
  });

  it("combine eliminates pad= end-to-end", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "Set up your pipeline first.",
        "",
        "Then **deploy** to production.",
        '> [1]: title "Deploy" pad=-1',
      ].join("\n") + "\n";
    const transcript = makeTranscript([
      "Set",
      "up",
      "your",
      "pipeline",
      "first.",
      "Then",
      "deploy",
      "to",
      "production.",
    ]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBeGreaterThanOrEqual(1);
    expect(result.script).toContain("Set up your pipeline first. Then **deploy** to production.");
    expect(result.script).not.toContain("pad=");
  });

  it("combine + dir strip together", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "**Facebook** uses static analysis.",
        "> [1]: fullscreen resources/bg.jpg dur=6",
        "",
        "They flag thousands of issues each year.",
      ].join("\n") + "\n";
    const transcript = makeTranscript([
      "Facebook",
      "uses",
      "static",
      "analysis.",
      "They",
      "flag",
      "thousands",
      "of",
      "issues",
      "each",
      "year.",
    ]);

    const result = normalizeScript(script, transcript);

    // phrase combine + dur strip should happen
    expect(result.changed).toBeGreaterThanOrEqual(1);
    expect(result.script).toContain("**Facebook** uses static analysis. They flag thousands of issues each year.");
    expect(result.script).not.toContain("dur=");
  });

  it("combine with anchor renumbering end-to-end", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "We need **fast** builds.",
        '> [1]: title "Fast"',
        "",
        "And **reliable** tests every day.",
        '> [1]: title "Reliable" pad=-1',
      ].join("\n") + "\n";
    const transcript = makeTranscript(["We", "need", "fast", "builds.", "And", "reliable", "tests", "every", "day."]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBeGreaterThanOrEqual(1);
    expect(result.script).toContain("We need **fast** builds. And **reliable** tests every day.");
    expect(result.script).toContain('> [1]: title "Fast"');
    expect(result.script).toContain('> [2]: title "Reliable"');
    expect(result.script).not.toContain("pad=");
  });

  it("full pipeline: strip + combine + convert", () => {
    // Script with: unused bold AND combinable phrases
    const script =
      [
        "VIDEO host.mp4",
        "",
        "We need **fast** builds and **reliable** tests.",
        '> [2]: title "Reliable"',
        "",
        "**Facebook** uses static analysis.",
        "> [1]: fullscreen resources/bg.jpg dur=6",
        "",
        "They flag thousands of issues each year.",
      ].join("\n") + "\n";
    const transcript = makeTranscript([
      "We",
      "need",
      "fast",
      "builds",
      "and",
      "reliable",
      "tests.",
      "Facebook",
      "uses",
      "static",
      "analysis.",
      "They",
      "flag",
      "thousands",
      "of",
      "issues",
      "each",
      "year.",
    ]);

    const result = normalizeScript(script, transcript);

    // Combine (1 pair) + dur strip
    expect(result.changed).toBeGreaterThanOrEqual(1);
    // Unused bold "fast" should be stripped
    expect(result.script).toContain("We need fast builds and **reliable** tests.");
    // Phrases combined
    expect(result.script).toContain("**Facebook** uses static analysis. They flag thousands of issues each year.");
    expect(result.script).not.toContain("dur=");
  });

  it("combine + rewrite strip when captions off", () => {
    // Mimics real script: [Right?|] between two combined phrases with captions off
    const script =
      [
        "VIDEO host.mp4",
        "",
        "> captions off",
        "",
        "Shipping fast is great if your changes work in **production**. [Right?|]",
        '> [1]: title "Production" dur=4',
        "",
        "That's where **Dora's** metric comes in.",
        '> [1]: title "DORA"',
      ].join("\n") + "\n";
    const transcript = makeTranscript([
      "Shipping",
      "fast",
      "is",
      "great",
      "if",
      "your",
      "changes",
      "work",
      "in",
      "production.",
      "Right?",
      "That's",
      "where",
      "Dora's",
      "metric",
      "comes",
      "in.",
    ]);

    const result = normalizeScript(script, transcript);

    // Combine merges the two phrases, then rewrite strip removes [Right?|]
    expect(result.script).toContain("**production**. Right? That's where");
    expect(result.script).not.toContain("[Right?|]");
    // Phrase 2's [1] renumbered to [3] by combine (3 anchors in phrase 1),
    // then rewrite stripped so [3] becomes [2]
    expect(result.script).toContain('> [2]: title "DORA"');
    expect(result.script).not.toContain("dur=");
  });

  it("pad-only same phrase: strips pad= when same word", () => {
    const script =
      ["VIDEO host.mp4", "", "**keyword** more text here today.", '> [1]: title "X" pad=0.1'].join("\n") + "\n";

    // Anchor on "keyword" at 0ms. pad=0.1 → effectiveStart = 0 + 100 = 100ms
    // Closest token by start to 100ms → "keyword" (0ms) — same word
    const transcript = makeTranscript(["keyword", "more", "text", "here", "today."]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBeGreaterThanOrEqual(1);
    expect(result.script).toContain("**keyword**");
    expect(result.script).not.toContain("pad=");
  });

  it("pad-only same phrase: moves bold when different word", () => {
    const script =
      ["VIDEO host.mp4", "", "**keyword** more text here today.", '> [1]: title "X" pad=1'].join("\n") + "\n";

    // Anchor on "keyword" at 0ms. pad=1 → effectiveStart = 0 + 1000 = 1000ms
    // Closest token by start to 1000ms → "text" (idx 2, startMs=1000)
    const transcript = makeTranscript(["keyword", "more", "text", "here", "today."]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBeGreaterThanOrEqual(1);
    expect(result.script).toContain("keyword more **text** here today.");
    expect(result.script).not.toContain("pad=");
  });

  it("pad-only cross phrase: combines phrases", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "First phrase ends here.",
        "",
        "Then **keyword** goes on.",
        '> [1]: title "X" pad=-1',
      ].join("\n") + "\n";

    // Phrase 1: First(0) phrase(500) ends(1000) here.(1500)
    // Phrase 2: Then(2000) keyword(2500) goes(3000) on.(3500)
    // Anchor on "keyword" at 2500ms. pad=-1 → effectiveStart = 2500 - 1000 = 1500ms
    // 1500ms is in phrase 1 → cross-phrase → combine
    const transcript = makeTranscript(["First", "phrase", "ends", "here.", "Then", "keyword", "goes", "on."]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBeGreaterThanOrEqual(1);
    expect(result.script).toContain("First phrase ends here. Then **keyword** goes on.");
    expect(result.script).not.toContain("pad=");
  });

  it("dur= spanning 3 phrases: all combined", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "**Start** of the story.",
        "> [1]: fullscreen resources/bg.jpg dur=6",
        "",
        "Middle part continues here.",
        "",
        "End of the tale today.",
      ].join("\n") + "\n";

    // Phrase 1: Start(0) of(500) the(1000) story.(1500)
    // Phrase 2: Middle(2000) part(2500) continues(3000) here.(3500)
    // Phrase 3: End(4000) of(4500) the(5000) tale(5500) today.(6000)
    // Anchor on "Start" at 0ms. dur=6 → effectiveEnd = 6000ms
    // 6000ms reaches into phrase 3 (endMs=6490) → spans 3 phrases
    const transcript = makeTranscript([
      "Start",
      "of",
      "the",
      "story.",
      "Middle",
      "part",
      "continues",
      "here.",
      "End",
      "of",
      "the",
      "tale",
      "today.",
    ]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBeGreaterThanOrEqual(1);
    expect(result.script).toContain("**Start** of the story. Middle part continues here. End of the tale today.");
    expect(result.script).not.toContain("dur=");
  });

  it("full pipeline: strips unused italic/underline alongside used bold", () => {
    // Mixed anchor types: _italic_ unused, **bold** used, __underline__ unused
    const script =
      [
        "VIDEO host.mp4",
        "",
        "Use _feature_ flags and **canary** deploys for __safe__ releases.",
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

    const result = normalizeScript(script, transcript);

    // italic and underline stripped, bold preserved and renumbered
    expect(result.script).toContain("Use feature flags and **canary** deploys for safe releases.");
    expect(result.script).toContain('> [1]: title "Canary"');
    expect(result.script).not.toContain("_feature_");
    expect(result.script).not.toContain("__safe__");
  });

  it("dur= expansion that would overlap another anchor warns and keeps dur=", () => {
    // Bold on "start", italic on "middle" — dur= would expand bold past the italic anchor
    // Overlap check blocks expansion (correct: can't blindly merge anchor ranges)
    const script =
      [
        "VIDEO host.mp4",
        "",
        "**start** then _middle_ end stuff here.",
        '> [1]: title "X" dur=2',
        '> [2]: title "Y"',
      ].join("\n") + "\n";

    // Anchor [1] on "start" at 0ms. dur=2 → effectiveEnd = 2000ms
    // Expansion would cover "start then middle end" — overlaps italic anchor "middle"
    const transcript = makeTranscript(["start", "then", "middle", "end", "stuff", "here."]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBe(0);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0].reason).toContain("overlap");
    expect(result.script).toContain("dur=2");
  });

  it("dur= expansion preserves interleaved italic markers when no overlap", () => {
    // Bold on "start", italic on "end" — dur= expands bold past the italic range
    // No overlap because italic anchor is at the boundary, not inside the range
    // Actually: bold expands to cover "stuff" which is before italic, no overlap
    const script =
      [
        "VIDEO host.mp4",
        "",
        "**start** then middle _end stuff_ here.",
        '> [1]: title "X" dur=1',
        '> [2]: title "Y"',
      ].join("\n") + "\n";

    // Words: start(0-490) then(500-990) middle(1000-1490) end(1500-1990) stuff(2000-2490) here.(2500-2990)
    // Anchor [1] on "start" at 0ms. dur=1 → effectiveEnd = 1000ms
    // Closest endMs to 1000ms → "then" (endMs=990)
    // Bold expands from "start" to "then", italic markers on "end stuff" untouched
    const transcript = makeTranscript(["start", "then", "middle", "end", "stuff", "here."]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBe(1);
    expect(result.script).toContain("**start then** middle _end stuff_ here.");
    expect(result.script).not.toContain("dur=");
  });

  it("strips unused italic from overlapping ranges, keeps used bold", () => {
    // Overlapping: **here _are some** words_ — bold anchor [1] used, italic anchor [2] unused
    // Strip should remove italic markers while preserving bold markers
    const script = ["VIDEO host.mp4", "", "**here _are some** words_ more.", '> [1]: title "X"'].join("\n") + "\n";

    // Bold closes before italic: anchor [1]=bold "here are some", anchor [2]=italic "are some words"
    const transcript = makeTranscript(["here", "are", "some", "words", "more."]);

    const result = normalizeScript(script, transcript);

    // Italic stripped, bold preserved, no renumbering needed (only [1] had a cue)
    expect(result.script).toContain("**here are some** words more.");
    expect(result.script).toContain('> [1]: title "X"');
    expect(result.script).not.toContain("_are");
    expect(result.script).not.toContain("words_");
  });

  it("strips unused bold from overlapping ranges, keeps used italic and renumbers", () => {
    // **here _are some** words_ — bold [1] unused, italic [2] used
    // Strip bold markers, keep italic, renumber cue [2] → [1]
    const script = ["VIDEO host.mp4", "", "**here _are some** words_ more.", '> [2]: title "Y"'].join("\n") + "\n";

    const transcript = makeTranscript(["here", "are", "some", "words", "more."]);

    const result = normalizeScript(script, transcript);

    // Bold stripped, italic preserved, cue renumbered [2] → [1]
    expect(result.script).toContain("here _are some words_ more.");
    expect(result.script).toContain('> [1]: title "Y"');
    expect(result.script).not.toContain("**");
  });

  it("dur= spanning directive boundary: warns and keeps dur=", () => {
    const script =
      [
        "VIDEO host.mp4",
        "",
        "**Start** of the story.",
        "> [1]: fullscreen resources/bg.jpg dur=3",
        "",
        "> camera static",
        "",
        "End of the tale today.",
      ].join("\n") + "\n";

    // Phrase 1: Start(0) of(500) the(1000) story.(1500)
    // Phrase 2: End(2000) of(2500) the(3000) tale(3500) today.(4000) — camera directive
    // dur=3 → effectiveEnd = 3000ms → fits in phrase 2 but directive boundary → warning
    const transcript = makeTranscript(["Start", "of", "the", "story.", "End", "of", "the", "tale", "today."]);

    const result = normalizeScript(script, transcript);

    expect(result.warnings.length).toBeGreaterThanOrEqual(1);
    expect(result.warnings[0].reason).toContain("incompatible");
    expect(result.script).toContain("dur=3");
  });

  it("multiple VIDEO lines: buildPhraseLineMap skips all VIDEO declarations", () => {
    // Bug: buildPhraseLineMap only skipped lines before the first VIDEO.
    // With multiple VIDEO declarations, subsequent VIDEO lines were treated
    // as phrase text, shifting all phrase indices by 1. This caused
    // combineNPhrases to grab wrong text lines, losing bold markers,
    // so cue anchor refs exceeded the actual anchor count after combine.
    const script =
      [
        "VIDEO main wide-screen.mp4",
        "VIDEO head wide-head.mp4",
        "",
        "**First** thing about this topic.",
        "> [1]: fullscreen resources/bg.jpg dur=3",
        "",
        "**Second** thing to know here.",
        '> [1]: title "Second"',
      ].join("\n") + "\n";

    // Phrase 1: First(0) thing(500) about(1000) this(1500) topic.(2000)
    // Phrase 2: Second(2500) thing(3000) to(3500) know(4000) here.(4500)
    // dur=3 on [1] at 0ms -> effectiveEnd = 3000ms -> spans into phrase 2
    const transcript = makeTranscript([
      "First",
      "thing",
      "about",
      "this",
      "topic.",
      "Second",
      "thing",
      "to",
      "know",
      "here.",
    ]);

    const result = normalizeScript(script, transcript);

    expect(result.changed).toBeGreaterThanOrEqual(1);
    // Phrases should be combined and dur= removed
    expect(result.script).not.toContain("dur=");
    // Phrase 2's [1] should become [2] after combine (phrase 1 has 1 anchor)
    expect(result.script).toContain('> [2]: title "Second"');
    // The result must be re-parseable without ParseError
    expect(() => analyze(result.script, transcript)).not.toThrow();
  });
});
