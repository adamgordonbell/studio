/**
 * chapters.test.ts — heading markers → chapters, in the three shapes that leave the toolkit.
 *
 * The marker times come from the reference-episode backup with a composition cut into
 * pieces, so the times under test are real composition times, not hand-written numbers.
 * The MP3 half needs ffmpeg with an MP3 encoder and skips without one.
 */

import { describe, it, expect } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits";
import { applyEdits } from "../lib/store/apply-edits";
import { listMarkers } from "../lib/markers";
import { chaptersFromJson, chaptersFromMarkers, headingAnchor, toFfmetadata, toPodcastChapters, toToc } from "../lib/chapters";
import { mediaDurationS, readFileChapters, writeMp3Chapters } from "../lib/chapters-mp3";
import type { ResolvedProject } from "../lib/types";

const COMP = "test-chapters";

/** The reference episode's sequence as one composition, cut into four pieces at word starts, a marker on three. */
async function projectWithMarkers(): Promise<{ project: ResolvedProject; cuts: number[]; total: number }> {
  const zip = await JSZip.loadAsync(readFileSync(join(__dirname, "fixtures/120/120-sequence-small.debackup")));
  let p = resolveProject(JSON.parse(await zip.file("document.json")!.async("string")));
  p = applyEdits(p, computeCreateCompositionEdits(p, { compositionName: COMP }).edits);
  const comp = () => p.compositions.find((c) => c.composition.name === COMP)!;
  const whole = comp().taus.find((t) => t.audioSegment?.mediaRefId)!;
  const seg = whole.audioSegment!;
  const words = (p.sequenceWordsById.get(seg.mediaRefId!) ?? []).filter((w) => w.startTime > seg.offset + 5);
  const at = [words[10].startTime, words[40].startTime, words[80].startTime];
  const bounds = [seg.offset, ...at, seg.offset + seg.duration];
  const pieces = bounds.slice(0, -1).map((from, i) => ({ mediaRefId: seg.mediaRefId!, offset: from, duration: bounds[i + 1] - from, gain: seg.gain, speed: seg.speed, suppressAutoMerge: true }));
  p = applyEdits(p, [{ type: "replaceTau", tauId: whole.id, newTaus: pieces }]);
  const taus = comp().taus;
  const marker = (id: string, text: string, i: number, location = 0) => ({ type: "markerComponent", id, text, tauAnchor: { tauId: taus[i].id, location } });
  const tl = comp().composition.timeline as unknown as { noAudioTrack?: { components: unknown[] } };
  // Stored out of order on purpose, with a draft-style duplicate on the second section.
  tl.noAudioTrack = { components: [marker("m-3", "### Third", 3), marker("m-1", "Intro", 0), marker("m-2", "Second Section", 2), marker("m-2b", "second (B)", 2)] };
  p = resolveProject(p.doc);
  const speed = seg.speed || 1;
  return { project: p, cuts: at.map((t) => (t - seg.offset) / speed), total: seg.duration / speed };
}

describe("chapters from a composition's markers", () => {
  it("puts each chapter at its marker's composition time, in playback order", async () => {
    const { project, cuts } = await projectWithMarkers();
    const { chapters, dropped, estimated } = chaptersFromMarkers(listMarkers(project, COMP));
    expect(chapters.map((c) => c.title)).toEqual(["Intro", "Second Section", "Third"]);
    expect(chapters[0].startTime).toBe(0);
    expect(chapters[1].startTime).toBeCloseTo(cuts[1], 3);
    expect(chapters[2].startTime).toBeCloseTo(cuts[2], 3);
    expect(chapters.map((c) => c.level)).toEqual([2, 2, 3]);
    expect(dropped).toEqual([{ title: "second (B)", reason: 'same start as "Second Section"' }]);
    expect(estimated).toEqual([]);
  });

  it("shifts every chapter by a lead-in offset", async () => {
    const { project, cuts } = await projectWithMarkers();
    const { chapters } = chaptersFromMarkers(listMarkers(project, COMP), { offsetS: 12.5 });
    expect(chapters[0].startTime).toBe(12.5);
    expect(chapters[1].startTime).toBeCloseTo(cuts[1] + 12.5, 3);
  });

  it("estimates a time inside the clip for an anchor past its start, and says so", async () => {
    const { project, cuts } = await projectWithMarkers();
    const comp = project.compositions.find((c) => c.composition.name === COMP)!;
    const tl = comp.composition.timeline as unknown as { noAudioTrack: { components: { id: string; tauAnchor: { tauId: string; location: number } }[] } };
    const third = tl.noAudioTrack.components.find((c) => c.id === "m-3")!;
    const tau = comp.taus.find((t) => t.id === third.tauAnchor.tauId)!;
    third.tauAnchor.location = Math.floor(tau.text.string.length / 2);
    const moved = resolveProject(project.doc);
    const m3 = listMarkers(moved, COMP).find((m) => m.id === "m-3")!;
    expect(m3.compTime).toBeCloseTo(cuts[2], 3); // the listing still reports the clip's start
    expect(m3.inTauS).toBeGreaterThan(0);
    const { chapters, estimated } = chaptersFromMarkers(listMarkers(moved, COMP));
    expect(chapters[2].startTime).toBeCloseTo(m3.compTime + m3.inTauS, 3);
    expect(estimated).toEqual(["Third"]);
  });
});

