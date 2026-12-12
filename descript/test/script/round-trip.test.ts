import { describe, it, expect } from "vitest";
import { markdownToScript, scriptToMarkdown, coalesceScript, flattenInternalParagraphs } from "../../lib/script";
import { validateDraft } from "../../lib/build/validate-draft";
import type { Script } from "../../lib/script";

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Assert round-trip: parse → serialize → re-parse produces same Script */
function assertRoundTrip(markdown: string) {
  const script = markdownToScript(markdown);
  const reserialized = scriptToMarkdown(script);
  const reparsed = markdownToScript(reserialized);
  expect(reparsed).toEqual(script);
}

/** Assert Script → markdown → Script round-trip from typed input */
function assertScriptRoundTrip(script: Script) {
  const markdown = scriptToMarkdown(script);
  const reparsed = markdownToScript(markdown);
  expect(reparsed).toEqual(script);
}

// ─── Simple cases ─────────────────────────────────────────────────────────────

describe("markdownToScript", () => {
  it("parses a single heading", () => {
    const script = markdownToScript("# Intro\n");
    expect(script.segments).toEqual([{ type: "heading", level: 1, text: "Intro" }]);
  });

  it("parses heading levels", () => {
    const script = markdownToScript("## Sub\n\n### Deep\n");
    expect(script.segments).toEqual([
      { type: "heading", level: 2, text: "Sub" },
      { type: "heading", level: 3, text: "Deep" },
    ]);
  });

  it("parses a single quote", () => {
    const script = markdownToScript("> Adam: Hello world.\n");
    expect(script.segments).toEqual([{ type: "speech", speaker: "Adam", text: "Hello world." }]);
  });

  it("parses narration", () => {
    const script = markdownToScript("This is narration text.\n");
    expect(script.segments).toEqual([{ type: "speech", text: "This is narration text." }]);
  });

  it("parses empty input", () => {
    const script = markdownToScript("");
    expect(script.segments).toEqual([]);
  });

  it("parses whitespace-only input", () => {
    const script = markdownToScript("   \n\n  \n");
    expect(script.segments).toEqual([]);
  });
});

// ─── Multi-speaker dialogue ──────────────────────────────────────────────────

describe("multi-speaker dialogue", () => {
  it("parses alternating speakers", () => {
    const md = `> Adam: First question.

> Matt: First answer.

> Adam: Follow-up.
`;
    const script = markdownToScript(md);
    expect(script.segments).toEqual([
      { type: "speech", speaker: "Adam", text: "First question." },
      { type: "speech", speaker: "Matt", text: "First answer." },
      { type: "speech", speaker: "Adam", text: "Follow-up." },
    ]);
  });

  it("parses same speaker consecutive paragraphs", () => {
    const md = `> Adam: First paragraph.

> Adam: Second paragraph.
`;
    const script = markdownToScript(md);
    expect(script.segments).toHaveLength(2);
    expect(script.segments[0].speaker).toBe("Adam");
    expect(script.segments[1].speaker).toBe("Adam");
  });
});

// ─── Continuation lines ─────────────────────────────────────────────────────

describe("continuation lines", () => {
  it("appends continuation to speech segment", () => {
    const md = `> Adam: First line of a long speech.
> Second line continues.
> Third line continues.
`;
    const script = markdownToScript(md);
    expect(script.segments).toHaveLength(1);
    expect(script.segments[0]).toEqual({
      type: "speech",
      speaker: "Adam",
      text: "First line of a long speech.\nSecond line continues.\nThird line continues.",
    });
  });

  it("preserves continuation text exactly", () => {
    const md = `> Matt: It is, it's a, it's like a SCSI hard disc where you,
> where you rip out the SCSI controller and just plug it
> into the network.
`;
    const script = markdownToScript(md);
    expect(script.segments).toHaveLength(1);
    expect(script.segments[0].text).toBe(
      "It is, it's a, it's like a SCSI hard disc where you,\n" +
        "where you rip out the SCSI controller and just plug it\n" +
        "into the network.",
    );
  });
});

// ─── Headings with content ──────────────────────────────────────────────────

