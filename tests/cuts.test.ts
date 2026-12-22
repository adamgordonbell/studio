import { describe, it, expect, vi } from "vitest";
import { parseCutsFile } from "../src/compiler/cuts";
import { EditMap } from "../src/compiler/edit-map";
import type { TranscriptCaption } from "../src/compiler/resolve";

describe("parseCutsFile", () => {
  it("parses drop ranges, ignoring comments and blanks", () => {
    const content = `# comment
22000-24000

195000-197000
`;
    const drops = parseCutsFile(content);
    expect(drops).toEqual([
      { startMs: 22000, endMs: 24000 },
      { startMs: 195000, endMs: 197000 },
    ]);
  });

  it("takes a note after a drop and spaces around the numbers, and warns only on a line that is neither", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const drops = parseCutsFile("22000-24000 # a cough\n  30000 - 31000\n0:40-0:45 # not ms\n");
    const said = warn.mock.calls;
    warn.mockRestore();
    expect(drops).toEqual([
      { startMs: 22000, endMs: 24000 },
      { startMs: 30000, endMs: 31000 },
    ]);
    expect(said).toEqual([['  Warning: ignoring invalid cuts line: "0:40-0:45 # not ms"']]);
  });
});

describe("cuts as an EditMap", () => {
  const drops = [
    { startMs: 10000, endMs: 12000 },
    { startMs: 20000, endMs: 25000 },
  ];
  const cutMap = EditMap.fromDrops(drops, 30000);

  it("computes keep ranges", () => {
    expect(cutMap.keeps).toEqual([
      { sourceStartMs: 0, sourceEndMs: 10000, compositionStartMs: 0, compositionEndMs: 10000 },
      { sourceStartMs: 12000, sourceEndMs: 20000, compositionStartMs: 10000, compositionEndMs: 18000 },
      { sourceStartMs: 25000, sourceEndMs: 30000, compositionStartMs: 18000, compositionEndMs: 23000 },
    ]);
  });

  it("computes composition duration", () => {
    expect(cutMap.compositionDuration()).toBe(23000); // 30000 - 2000 - 5000
  });

  it("maps source time to composition time", () => {
    expect(cutMap.sourceToComposition(5000)).toBe(5000); // before first drop
    expect(cutMap.sourceToComposition(11000)).toBeNull(); // in first drop
    expect(cutMap.sourceToComposition(15000)).toBe(13000); // after first drop: 15000-12000=3000 offset + 10000
    expect(cutMap.sourceToComposition(22000)).toBeNull(); // in second drop
    expect(cutMap.sourceToComposition(27000)).toBe(20000); // after both drops: 27000-25000=2000 + 18000
  });

  it("maps composition time to source time", () => {
    expect(cutMap.compositionToSource(5000)).toBe(5000); // in first keep
    expect(cutMap.compositionToSource(13000)).toBe(15000); // in second keep: 13000-10000=3000 + 12000
    expect(cutMap.compositionToSource(20000)).toBe(27000); // in third keep: 20000-18000=2000 + 25000
  });

  it("handles no drops", () => {
    const noCuts = EditMap.fromDrops([], 10000);
    expect(noCuts.keeps).toEqual([
      { sourceStartMs: 0, sourceEndMs: 10000, compositionStartMs: 0, compositionEndMs: 10000 },
    ]);
    expect(noCuts.compositionDuration()).toBe(10000);
    expect(noCuts.sourceToComposition(5000)).toBe(5000);
    expect(noCuts.compositionToSource(5000)).toBe(5000);
  });
});

describe("cuts as an EditMap.applyToTranscript", () => {
  it("filters dropped words via method", () => {
    const captions: TranscriptCaption[] = [
      { text: "hello", startMs: 5000, endMs: 5500, timestampMs: 5000, confidence: 0.9 },
      { text: "world", startMs: 11000, endMs: 11500, timestampMs: 11000, confidence: 0.9 }, // in drop
      { text: "foo", startMs: 15000, endMs: 15500, timestampMs: 15000, confidence: 0.9 },
    ];
    const cutMap = EditMap.fromDrops([{ startMs: 10000, endMs: 12000 }], 20000);
    const result = cutMap.applyToTranscript(captions);

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ text: "hello", startMs: 5000, endMs: 5500 });
    expect(result[1]).toMatchObject({ text: "foo", startMs: 13000, endMs: 13500 });
  });
});

describe("cuts as an EditMap.applyToTranscript", () => {
  it("filters dropped words and remaps timestamps", () => {
    const captions: TranscriptCaption[] = [
      { text: "hello", startMs: 5000, endMs: 5500, timestampMs: 5000, confidence: 0.9 },
      { text: "world", startMs: 11000, endMs: 11500, timestampMs: 11000, confidence: 0.9 }, // in drop
      { text: "foo", startMs: 15000, endMs: 15500, timestampMs: 15000, confidence: 0.9 },
    ];
    const cutMap = EditMap.fromDrops([{ startMs: 10000, endMs: 12000 }], 20000);
    const result = cutMap.applyToTranscript(captions);

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ text: "hello", startMs: 5000, endMs: 5500 });
    expect(result[1]).toMatchObject({ text: "foo", startMs: 13000, endMs: 13500 }); // remapped
  });
});