describe("chapter formats", () => {
  const chapters = [
    { title: "Intro", startTime: 0, level: 2 },
    { title: "CVS & the Lawsuit", startTime: 111.074, level: 2 },
    { title: "Why = Matters; #1", startTime: 3725.9, level: 3 },
  ];

  it("writes Podcasting 2.0 chapters JSON", () => {
    expect(toPodcastChapters(chapters)).toEqual({
      version: "1.2.0",
      chapters: [
        { startTime: 0, title: "Intro" },
        { startTime: 111.074, title: "CVS & the Lawsuit" },
        { startTime: 3725.9, title: "Why = Matters; #1" },
      ],
    });
  });

  it("reads its own chapters JSON back, and a bare marker listing", () => {
    expect(chaptersFromJson(toPodcastChapters(chapters)).chapters.map((c) => [c.title, c.startTime])).toEqual(chapters.map((c) => [c.title, c.startTime]));
    expect(chaptersFromJson([{ text: "## A", compTime: 3 }]).chapters).toEqual([{ title: "A", startTime: 3, level: 2 }]);
    expect(() => chaptersFromJson({ chapters: [{ title: "x" }] })).toThrow(/entry 1/);
    expect(() => chaptersFromJson({})).toThrow(/expected an array/);
  });

  it("writes a page TOC with Goldmark heading ids, whole seconds and minutes past 59", () => {
    expect(toToc(chapters)).toEqual([
      { id: "intro", title: "Intro", time: "00:00", seconds: 0, level: 2 },
      { id: "cvs--the-lawsuit", title: "CVS & the Lawsuit", time: "01:51", seconds: 111, level: 2 },
      { id: "why--matters-1", title: "Why = Matters; #1", time: "62:05", seconds: 3725, level: 3 },
    ]);
    expect(headingAnchor("The Job She Didn't Believe In")).toBe("the-job-she-didnt-believe-in");
    expect(headingAnchor("What Does **This** Company Need?")).toBe("what-does-this-company-need");
  });

  it("writes ffmetadata with each chapter ending where the next starts, escaping its syntax", () => {
    const meta = toFfmetadata(chapters, 4000);
    expect(meta.startsWith(";FFMETADATA1\n")).toBe(true);
    expect(meta).toContain("START=111074\nEND=3725900\ntitle=CVS & the Lawsuit");
    expect(meta).toContain("START=3725900\nEND=4000000\ntitle=Why \\= Matters\\; \\#1");
  });

  it("refuses chapters that start past the end of the audio", () => {
    expect(() => toFfmetadata(chapters, 3000)).toThrow(/different clocks/);
  });
});

function ffmpegCanEncodeMp3(): boolean {
  try {
    return /\blibmp3lame\b/.test(execFileSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    return false;
  }
}
const HAVE_FFMPEG = ffmpegCanEncodeMp3();
if (!HAVE_FFMPEG) console.warn("chapters.test.ts: ffmpeg with libmp3lame not found — skipping the ID3 chapter tests");

describe.skipIf(!HAVE_FFMPEG)("ID3 chapters in an MP3", () => {
  const chapters = [
    { title: "Intro", startTime: 0, level: 2 },
    { title: "Second; Section", startTime: 2.5, level: 2 },
    { title: "Outro", startTime: 6, level: 2 },
  ];

  function withMp3(run: (mp3: string, dir: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "chapters-test-"));
    try {
      const mp3 = join(dir, "tone.mp3");
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=8", "-c:a", "libmp3lame", "-b:a", "64k", "-metadata", "title=Kept Title", mp3]);
      run(mp3, dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("writes the chapters in place, keeps the tags and the audio length", () => {
    withMp3((mp3) => {
      const before = mediaDurationS(mp3);
      const written = writeMp3Chapters(mp3, chapters);
      expect(written.map((c) => c.title)).toEqual(["Intro", "Second; Section", "Outro"]);
      const read = readFileChapters(mp3);
      expect(read.map((c) => c.startTime)).toEqual([0, 2.5, 6]);
      expect(read[1].endTime).toBe(6);
      expect(read[2].endTime).toBeCloseTo(before, 2);
      expect(mediaDurationS(mp3)).toBeCloseTo(before, 2);
      const tags = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format_tags=title", "-of", "csv=p=0", mp3], { encoding: "utf-8" });
      expect(tags.trim()).toBe("Kept Title");
      // The frames are really ID3 CHAP/CTOC, not something only ffprobe understands.
      const head = readFileSync(mp3).subarray(0, 4096).toString("latin1");
      expect(head.startsWith("ID3")).toBe(true);
      expect(head).toContain("CTOC");
      expect(head.split("CHAP").length - 1).toBe(3);
    });
  });

  it("replaces chapters already in the file, and can write to a copy", () => {
    withMp3((mp3, dir) => {
      writeMp3Chapters(mp3, chapters);
      const copy = join(dir, "tagged.mp3");
      writeMp3Chapters(mp3, [chapters[0], { title: "Only Other", startTime: 4, level: 2 }], copy);
      expect(readFileChapters(copy).map((c) => c.title)).toEqual(["Intro", "Only Other"]);
      expect(readFileChapters(mp3)).toHaveLength(3); // the source is untouched
    });
  });

  it("leaves the file alone when a chapter starts past its end", () => {
    withMp3((mp3) => {
      const before = readFileSync(mp3);
      expect(() => writeMp3Chapters(mp3, [...chapters, { title: "Late", startTime: 60, level: 2 }])).toThrow(/different clocks/);
      expect(readFileSync(mp3).equals(before)).toBe(true);
    });
  });
});