describe("headings with content", () => {
  it("parses heading followed by quotes", () => {
    const md = `# Interview

> Adam: Welcome to the show.

> Matt: Thanks for having me.
`;
    const script = markdownToScript(md);
    expect(script.segments).toEqual([
      { type: "heading", level: 1, text: "Interview" },
      { type: "speech", speaker: "Adam", text: "Welcome to the show." },
      { type: "speech", speaker: "Matt", text: "Thanks for having me." },
    ]);
  });

  it("parses heading followed by narration", () => {
    const md = `# Intro

Hello, this is CoRecursive, and I'm Adam Gordon Bell.
`;
    const script = markdownToScript(md);
    expect(script.segments).toEqual([
      { type: "heading", level: 1, text: "Intro" },
      { type: "speech", text: "Hello, this is CoRecursive, and I'm Adam Gordon Bell." },
    ]);
  });

  it("handles multiple headings interleaved with content", () => {
    const md = `# Part One

> Adam: Opening.

## First Topic

> Matt: Explanation.

# Part Two

Narration between sections.
`;
    const script = markdownToScript(md);
    expect(script.segments).toHaveLength(6);
    expect(script.segments[0]).toEqual({ type: "heading", level: 1, text: "Part One" });
    expect(script.segments[2]).toEqual({ type: "heading", level: 2, text: "First Topic" });
    expect(script.segments[4]).toEqual({ type: "heading", level: 1, text: "Part Two" });
    expect(script.segments[5]).toEqual({ type: "speech", text: "Narration between sections." });
  });
});

// ─── Mixed content ──────────────────────────────────────────────────────────

describe("mixed content", () => {
  it("handles narration → quote → narration transitions", () => {
    const md = `Narration before the interview.

> Adam: A question.

Narration after the quote.
`;
    const script = markdownToScript(md);
    expect(script.segments).toEqual([
      { type: "speech", text: "Narration before the interview." },
      { type: "speech", speaker: "Adam", text: "A question." },
      { type: "speech", text: "Narration after the quote." },
    ]);
  });

  it("handles multi-line narration", () => {
    const md = `First line of narration.
Second line of narration.
Third line.
`;
    const script = markdownToScript(md);
    expect(script.segments).toHaveLength(1);
    expect(script.segments[0].text).toBe("First line of narration.\nSecond line of narration.\nThird line.");
  });
});

// ─── scriptToMarkdown ───────────────────────────────────────────────────────

describe("scriptToMarkdown", () => {
  it("serializes heading", () => {
    const md = scriptToMarkdown({
      segments: [{ type: "heading", level: 2, text: "Topic" }],
    });
    expect(md).toBe("## Topic\n");
  });

  it("serializes speech with speaker", () => {
    const md = scriptToMarkdown({
      segments: [{ type: "speech", speaker: "Adam", text: "Hello." }],
    });
    expect(md).toBe("> Adam: Hello.\n");
  });

  it("writes the speaker's label on every paragraph of a turn", () => {
    const md = scriptToMarkdown({
      segments: [
        {
          type: "speech",
          speaker: "Matt",
          text: "First line.\nSecond line.\nThird line.",
        },
      ],
    });
    expect(md).toBe("> Matt: First line.\n> Matt: Second line.\n> Matt: Third line.\n");
  });

  it("a turn of several paragraphs is valid tape format and reads back as one segment", () => {
    const script = {
      segments: [
        { type: "speech" as const, speaker: "Sam", text: "First paragraph.\nNote: a second, with a colon.\n\nA fourth, after an empty one." },
        { type: "speech" as const, speaker: "Sam", text: "The next turn, same speaker." },
        { type: "speech" as const, speaker: "Mary Jo", text: "One.\nTwo." },
        { type: "speech" as const, text: "Narration." },
      ],
    };
    const md = scriptToMarkdown(script);
    expect(md).toBe(
      [
        "> Sam: First paragraph.\n> Sam: Note: a second, with a colon.\n>\n> Sam: A fourth, after an empty one.",
        "> Sam: The next turn, same speaker.",
        "> Mary Jo: One.\n> Mary Jo: Two.",
        "Narration.\n",
      ].join("\n\n"),
    );
    expect(validateDraft(md)).toEqual([]);
    expect(markdownToScript(md)).toEqual(script);
  });

  it("reads the same speaker's label on the next line as the turn's next paragraph", () => {
    expect(markdownToScript("> Sam: One.\n> Sam: Two.\n> Lee: Three.\n> Sam: Four.\n\n> Sam: Five.\n").segments).toEqual([
      { type: "speech", speaker: "Sam", text: "One.\nTwo." },
      { type: "speech", speaker: "Lee", text: "Three." },
      { type: "speech", speaker: "Sam", text: "Four." },
      { type: "speech", speaker: "Sam", text: "Five." },
    ]);
  });

  it("serializes narration", () => {
    const md = scriptToMarkdown({
      segments: [{ type: "speech", text: "Narration text." }],
    });
    expect(md).toBe("Narration text.\n");
  });

  it("separates segments with blank lines", () => {
    const md = scriptToMarkdown({
      segments: [
        { type: "heading", level: 1, text: "Title" },
        { type: "speech", speaker: "Adam", text: "Hello." },
        { type: "speech", text: "Narration." },
      ],
    });
    expect(md).toBe("# Title\n\n> Adam: Hello.\n\nNarration.\n");
  });
});

