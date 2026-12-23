/**
 * seams.test.ts — seam extraction + classification (lib/seams.ts).
 *
 * Two substrates: the ui-edit fixture (a real 8-tau cut of "adam and don", one media,
 * 7 seams) for the extraction walk, and hand-built documents for the edge rules —
 * contiguous taus merging into one piece, spacer taus becoming `silenceMs`, a second
 * media making a `source` seam, loose media making an `insert`, speed only moving the
 * composition clock. Plus the pure helpers: kind boundaries, duration parsing, filters,
 * formatting.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import { resolveProject } from "../lib/doc-helpers.js";
import type { DescriptDocument, Tau } from "../lib/types.js";
import {
  classifyJump,
  countKinds,
  extractSeams,
  filterSeams,
  fmtCompTime,
  fmtJump,
  parseDurationMs,
  summaryLine,
  SPACER_MAX_MS,
  SKIP_MAX_MS,
} from "../lib/seams.js";

const FIXTURE_GZ = join(__dirname, "fixtures/ui-edit/document.json.gz");
const loadFixture = (): DescriptDocument =>
  JSON.parse(gunzipSync(readFileSync(FIXTURE_GZ)).toString("utf-8")) as DescriptDocument;

// ─── fixture ────────────────────────────────────────────────────────────────

describe("extractSeams on the ui-edit fixture", () => {
  const project = resolveProject(loadFixture());
  const comp = project.compositions.find((c) => c.composition.name === "ui-edit-fixture")!;
  const seams = extractSeams(project, comp);

  it("finds one seam per join between the 8 taus (all non-contiguous)", () => {
    expect(comp.taus).toHaveLength(8);
    expect(seams).toHaveLength(7);
    expect(seams.map((s) => s.index)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("classifies by source distance: 1 spacer, 5 skips, 1 jump, nothing cross-media", () => {
    expect(countKinds(seams)).toEqual({ spacer: 1, skip: 5, jump: 1, source: 0, insert: 0 });
    expect(summaryLine(seams)).toBe("7 seams: 1 spacer · 5 skip · 1 jump · 0 source · 0 insert");
  });

  it("measures each jump on the source clock from the taus themselves", () => {
    const taus = comp.taus;
    for (const s of seams) {
      const a = taus[s.index].audioSegment!;
      const b = taus[s.index + 1].audioSegment!;
      expect(s.fromSourceMs).toBe(Math.round((a.offset + a.duration) * 1000));
      expect(s.toSourceMs).toBe(Math.round(b.offset * 1000));
      expect(s.jumpMs).toBe(s.toSourceMs - s.fromSourceMs);
      expect(s.jumpMs).not.toBe(0);
      expect(s.silenceMs).toBe(0);
    }
  });

  it("puts compMs on the composition clock: cumulative rendered duration, strictly increasing, inside the comp", () => {
    let acc = 0;
    const starts: number[] = [];
    for (const t of comp.taus) {
      starts.push(Math.round(acc * 1000));
      acc += (t.audioSegment!.duration ?? 0) / (t.audioSegment!.speed || 1);
    }
    for (const s of seams) expect(s.compMs).toBe(starts[s.index + 1]);
    for (let i = 1; i < seams.length; i++) expect(seams[i].compMs).toBeGreaterThan(seams[i - 1].compMs);
    expect(seams[seams.length - 1].compMs).toBeLessThan(comp.duration * 1000);
  });

  it("names the media as the sequence and quotes words either side", () => {
    for (const s of seams) {
      expect(s.fromMedia).toEqual(s.toMedia);
      expect(s.toMedia.role).toBe("sequence");
      expect(s.toMedia.name).toBe("adam and don");
      expect(s.wordsBefore.split(" ").length).toBeLessThanOrEqual(4);
      expect(s.wordsAfter.split(" ").length).toBeLessThanOrEqual(4);
      expect(s.wordsBefore.length).toBeGreaterThan(0);
      expect(s.wordsAfter.length).toBeGreaterThan(0);
    }
  });
});

// ─── hand-built documents for the edge rules ────────────────────────────────

const SEQ = "seq-ref";
const SEQ2 = "seq-ref-2";
const LOOSE = "loose-media";

function tau(
  id: string,
  text: string,
  seg?: Omit<Partial<NonNullable<Tau["audioSegment"]>>, "offset"> & { offset: number; duration: number },
  extra?: Partial<Tau>,
): Tau {
  return {
    id,
    text: { string: text, attributes: [] },
    ...(seg ? { audioSegment: { mediaRefId: SEQ, gain: 1, speed: 1, ...seg } } : {}),
    ...extra,
  } as Tau;
}

/**
 * A doc with two one-track sequences (SEQ, SEQ2) and one loose media ref, one composition.
 * Shaped the way resolveProject discovers things: a sequence is a mediaRef with
 * `audio.trackSceneIds` + a non-empty alignment + a transcript whose taus play it; a track
 * is a sequenceScene whose taus play a mediaRef with alignment + its own transcript.
 */
