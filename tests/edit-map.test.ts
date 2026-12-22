import { describe, it, expect, vi } from "vitest";
import { EditMap } from "../src/compiler/edit-map";
import { parseKeeps } from "../src/compiler/keeps";
import { uncoveredKeeps } from "../src/take";
import type { TranscriptCaption } from "../src/compiler/resolve";

describe("parseEditsFile", () => {
  it("parses keeps from file with header, comments, and blanks", () => {
    const content = `# edits: keeps

# intro section
0-10000
15000-25000

# outro
30000-35000
`;
    const editMap = EditMap.parseEditsFile(content);
    expect(editMap.keeps).toEqual([
      { sourceStartMs: 0, sourceEndMs: 10000, compositionStartMs: 0, compositionEndMs: 10000 },
      { sourceStartMs: 15000, sourceEndMs: 25000, compositionStartMs: 10000, compositionEndMs: 20000 },
      { sourceStartMs: 30000, sourceEndMs: 35000, compositionStartMs: 20000, compositionEndMs: 25000 },
    ]);
  });

  it("throws with clear message when header is missing", () => {
    const content = `0-10000
15000-25000
`;
    expect(() => EditMap.parseEditsFile(content)).toThrow("Missing '# edits: keeps' header — is this a .cuts file?");
  });

  it("accepts header with extra text", () => {
    const content = `# edits: keeps — synced from Descript
0-5000
`;
    const editMap = EditMap.parseEditsFile(content);
    expect(editMap.keeps).toEqual([
      { sourceStartMs: 0, sourceEndMs: 5000, compositionStartMs: 0, compositionEndMs: 5000 },
    ]);
  });
});

describe("a keep line with a note or spaces", () => {
  const content = "# edits: keeps\n0-1000 # intro\n2000 - 3000\n4000-5000\n";

  it("is a keep for the cut, as it is for face detection and status", () => {
    const want = [
      [0, 1000],
      [2000, 3000],
      [4000, 5000],
    ];
    expect(parseKeeps(content)).toEqual(want);
    expect(EditMap.parseEditsFile(content).keeps.map((k) => [k.sourceStartMs, k.sourceEndMs])).toEqual(want);
    expect(uncoveredKeeps(content, [])).toEqual(want);
  });

  it("warns of a line that is no keep, and leaves it out", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const map = EditMap.parseEditsFile("# edits: keeps\n0-1000\n1500-\n2000..3000 # typo\n");
    const said = warn.mock.calls.map((c) => c[0] as string);
    warn.mockRestore();
    expect(map.keeps).toHaveLength(1);
    expect(said).toEqual([
      '  Warning: ignoring invalid edits line: "1500-"',
      '  Warning: ignoring invalid edits line: "2000..3000 # typo"',
    ]);
  });
});

describe("EditMap with monotonic keeps", () => {
  const editMap = new EditMap([
    { sourceStartMs: 0, sourceEndMs: 10000 },
    { sourceStartMs: 15000, sourceEndMs: 25000 },
    { sourceStartMs: 30000, sourceEndMs: 35000 },
  ]);

  it("computes composition duration", () => {
    expect(editMap.compositionDuration()).toBe(25000);
  });

  it("maps composition time to source time", () => {
    expect(editMap.compositionToSource(5000)).toBe(5000); // in first keep
    expect(editMap.compositionToSource(12000)).toBe(17000); // in second keep: 12000-10000=2000 + 15000
    expect(editMap.compositionToSource(22000)).toBe(32000); // in third keep: 22000-20000=2000 + 30000
  });

  it("maps source time to composition time", () => {
    expect(editMap.sourceToComposition(5000)).toBe(5000); // in first keep
    expect(editMap.sourceToComposition(17000)).toBe(12000); // in second keep: 17000-15000=2000 + 10000
    expect(editMap.sourceToComposition(32000)).toBe(22000); // in third keep: 32000-30000=2000 + 20000
    expect(editMap.sourceToComposition(12000)).toBeNull(); // in gap between first and second keep
  });

  it("roundtrips: compositionToSource(sourceToComposition(x)) === x for kept times", () => {
    for (const sourceMs of [0, 5000, 9999, 15000, 20000, 24999, 30000, 33000]) {
      const comp = editMap.sourceToComposition(sourceMs);
      expect(comp).not.toBeNull();
      expect(editMap.compositionToSource(comp!)).toBe(sourceMs);
    }
  });
});

describe("EditMap with non-monotonic keeps", () => {
  // Play 60-80s first, then 10-30s
  const editMap = new EditMap([
    { sourceStartMs: 60000, sourceEndMs: 80000 },
    { sourceStartMs: 10000, sourceEndMs: 30000 },
  ]);

  it("computes composition duration", () => {
    expect(editMap.compositionDuration()).toBe(40000);
  });

  it("maps composition time to source time", () => {
    expect(editMap.compositionToSource(5000)).toBe(65000); // 5000 into first keep → 60000+5000
    expect(editMap.compositionToSource(25000)).toBe(15000); // 5000 into second keep → 10000+5000
  });

  it("maps source time to composition time", () => {
    expect(editMap.sourceToComposition(65000)).toBe(5000); // in first keep
    expect(editMap.sourceToComposition(15000)).toBe(25000); // in second keep
  });
});