// ─── Round-trip: markdown → Script → markdown → Script ──────────────────────

describe("round-trip", () => {
  it("round-trips a simple heading", () => {
    assertRoundTrip("# Intro\n");
  });

  it("round-trips a simple quote", () => {
    assertRoundTrip("> Adam: Hello world.\n");
  });

  it("round-trips narration", () => {
    assertRoundTrip("This is narration.\n");
  });

  it("round-trips multi-speaker dialogue", () => {
    assertRoundTrip(`> Adam: Question?

> Matt: Answer.

> Adam: Follow-up.
`);
  });

  it("round-trips continuation lines", () => {
    assertRoundTrip(`> Matt: First line.
> Second line continues.
> Third line.
`);
  });

  it("round-trips mixed content", () => {
    assertRoundTrip(`# Intro

Hello, this is CoRecursive.

## Interview

> Adam: Welcome.

> Matt: Thanks.

Narration between quotes.

> Adam: Final question.
`);
  });

  it("round-trips from typed Script", () => {
    assertScriptRoundTrip({
      segments: [
        { type: "heading", level: 1, text: "Title" },
        { type: "speech", speaker: "Adam", text: "First paragraph." },
        { type: "speech", speaker: "Adam", text: "Second paragraph." },
        { type: "heading", level: 2, text: "Section" },
        { type: "speech", speaker: "Matt", text: "A response\nwith a continuation." },
        { type: "speech", text: "Narration." },
      ],
    });
  });

  it("normalizes excess blank lines", () => {
    const md = "# Title\n\n\n\n> Adam: Hello.\n\n\n";
    const script = markdownToScript(md);
    const reserialized = scriptToMarkdown(script);
    // Re-parsing should produce same Script
    expect(markdownToScript(reserialized)).toEqual(script);
  });
});

// ─── Real transcript excerpt ────────────────────────────────────────────────

describe("real transcript", () => {
  it("handles a real podcast excerpt", () => {
    const md = `# Something starts

> Matt: It is, it's a, it's like a SCSI hard disc where you,
> where you rip out the SCSI controller and just plug it
> into the network and say, okay, as long as someone sends
> a packet, a SCSI looking packet to this, I can read and
> write a block. It's like bonker stuff. Yeah.

> Adam: Yeah. Because that is often like the bottleneck,
> unlike so many systems and they just put a network in
> the middle of it. Right.

> Adam: ... isn't it insane that everybody's using these
> databases that have a network thing in the middle and oh,
> it's fast, whatever, everybody does it.
`;
    const script = markdownToScript(md);
    expect(script.segments).toHaveLength(4);
    expect(script.segments[0]).toEqual({ type: "heading", level: 1, text: "Something starts" });
    expect(script.segments[1].speaker).toBe("Matt");
    expect(script.segments[2].speaker).toBe("Adam");
    expect(script.segments[3].speaker).toBe("Adam");

    // Round-trip
    assertRoundTrip(md);
  });

  it("handles narration with quotes from real draft", () => {
    const md = `# Intro

Hello, this is CoRecursive, and I'm Adam Gordon Bell.

Today, I want to dig into what happens when we break through abstraction barriers--when we look past the neat interfaces and see the messy reality underneath.

## Something starts

> Matt: It is, it's a, it's like a SCSI hard disc where you,
> where you rip out the SCSI controller.

That's Matt Godbolt. To me, he's the king of pulling back abstractions.

> Matt: I've never stopped to think about why I love this.
`;
    const script = markdownToScript(md);
    expect(script.segments).toHaveLength(7);
    expect(script.segments[0].type).toBe("heading");
    expect(script.segments[1].type).toBe("speech");
    expect(script.segments[1].speaker).toBeUndefined(); // narration
    expect(script.segments[2].type).toBe("speech");
    expect(script.segments[2].speaker).toBeUndefined(); // narration
    expect(script.segments[3].type).toBe("heading");
    expect(script.segments[4].speaker).toBe("Matt");
    expect(script.segments[5].speaker).toBeUndefined(); // narration
    expect(script.segments[6].speaker).toBe("Matt");

    assertRoundTrip(md);
  });
});