function buildDoc(taus: Tau[]): DescriptDocument {
  const oneWord = [{ word: "x", startTime: 0, endTime: 1 }];
  const playing = (ref: string) => ({
    superTau: { taus: [tau("p-" + ref, "x", { offset: 0, duration: 4000, mediaRefId: ref })] },
  });
  const mkRef = (id: string, trackIds?: string[]) => ({
    id,
    audio: { duration: 4000, ...(trackIds ? { trackSceneIds: trackIds } : {}) },
    voiceover: { metadata: { alignment: oneWord } },
  });
  return {
    documentVersion: 1,
    projectId: "t",
    voices: [],
    mediaLibrary: {
      mediaRefs: [
        mkRef(SEQ, ["scene-1"]),
        mkRef("track-1"),
        mkRef(SEQ2, ["scene-2"]),
        mkRef("track-2"),
        { id: LOOSE, name: "b-roll.mp4", video: {} },
      ],
    },
    sequenceScenes: [
      { id: "scene-1", name: "cam-1", timeline: playing("track-1") },
      { id: "scene-2", name: "cam-2", timeline: playing("track-2") },
    ],
    transcripts: [
      { id: "tr-1", name: "walk one", timeline: playing(SEQ) },
      { id: "tr-t1", name: "cam-1", timeline: playing("track-1") },
      { id: "tr-2", name: "walk two", timeline: playing(SEQ2) },
      { id: "tr-t2", name: "cam-2", timeline: playing("track-2") },
    ],
    compositions: [{ id: "c", name: "comp", timeline: { superTau: { taus } } }],
  } as unknown as DescriptDocument;
}

const seamsOf = (taus: Tau[]) => {
  const project = resolveProject(buildDoc(taus));
  return extractSeams(project, project.compositions[0]);
};