describe("fromDrops", () => {
  it("keeps what lies between the drops, back to back", () => {
    const drops = [
      { startMs: 10000, endMs: 12000 },
      { startMs: 20000, endMs: 25000 },
    ];
    const editMap = EditMap.fromDrops(drops, 30000);

    expect(editMap.keeps).toEqual([
      { sourceStartMs: 0, sourceEndMs: 10000, compositionStartMs: 0, compositionEndMs: 10000 },
      { sourceStartMs: 12000, sourceEndMs: 20000, compositionStartMs: 10000, compositionEndMs: 18000 },
      { sourceStartMs: 25000, sourceEndMs: 30000, compositionStartMs: 18000, compositionEndMs: 23000 },
    ]);
  });
});

describe("applyToTranscript", () => {
  it("keeps and remaps words in monotonic keeps, drops words in gaps", () => {
    const captions: TranscriptCaption[] = [
      { text: "hello", startMs: 5000, endMs: 5500, timestampMs: 5000, confidence: 0.9 },
      { text: "world", startMs: 11000, endMs: 11500, timestampMs: 11000, confidence: 0.9 }, // in gap
      { text: "foo", startMs: 15000, endMs: 15500, timestampMs: 15000, confidence: 0.9 },
    ];
    const editMap = new EditMap([
      { sourceStartMs: 0, sourceEndMs: 10000 },
      { sourceStartMs: 15000, sourceEndMs: 20000 },
    ]);
    const result = editMap.applyToTranscript(captions);

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ text: "hello", startMs: 5000, endMs: 5500 });
    expect(result[1]).toMatchObject({ text: "foo", startMs: 10000, endMs: 10500 }); // remapped
  });

  it("reorders words to match composition order for non-monotonic keeps", () => {
    const captions: TranscriptCaption[] = [
      { text: "early", startMs: 12000, endMs: 12500, timestampMs: 12000, confidence: 0.9 },
      { text: "late", startMs: 62000, endMs: 62500, timestampMs: 62000, confidence: 0.9 },
    ];
    // Play 60-80s first, then 10-30s
    const editMap = new EditMap([
      { sourceStartMs: 60000, sourceEndMs: 80000 },
      { sourceStartMs: 10000, sourceEndMs: 30000 },
    ]);
    const result = editMap.applyToTranscript(captions);

    expect(result).toHaveLength(2);
    // "late" (source 62s) should come first in composition (mapped to 2s)
    expect(result[0]).toMatchObject({ text: "late", startMs: 2000, endMs: 2500 });
    // "early" (source 12s) should come second (mapped to 22s)
    expect(result[1]).toMatchObject({ text: "early", startMs: 22000, endMs: 22500 });
  });

  it("keeps a word that starts exactly where a keep starts and one that ends exactly where it ends", () => {
    // Descript cuts on its own word boundaries: keep 1847680 starts on its word "A" (1847680-1847760). A words file
    // from another transcription puts "A" at 1847597-1847757, mostly before the keep: that one is dropped, which is
    // why the words must be Descript's (studio pull) when the cut is.
    const word = (text: string, startMs: number, endMs: number): TranscriptCaption => ({
      text,
      startMs,
      endMs,
      timestampMs: startMs,
      confidence: 1,
    });
    const editMap = new EditMap([{ sourceStartMs: 1847680, sourceEndMs: 1848670 }]);
    expect(
      editMap.applyToTranscript([word("A", 1847680, 1847760), word(" ago,", 1848220, 1848670)]).map((w) => w.text),
    ).toEqual(["A", " ago,"]);
    expect(editMap.applyToTranscript([word("A", 1847597, 1847757)])).toEqual([]);
  });

  it("drops words that span a keep boundary", () => {
    const captions: TranscriptCaption[] = [
      { text: "spanning", startMs: 9500, endMs: 10500, timestampMs: 9500, confidence: 0.9 },
      { text: "inside", startMs: 5000, endMs: 5500, timestampMs: 5000, confidence: 0.9 },
    ];
    const editMap = new EditMap([{ sourceStartMs: 0, sourceEndMs: 10000 }]);
    const result = editMap.applyToTranscript(captions);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ text: "inside", startMs: 5000, endMs: 5500 });
  });
});

describe("edge cases", () => {
  it("single keep", () => {
    const editMap = new EditMap([{ sourceStartMs: 5000, sourceEndMs: 15000 }]);
    expect(editMap.compositionDuration()).toBe(10000);
    expect(editMap.compositionToSource(3000)).toBe(8000);
    expect(editMap.sourceToComposition(8000)).toBe(3000);
  });

  it("empty keeps", () => {
    const editMap = new EditMap([]);
    expect(editMap.compositionDuration()).toBe(0);
  });

  it("compositionToSource at exact keep boundary", () => {
    const editMap = new EditMap([
      { sourceStartMs: 0, sourceEndMs: 10000 },
      { sourceStartMs: 20000, sourceEndMs: 30000 },
    ]);
    // At boundary between keeps (10000 composition = start of second keep)
    expect(editMap.compositionToSource(10000)).toBe(20000);
  });

  it("sourceToComposition at exact end of last keep", () => {
    const editMap = new EditMap([
      { sourceStartMs: 0, sourceEndMs: 10000 },
      { sourceStartMs: 20000, sourceEndMs: 30000 },
    ]);
    expect(editMap.sourceToComposition(30000)).toBe(20000);
  });

  it("compositionToSource before start returns 0", () => {
    const editMap = new EditMap([{ sourceStartMs: 5000, sourceEndMs: 10000 }]);
    // Negative composition time (shouldn't happen but handle gracefully)
    expect(editMap.compositionToSource(-1)).toBe(0);
  });

  it("compositionToSource past end returns end of last keep source", () => {
    const editMap = new EditMap([{ sourceStartMs: 5000, sourceEndMs: 10000 }]);
    expect(editMap.compositionToSource(99999)).toBe(10000);
  });
});