// ─── Edge cases ─────────────────────────────────────────────────────────────

describe("edge cases", () => {
  it("handles speaker names with spaces", () => {
    const md = "> Adam Gordon Bell: Hello.\n";
    const script = markdownToScript(md);
    expect(script.segments[0].speaker).toBe("Adam Gordon Bell");
    assertRoundTrip(md);
  });

  it("reads a hyphenated speaker name", () => {
    const md = "> Jean-Luc: Make it so.\n";
    expect(markdownToScript(md).segments).toEqual([{ type: "speech", speaker: "Jean-Luc", text: "Make it so." }]);
    assertRoundTrip(md);
  });

  it("a hyphen is part of a name only inside a word", () => {
    // not a label: a spaced dash, and a dash at either end of a word
    for (const md of ["> well - you know: it went.\n", "> so-: it went.\n", "> -so: it went.\n"]) {
      expect(markdownToScript(md).segments[0].speaker).toBeUndefined();
    }
  });

  it("reads the bold label of a published transcript, and writes the plain one", () => {
    const md = "> **Adam:** Hello.\n> More.\n\n> **Jean-Luc:** Make it so.\n";
    const script = markdownToScript(md);
    expect(script.segments).toEqual([
      { type: "speech", speaker: "Adam", text: "Hello.\nMore." },
      { type: "speech", speaker: "Jean-Luc", text: "Make it so." },
    ]);
    expect(scriptToMarkdown(script)).toBe("> Adam: Hello.\n> Adam: More.\n\n> Jean-Luc: Make it so.\n");
  });

  it("a half-bolded label is not a label", () => {
    for (const md of ["> **Adam: Hello.\n", "> Adam:** Hello.\n", "> **Adam**: Hello.\n"]) {
      expect(markdownToScript(md).segments[0].speaker).toBeUndefined();
    }
  });

  it("reads a name of up to three capitalised words, or one word in any case", () => {
    const speaker = (md: string) => markdownToScript(md).segments[0].speaker;
    expect(speaker("> Adam Bell: Hello.\n")).toBe("Adam Bell");
    expect(speaker("> adam: Hello.\n")).toBe("adam");
    expect(speaker("> user42: Hello.\n")).toBe("user42");
    expect(speaker(">Adam:Hello.\n")).toBe("Adam");
    expect(speaker("> so he said: go away.\n")).toBeUndefined();
    expect(speaker("> One Two Three Four: no.\n")).toBeUndefined();
    expect(speaker("> https://example.com is it.\n")).toBeUndefined();
  });

  it("a bold label with no blockquote is narration", () => {
    expect(markdownToScript("**Adam:** Hello.\n").segments).toEqual([{ type: "speech", text: "**Adam:** Hello." }]);
  });

  it("handles heading with no following content", () => {
    const md = "# Empty Section\n";
    const script = markdownToScript(md);
    expect(script.segments).toHaveLength(1);
    assertRoundTrip(md);
  });

  it("handles bare blockquote (no speaker, no current segment)", () => {
    const md = "> Just a blockquote line.\n";
    const script = markdownToScript(md);
    expect(script.segments).toHaveLength(1);
    expect(script.segments[0].type).toBe("speech");
    expect(script.segments[0].speaker).toBeUndefined();
  });

  it("preserves text exactly — no period adding or case changes", () => {
    const md = "> Adam: hello world without a period\n";
    const script = markdownToScript(md);
    expect(script.segments[0].text).toBe("hello world without a period");
    assertRoundTrip(md);
  });

  it("handles empty quote continuation", () => {
    const md = "> Adam: Start.\n>\n> Continues after empty.\n";
    const script = markdownToScript(md);
    expect(script.segments).toHaveLength(1);
    expect(script.segments[0].text).toBe("Start.\n\nContinues after empty.");
  });
});