describe("extractSeams edge rules", () => {
  it("merges contiguous taus of the same media into one piece (a paragraph split is not a seam)", () => {
    const s = seamsOf([
      tau("a", "one two", { offset: 0, duration: 2 }),
      tau("b", "three four", { offset: 2, duration: 2 }), // abuts a exactly
      tau("c", "five six", { offset: 4.0005, duration: 2 }), // 0.5 ms gap: still contiguous
      tau("d", "seven eight", { offset: 10, duration: 2 }), // a real cut
    ]);
    expect(s).toHaveLength(1);
    expect(s[0].fromSourceMs).toBe(6001);
    expect(s[0].toSourceMs).toBe(10000);
    expect(s[0].compMs).toBe(6000);
    expect(s[0].wordsBefore).toBe("five six"); // the last tau of the merged run
    expect(s[0].wordsAfter).toBe("seven eight");
  });

  it("quotes the last/first WORDS of a piece, skipping wordless pause taus at its edges", () => {
    const s = seamsOf([
      tau("a", "said this", { offset: 0, duration: 2 }),
      tau("a-pause", "", { offset: 2, duration: 0.4 }), // kept trailing pause, contiguous
      tau("b-pause", "", { offset: 10, duration: 0.3 }), // kept leading pause
      tau("b", "then that", { offset: 10.3, duration: 2 }),
    ]);
    expect(s).toHaveLength(1);
    expect(s[0].wordsBefore).toBe("said this");
    expect(s[0].wordsAfter).toBe("then that");
    expect(s[0].compMs).toBe(2400);
  });

  it("skips spacer taus but reports their comp time as silenceMs, with compMs after the silence", () => {
    const s = seamsOf([
      tau("a", "hello there", { offset: 0, duration: 2 }),
      { id: "sp", text: { string: "", attributes: [] }, audioSegment: { offset: 0, duration: 0.75 } } as unknown as Tau, // spacer: no mediaRefId
      tau("b", "general kenobi", { offset: 3, duration: 2 }),
    ]);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({
      compMs: 2750,
      silenceMs: 750,
      fromSourceMs: 2000,
      toSourceMs: 3000,
      jumpMs: 1000,
      kind: "spacer",
    });
  });

  it("a spacer between two source-contiguous taus is still a seam (the silence was inserted)", () => {
    const s = seamsOf([
      tau("a", "x", { offset: 0, duration: 2 }),
      { id: "sp", text: { string: "", attributes: [] }, audioSegment: { offset: 0, duration: 0.5 } } as unknown as Tau,
      tau("b", "y", { offset: 2, duration: 2 }),
    ]);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ jumpMs: 0, kind: "spacer", silenceMs: 500 });
  });

  it("uses speed for the composition clock only — the source jump is unchanged", () => {
    const s = seamsOf([
      tau("a", "fast bit", { offset: 0, duration: 4, speed: 2 }), // plays in 2 s
      tau("b", "normal", { offset: 10, duration: 2 }),
    ]);
    expect(s[0].compMs).toBe(2000);
    expect(s[0].jumpMs).toBe(6000);
    expect(s[0].kind).toBe("skip");
  });

  it("flags a different sequence as `source` with no jump, naming both sides", () => {
    const s = seamsOf([
      tau("a", "from walk one", { offset: 100, duration: 2 }),
      tau("b", "into walk two", { offset: 100, duration: 2, mediaRefId: SEQ2 }),
      tau("c", "back again", { offset: 102, duration: 2 }),
    ]);
    expect(s).toHaveLength(2);
    expect(s[0]).toMatchObject({
      kind: "source",
      jumpMs: null,
      fromMedia: { name: "walk one", role: "sequence" },
      toMedia: { name: "walk two", role: "sequence" },
    });
    expect(s[1]).toMatchObject({
      kind: "source",
      jumpMs: null,
      fromMedia: { name: "walk two" },
      toMedia: { name: "walk one" },
    });
  });

  it("flags loose media as `insert`", () => {
    const s = seamsOf([
      tau("a", "talking", { offset: 0, duration: 2 }),
      tau("b", "", { offset: 0, duration: 3, mediaRefId: LOOSE }),
      tau("c", "talking more", { offset: 2, duration: 2 }),
    ]);
    expect(s).toHaveLength(2);
    expect(s[0]).toMatchObject({ kind: "insert", jumpMs: null, toMedia: { name: "b-roll.mp4", role: "media" } });
    expect(s[1]).toMatchObject({ kind: "source", toMedia: { name: "walk one" } });
    expect(s[1].compMs).toBe(5000);
  });

  it("classifies a backward move as `jump` however small", () => {
    const s = seamsOf([tau("a", "x", { offset: 10, duration: 2 }), tau("b", "y", { offset: 11.5, duration: 2 })]);
    expect(s[0]).toMatchObject({ jumpMs: -500, kind: "jump" });
  });

  it("a struck tau is cut from playback: what is either side of it meets, with no silence between", () => {
    const s = seamsOf([
      tau("a", "x", { offset: 0, duration: 2 }),
      tau("b", "struck", { offset: 2, duration: 3 }, { isBlocked: true }),
      tau("c", "y", { offset: 5, duration: 2 }),
    ]);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ fromSourceMs: 2000, toSourceMs: 5000, jumpMs: 3000, kind: "skip", silenceMs: 0, wordsBefore: "x", wordsAfter: "y" });
  });

  it("a tau at gain 0 still shows its picture: it is a piece like any other", () => {
    const s = seamsOf([
      tau("a", "x", { offset: 0, duration: 2 }),
      tau("b", "muted", { offset: 2, duration: 1, gain: 0 }), // contiguous: same piece
      tau("c", "y", { offset: 20, duration: 2 }),
    ]);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ compMs: 3000, fromSourceMs: 3000, toSourceMs: 20000 });
  });
});

// ─── kind boundaries ────────────────────────────────────────────────────────

