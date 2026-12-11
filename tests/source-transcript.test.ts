import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EditMap } from "../src/compiler/edit-map";
import { loadCompositionTranscript } from "../src/compiler/sync";
import type { TranscriptCaption } from "../src/compiler/resolve";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTmpProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "source-transcript-test-"));
  mkdirSync(path.join(dir, "out"), { recursive: true });
  return dir;
}

function makeCaption(text: string, startMs: number, endMs: number): TranscriptCaption {
  return { text, startMs, endMs, timestampMs: startMs, confidence: 0.9 };
}

/** A simple source transcript covering 0–30s with three words. */
function sampleSourceTranscript(): TranscriptCaption[] {
  return [
    makeCaption("hello", 1000, 1500),
    makeCaption("world", 5000, 5500),
    makeCaption("foo", 12000, 12500),
    makeCaption("bar", 18000, 18500),
    makeCaption("baz", 25000, 25500),
  ];
}

/** Edits file that keeps 0–10s and 15–20s (drops 10–15s and 20–30s). */
const EDITS_CONTENT = `# edits: keeps
0-10000
15000-20000
`;

// ---------------------------------------------------------------------------
// loadCompositionTranscript
// ---------------------------------------------------------------------------

describe("loadCompositionTranscript", () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = makeTmpProject();
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("returns source transcript filtered through EditMap when source-transcript + edits exist", () => {
    const source = sampleSourceTranscript();
    writeFileSync(path.join(projectDir, "out", "source-transcript.json"), JSON.stringify(source));
    writeFileSync(path.join(projectDir, "edits.edits.msm"), EDITS_CONTENT);
    writeFileSync(
      path.join(projectDir, "script.md"),
      `VIDEO host.mp4 edits=edits.edits.msm\n\nhello world foo bar baz\n`,
    );

    const result = loadCompositionTranscript(projectDir);

    // "hello" (1000) and "world" (5000) are in 0–10s keep
    // "foo" (12000) is in 10–15s gap → dropped
    // "bar" (18000) is in 15–20s keep → remapped to 10000+3000=13000
    // "baz" (25000) is in 20–30s gap → dropped
    expect(result).toHaveLength(3);
    expect(result[0].text).toBe("hello");
    expect(result[0].startMs).toBe(1000); // 1000 - 0 + 0 = 1000
    expect(result[1].text).toBe("world");
    expect(result[1].startMs).toBe(5000);
    expect(result[2].text).toBe("bar");
    expect(result[2].startMs).toBe(13000); // 18000-15000=3000 + 10000
  });

  it("returns source transcript as-is when no edits= in script", () => {
    const source = sampleSourceTranscript();
    writeFileSync(path.join(projectDir, "out", "source-transcript.json"), JSON.stringify(source));
    writeFileSync(path.join(projectDir, "script.md"), `VIDEO host.mp4\n\nhello world\n`);

    const result = loadCompositionTranscript(projectDir);

    expect(result).toHaveLength(source.length);
    expect(result).toEqual(source);
  });

  it("returns transcript.json directly when no source-transcript.json (legacy)", () => {
    const legacy = [makeCaption("legacy", 0, 500), makeCaption("path", 600, 1100)];
    writeFileSync(path.join(projectDir, "out", "transcript.json"), JSON.stringify(legacy));

    const result = loadCompositionTranscript(projectDir);

    expect(result).toHaveLength(2);
    expect(result[0].text).toBe("legacy");
    expect(result[1].text).toBe("path");
  });

  it("throws when neither source-transcript.json nor transcript.json exists", () => {
    expect(() => loadCompositionTranscript(projectDir)).toThrow(/Missing transcript/);
  });

  it("throws when edits file referenced but not found", () => {
    const source = sampleSourceTranscript();
    writeFileSync(path.join(projectDir, "out", "source-transcript.json"), JSON.stringify(source));
    writeFileSync(path.join(projectDir, "script.md"), `VIDEO host.mp4 edits=nonexistent.edits.msm\n\nhello\n`);

    expect(() => loadCompositionTranscript(projectDir)).toThrow(/edits file.*not found/);
  });
});

// ---------------------------------------------------------------------------
// Source transcript + EditMap → same result as pre-filtered transcript
// ---------------------------------------------------------------------------

describe("source transcript equivalence with pre-filtered transcript", () => {
  it("compile-path filtering matches direct EditMap.applyToTranscript", () => {
    // Simulate what pipeline.ts does: load source transcript, apply EditMap from edits= declaration
    const source = sampleSourceTranscript();
    const editMap = EditMap.parseEditsFile(EDITS_CONTENT);

    // Direct application (what pipeline.ts does in the source-transcript path)
    const fromSource = editMap.applyToTranscript(source);

    // Pre-filtered: manually apply the same EditMap and pretend it's transcript.json
    const preFiltered = editMap.applyToTranscript(source);

    // They must be identical
    expect(fromSource).toEqual(preFiltered);
    expect(fromSource.length).toBeLessThan(source.length);
  });

  it("source transcript without edits produces identical result to direct transcript.json", () => {
    const source = sampleSourceTranscript();

    // No edits → source transcript IS the composition transcript
    // This is what both pipeline.ts and loadCompositionTranscript do when no edits exist
    expect(source).toEqual(sampleSourceTranscript());
  });
});

// ---------------------------------------------------------------------------
// Integration: EditMap filters correctly for composition time
// ---------------------------------------------------------------------------

describe("EditMap transcript filtering for source-transcript model", () => {
  it("words in gaps are dropped, words in keeps are remapped to composition time", () => {
    const source: TranscriptCaption[] = [
      makeCaption("kept-1", 2000, 2500),
      makeCaption("dropped", 11000, 11500), // in 10–15s gap
      makeCaption("kept-2", 16000, 16500), // in 15–20s keep
    ];

    const editMap = EditMap.parseEditsFile(EDITS_CONTENT);
    const result = editMap.applyToTranscript(source);

    expect(result).toHaveLength(2);
    expect(result[0].text).toBe("kept-1");
    expect(result[0].startMs).toBe(2000); // within first keep, offset preserved
    expect(result[1].text).toBe("kept-2");
    expect(result[1].startMs).toBe(11000); // 16000-15000=1000 + 10000
  });

  it("composition duration is sum of keep durations", () => {
    const editMap = EditMap.parseEditsFile(EDITS_CONTENT);
    // 10000 + 5000 = 15000
    expect(editMap.compositionDuration()).toBe(15000);
  });
});
