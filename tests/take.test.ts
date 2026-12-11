import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { statusLines } from "../src/commands/status";
import { parseTake, uncoveredKeeps } from "../src/take";

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-take-"));
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), body);
  }
  return root;
}

const DESCRIPT = `descript:
  syncedHead: abc
  projectName: "the project"
  compositionName: "edit"
  tracks:
    - name: Adam Bell
      file: head.mp4
`;
const TAKE = `
# what was done
take:
  source: head-raw.mp4
  picture:
    file: head.mp4            # what the scripts play
    grade: cut
    whiten: 0.6
  audio:
    file: audio/enhanced.wav
    by: auphonic gentle
    in: head.mp4, main.mp4
`;

describe("parseTake", () => {
  it("reads the take: block and nothing of the descript: one", () => {
    expect(parseTake(DESCRIPT + TAKE)).toEqual({
      source: "head-raw.mp4",
      picture: { file: "head.mp4", grade: "cut", whiten: "0.6" },
      audio: { file: "audio/enhanced.wav", by: "auphonic gentle", in: "head.mp4, main.mp4" },
    });
  });

  it("is null without one, and stops at the next top-level key", () => {
    expect(parseTake(DESCRIPT)).toBeNull();
    expect(parseTake(`take:\n  source: "a b.mp4"\nother:\n  source: no\n`)).toEqual({ source: "a b.mp4" });
  });
});

describe("uncoveredKeeps", () => {
  it("is the keeps no graded range holds", () => {
    const msm = "# cut\n1000-2000\n5000-6000 # late\n9000-9500\n";
    expect(
      uncoveredKeeps(msm, [
        [0, 3000],
        [8000, 10000],
      ]),
    ).toEqual([[5000, 6000]]);
  });

  it("stops a keep 200 ms short of the take's end: there are no frames past it to grade", () => {
    expect(uncoveredKeeps("9000-10050\n", [[8000, 9800]], 10000)).toEqual([]);
    expect(uncoveredKeeps("9000-10050\n", [[8000, 9700]], 10000)).toEqual([[9000, 9800]]);
  });
});

describe("statusLines", () => {
  afterEach(() => delete process.env.STUDIO_SCRIPT);

  const files = (over: Record<string, string> = {}) => ({
    "studio.yaml": "name: x\n",
    "a.md": "VIDEO main rec/main.mp4 edits=rec/cut.edits.msm\nVIDEO head rec/head.mp4 edits=rec/cut.edits.msm\n\nHi.\n",
    "media/rec/cut.edits.msm": "1000-2000\n5000-6000\n",
    "media/rec/project.yaml": DESCRIPT + TAKE,
    "media/rec/head-raw.mp4": "x",
    "media/rec/head.mp4": "x",
    "media/rec/main.mp4": "x",
    "media/rec/head.mp4.keeps.json": JSON.stringify({ processedMs: [[0, 7000]] }),
    "media/rec/audio/enhanced.wav.dvc": "outs:\n",
    ...over,
  });

  it("a take whose files match its record: no warnings", () => {
    const lines = statusLines(project(files()));
    expect(lines[0]).toBe('media/rec   a   Descript "the project" / "edit"');
    expect(lines.join("\n")).toContain("graded over the cut, whitened 0.6");
    expect(lines.join("\n")).toContain("in DVC, not on this machine");
    expect(lines.filter((l) => l.includes("⚠"))).toEqual([]);
  });

  it("warns when the cut reaches frames the picture was not graded over", () => {
    const root = project(files({ "media/rec/head.mp4.keeps.json": JSON.stringify({ processedMs: [[0, 3000]] }) }));
    expect(statusLines(root).filter((l) => l.includes("⚠"))).toEqual([
      "  ⚠ the cut uses 1.0 s the picture was not graded over (black in a render): 0:05–0:06",
    ]);
  });

  it("warns when the scripts play the untreated recording, or the treated file is gone", () => {
    const raw = files({
      "a.md": "VIDEO head rec/head-raw.mp4 edits=rec/cut.edits.msm\n\nHi.\n",
    });
    const warnings = statusLines(project(raw)).filter((l) => l.includes("⚠"));
    expect(warnings).toContain("  ⚠ no script plays head.mp4 (they play head-raw.mp4)");
    expect(warnings).toContain("  ⚠ a script plays head-raw.mp4, the untreated recording");

    const gone = files();
    delete (gone as Record<string, string>)["media/rec/head.mp4"];
    expect(statusLines(project(gone)).find((l) => l.includes("⚠"))).toBe("  ⚠ head.mp4 is missing");
  });

  it("says so when a take has no record", () => {
    const lines = statusLines(project(files({ "media/rec/project.yaml": DESCRIPT })));
    expect(lines.join("\n")).toContain("take      no record");
  });
});
