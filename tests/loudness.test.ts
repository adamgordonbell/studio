import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loudnessLine, measureLoudness, parseIntegrated, TARGET_LUFS } from "../src/tools/loudness";

const SUMMARY = `[Parsed_ebur128_0 @ 0x1] t: 2.9 TARGET:-23 LUFS M: -30.1 S: -30.2 I: -12.0 LUFS LRA: 0.0 LU
[Parsed_ebur128_0 @ 0x1] Summary:

  Integrated loudness:
    I:         -35.0 LUFS
    Threshold: -45.2 LUFS

  Loudness range:
    LRA:         3.0 LU
`;

describe("parseIntegrated", () => {
  it("reads the summary's figure, not a running one from the log above it", () => {
    expect(parseIntegrated(SUMMARY)).toBe(-35);
  });
  it("is null with no summary, and for a track that never rose above the gate", () => {
    expect(parseIntegrated("no audio here")).toBeNull();
    expect(parseIntegrated("Summary:\n    I:         -70.0 LUFS\n")).toBeNull();
  });
});

describe("loudnessLine", () => {
  it("warns about a take rendered as recorded, and names the fix", () => {
    const line = loudnessLine(-35);
    expect(line.warn).toBe(true);
    expect(line.text).toContain("19 dB quieter");
    expect(line.text).toContain("studio audio");
  });
  it("says nothing more than the level when it is near the target", () => {
    expect(loudnessLine(TARGET_LUFS - 2.8)).toEqual({ text: "sound     -18.8 LUFS", warn: false });
    expect(loudnessLine(-14.8).warn).toBe(false);
  });
  it("warns about one mastered far too loud", () => {
    expect(loudnessLine(-9).warn).toBe(true);
  });
  it("does not warn when there is nothing to measure", () => {
    expect(loudnessLine(null).warn).toBe(false);
  });
});

describe("measureLoudness", () => {
  it("measures a file: a quieter tone reads lower by the gain taken off", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "loudness-"));
    const tone = (name: string, volume: string) => {
      const file = path.join(dir, name);
      const args = ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-af", `volume=${volume}`];
      execFileSync("ffmpeg", [...args, "-y", file]);
      return file;
    };
    const loud = measureLoudness(tone("loud.wav", "0dB"));
    const quiet = measureLoudness(tone("quiet.wav", "-20dB"));
    expect(loud).not.toBeNull();
    expect(quiet).not.toBeNull();
    expect(loud! - quiet!).toBeCloseTo(20, 0);
  });
  it("is null for a file that is not there", () => {
    expect(measureLoudness("/nonexistent/nothing.mp4")).toBeNull();
  });
});