describe("classifyJump boundaries", () => {
  it("spacer is strictly under 2 s", () => {
    expect(classifyJump(0)).toBe("spacer");
    expect(classifyJump(1)).toBe("spacer");
    expect(classifyJump(SPACER_MAX_MS - 1)).toBe("spacer");
    expect(classifyJump(SPACER_MAX_MS)).toBe("skip");
  });
  it("skip runs 2 s up to and including 10 s", () => {
    expect(classifyJump(5000)).toBe("skip");
    expect(classifyJump(SKIP_MAX_MS)).toBe("skip");
    expect(classifyJump(SKIP_MAX_MS + 1)).toBe("jump");
  });
  it("any backward move is a jump", () => {
    expect(classifyJump(-1)).toBe("jump");
    expect(classifyJump(-1500)).toBe("jump");
    expect(classifyJump(-600000)).toBe("jump");
  });
});

// ─── filters ────────────────────────────────────────────────────────────────

describe("filterSeams", () => {
  const project = resolveProject(loadFixture());
  const comp = project.compositions.find((c) => c.composition.name === "ui-edit-fixture")!;
  const all = extractSeams(project, comp);

  it("--min / --max bound |jump|", () => {
    const min2 = filterSeams(all, { minMs: 2000 });
    expect(min2.every((s) => Math.abs(s.jumpMs!) >= 2000)).toBe(true);
    expect(min2).toHaveLength(6); // everything but the one spacer
    const band = filterSeams(all, { minMs: 2000, maxMs: 10000 });
    expect(band).toHaveLength(5);
    expect(band.every((s) => s.kind === "skip")).toBe(true);
  });

  it("cross-media seams pass --min and fail --max (no jump to measure)", () => {
    const s = seamsOf([
      tau("a", "x", { offset: 0, duration: 1 }),
      tau("b", "y", { offset: 0, duration: 1, mediaRefId: SEQ2 }),
    ]);
    expect(filterSeams(s, { minMs: 60000 })).toHaveLength(1);
    expect(filterSeams(s, { maxMs: 60000 })).toHaveLength(0);
  });

  it("--kind and --from/--to select on kind and composition time, without renumbering", () => {
    const jumps = filterSeams(all, { kinds: ["jump"] });
    expect(jumps).toHaveLength(1);
    expect(jumps[0].index).toBe(all.indexOf(jumps[0]));
    const window = filterSeams(all, { fromMs: all[2].compMs, toMs: all[4].compMs });
    expect(window.map((s) => s.index)).toEqual([2, 3, 4]);
  });
});

// ─── duration parsing + formatting ──────────────────────────────────────────

describe("parseDurationMs", () => {
  it("accepts 2s, 2, 1:30 and 500ms", () => {
    expect(parseDurationMs("2s")).toBe(2000);
    expect(parseDurationMs("2")).toBe(2000);
    expect(parseDurationMs("1:30")).toBe(90000);
    expect(parseDurationMs("500ms")).toBe(500);
  });
  it("accepts fractions and m:ss.s", () => {
    expect(parseDurationMs("0.5")).toBe(500);
    expect(parseDurationMs("2.5s")).toBe(2500);
    expect(parseDurationMs("1:02.5")).toBe(62500);
    expect(parseDurationMs("10:00")).toBe(600000);
    expect(parseDurationMs(" 3S ")).toBe(3000);
  });
  it("rejects junk", () => {
    expect(() => parseDurationMs("abc")).toThrow(/Bad duration/);
    expect(() => parseDurationMs("1:75")).toThrow(/under 60/);
    expect(() => parseDurationMs("")).toThrow();
    expect(() => parseDurationMs("2m")).toThrow();
  });
});

describe("formatting", () => {
  it("composition time is m:ss.s", () => {
    expect(fmtCompTime(0)).toBe("0:00.0");
    expect(fmtCompTime(65300)).toBe("1:05.3");
    expect(fmtCompTime(499366)).toBe("8:19.4");
  });
  it("jumps are signed seconds, m:ss past a minute, × for cross-media", () => {
    expect(fmtJump(1300)).toBe("+1.3s");
    expect(fmtJump(-45200)).toBe("−45.2s");
    expect(fmtJump(83000)).toBe("+1:23");
    expect(fmtJump(-600000)).toBe("−10:00");
    expect(fmtJump(null)).toBe("×");
  });
});