describe("coalesceScript", () => {
  it("merges consecutive same-speaker speech segments", () => {
    const script: Script = {
      segments: [
        { type: "speech", speaker: "Adam", text: "First chunk." },
        { type: "speech", speaker: "Adam", text: "Second chunk." },
        { type: "speech", speaker: "Adam", text: "Third chunk." },
      ],
    };
    expect(coalesceScript(script).segments).toEqual([
      { type: "speech", speaker: "Adam", text: "First chunk. Second chunk. Third chunk." },
    ]);
  });

  it("does not merge across speaker changes", () => {
    const script: Script = {
      segments: [
        { type: "speech", speaker: "Adam", text: "Hello." },
        { type: "speech", speaker: "Don", text: "Hi." },
        { type: "speech", speaker: "Adam", text: "Bye." },
      ],
    };
    expect(coalesceScript(script).segments).toEqual([
      { type: "speech", speaker: "Adam", text: "Hello." },
      { type: "speech", speaker: "Don", text: "Hi." },
      { type: "speech", speaker: "Adam", text: "Bye." },
    ]);
  });

  it("does not merge across headings", () => {
    const script: Script = {
      segments: [
        { type: "speech", speaker: "Adam", text: "Before." },
        { type: "heading", level: 2, text: "Section" },
        { type: "speech", speaker: "Adam", text: "After." },
      ],
    };
    expect(coalesceScript(script).segments).toEqual([
      { type: "speech", speaker: "Adam", text: "Before." },
      { type: "heading", level: 2, text: "Section" },
      { type: "speech", speaker: "Adam", text: "After." },
    ]);
  });

  it("collapses fragmented backchannels (the dump-output noise case)", () => {
    const script: Script = {
      segments: Array.from({ length: 10 }, () => ({
        type: "speech" as const, speaker: "Adam", text: "Yeah,",
      })),
    };
    const out = coalesceScript(script);
    expect(out.segments).toHaveLength(1);
    expect(out.segments[0].text).toBe("Yeah, Yeah, Yeah, Yeah, Yeah, Yeah, Yeah, Yeah, Yeah, Yeah,");
  });

  it("merges consecutive narration (no-speaker) segments", () => {
    const script: Script = {
      segments: [
        { type: "speech", text: "Narration A." },
        { type: "speech", text: "Narration B." },
      ],
    };
    expect(coalesceScript(script).segments).toEqual([
      { type: "speech", text: "Narration A. Narration B." },
    ]);
  });

  it("does not merge speech-with-speaker into narration (different speaker fields)", () => {
    const script: Script = {
      segments: [
        { type: "speech", speaker: "Adam", text: "Quote." },
        { type: "speech", text: "Narration." },
      ],
    };
    expect(coalesceScript(script).segments).toHaveLength(2);
  });

  it("returns an empty script unchanged", () => {
    expect(coalesceScript({ segments: [] })).toEqual({ segments: [] });
  });
});

describe("flattenInternalParagraphs", () => {
  it("splits a speech segment with internal \\n into multiple segments", () => {
    const script: Script = {
      segments: [{ type: "speech", speaker: "Adam", text: "para1\npara2\npara3" }],
    };
    expect(flattenInternalParagraphs(script).segments).toEqual([
      { type: "speech", speaker: "Adam", text: "para1" },
      { type: "speech", speaker: "Adam", text: "para2" },
      { type: "speech", speaker: "Adam", text: "para3" },
    ]);
  });

  it("preserves segments with no internal \\n", () => {
    const script: Script = {
      segments: [
        { type: "speech", speaker: "Adam", text: "single" },
        { type: "heading", level: 2, text: "Section" },
      ],
    };
    expect(flattenInternalParagraphs(script)).toEqual(script);
  });

  it("preserves narration (no-speaker) splits", () => {
    const script: Script = {
      segments: [{ type: "speech", text: "narration1\nnarration2" }],
    };
    expect(flattenInternalParagraphs(script).segments).toEqual([
      { type: "speech", text: "narration1" },
      { type: "speech", text: "narration2" },
    ]);
  });

  it("drops empty paragraphs from \\n\\n runs", () => {
    const script: Script = {
      segments: [{ type: "speech", speaker: "Don", text: "a\n\nb" }],
    };
    expect(flattenInternalParagraphs(script).segments).toEqual([
      { type: "speech", speaker: "Don", text: "a" },
      { type: "speech", speaker: "Don", text: "b" },
    ]);
  });

  it("preserves total word count", () => {
    const script: Script = {
      segments: [
        { type: "speech", speaker: "Adam", text: "one two three\nfour five" },
        { type: "speech", speaker: "Don", text: "six seven" },
      ],
    };
    const before = script.segments
      .filter((s) => s.type === "speech")
      .map((s) => s.text.split(/\s+/).filter(Boolean).length)
      .reduce((a, b) => a + b, 0);
    const after = flattenInternalParagraphs(script)
      .segments.filter((s) => s.type === "speech")
      .map((s) => s.text.split(/\s+/).filter(Boolean).length)
      .reduce((a, b) => a + b, 0);
    expect(after).toBe(before);
  });
});
