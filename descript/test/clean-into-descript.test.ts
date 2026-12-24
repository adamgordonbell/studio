/**
 * clean-into-descript.test.ts — the offline integration test for docs/clean-into-descript.md.
 *
 * Exercises the FULL feature's intent without the high-level CLI: take a sequence's combined
 * markdown, apply a clean (corrections, caps/punct, N→1 merges, 1→N splits, paragraph breaks),
 * map it back to the tracks via the low-level primitives, roll up, and verify:
 *
 *   dump combined.md → "clean" it → liftCleanToSTT (T2) → distributeToTracks (T3)
 *     → setTrackWords ×track (T4) → rebuildSequenceAlignment (T5)
 *     → assert combined″ == combined′ (PutGet) + drift 0 + dominated word preserved (T6)
 *
 * Uses a dedup fixture (Adam wins, Don's overlapping "delta" is dominated) so every scenario
 * also proves the one-way collapse survives a count-changing clean.
 */
import { asTrack } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { liftCleanToSTT, distributeToTracks } from "../lib/clean-into-descript.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { textProblems } from "../lib/checked-clips.js";
import { resolveProject, makeTau } from "../lib/doc-helpers.js";
import { rebuildSequenceFromTracks } from "../lib/store/sequence-alignment.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";
import type { Edit } from "../lib/store/types.js";
import { setTrackWordsEdit } from "../lib/recording-words.js";
import type {
  DescriptDocument, AlignmentWord, SequenceScene, Transcript, MediaRef, ResolvedProject, Composition,
} from "../lib/types.js";

// ─── fixture (a two-speaker dedup project) ────────────────────────────────────
function w(word: string, start: number, end: number, spk: string): AlignmentWord {
  return { word, startTime: start, endTime: end, speaker: { speakerId: spk } };
}
function scene(sceneId: string, mediaRefId: string, text: string, duration = 12): SequenceScene {
  return { id: sceneId, name: sceneId, type: "sequence",
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(),
      taus: [Object.assign(makeTau({ text, mediaRefId, offset: asTrack(0), duration }), { id: `${sceneId}-tau` })] } } };
}
function mediaRef(id: string, alignment: AlignmentWord[], trackSceneIds?: string[]): MediaRef {
  return { id, audio: { duration: 12, ...(trackSceneIds ? { trackSceneIds } : {}) }, voiceover: { metadata: { alignment } } };
}
function transcript(mediaRefId: string, text: string): Transcript {
  return { id: crypto.randomUUID(), name: mediaRefId, type: "transcript", transcriptVoiceoverRefId: mediaRefId,
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(), taus: [makeTau({ text, mediaRefId, offset: asTrack(0), duration: 12 })] } } };
}
function fullSpanComp(name: string, combinedRefId: string, text: string): Composition {
  return { id: crypto.randomUUID(), name, type: "composition",
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(),
      taus: [Object.assign(makeTau({ text, mediaRefId: combinedRefId, offset: asTrack(0), duration: 12 }), { id: `${name}-tau` })] } } };
}

/**
 * Adam (track A, spkA): "alpha bravo charlie" — all win.
 * Don  (track B, spkB): "delta echo" — delta[0.5,0.6] overlaps bravo[0.4,0.7], SHORTER → dominated;
 *   echo[2.0,2.3] survives. Combined (dedup'd): "alpha bravo charlie echo".
 *
 * Word durations are realistic (sub-second): a real transcript word is ~0.3s, so a 2-word
 * merge is ~0.7s — well under MAX_WORD_DURATION (2.0s) and still long enough to duration-dominate
 * the 0.1s `delta`. (An earlier fixture used 2s words; a merge then hit the 2.0s clamp and
 * surfaced delta — a fixture artifact, not a real case.)
 */
function buildDedup(): { project: ResolvedProject; doc: DescriptDocument; seqId: string } {
  const aAlign = [w("alpha", 0, 0.3, "spkA"), w("bravo", 0.4, 0.7, "spkA"), w("charlie", 1.0, 1.3, "spkA")];
  const bAlign = [w("delta", 0.5, 0.6, "spkB"), w("echo", 2.0, 2.3, "spkB")];
  const combined = [w("alpha", 0, 0.3, "spkA"), w("bravo", 0.4, 0.7, "spkA"), w("charlie", 1.0, 1.3, "spkA"), w("echo", 2.0, 2.3, "spkB")];
  const doc: DescriptDocument = {
    documentVersion: 1, projectId: "cid", voices: [],
    mediaLibrary: { mediaRefs: [mediaRef("trkA", aAlign), mediaRef("trkB", bAlign), mediaRef("combined", combined, ["sceneA", "sceneB"])] },
    compositions: [fullSpanComp("full", "combined", "alpha bravo charlie echo\n")],
    sequenceScenes: [scene("sceneA", "trkA", "alpha bravo charlie\n"), scene("sceneB", "trkB", "delta echo\n")],
    transcripts: [transcript("trkA", "alpha bravo charlie\n"), transcript("trkB", "delta echo\n"), transcript("combined", "alpha bravo charlie echo\n")],
  };
  let project = resolveProject(doc);
  rebuildSequenceFromTracks(project, project.sequences[0]);
  project = resolveProject(doc);
  return { project, doc, seqId: "combined" };
}

// ─── pipeline helper (the low-level round-trip, no CLI) ───────────────────────
function runClean(project: ResolvedProject, seqId: string, cleanedMd: string) {
  const seq = project.sequences.find((s) => s.mediaRef.id === seqId)!;
  const lift = liftCleanToSTT(seq.formattedWords, cleanedMd);
  const updates = distributeToTracks(lift, seq);
  const edits: Edit[] = [
    ...updates.map((u) => setTrackWordsEdit(u.track, u.words)),
    { type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id },
  ];
  return { result: applyEdits(project, edits), lift, updates };
}

const combinedRaw = (p: ResolvedProject, seqId = "combined") =>
  renderFormattedWords(p.sequences.find((s) => s.mediaRef.id === seqId)!.formattedWords);
const combinedText = (p: ResolvedProject, seqId = "combined") => combinedRaw(p, seqId).trim().split(/\s+/).join(" ");
const trackWords = (p: ResolvedProject, id: string) => p.tracks.find((t) => t.mediaRef.id === id)!.formattedWords.map((x) => x.bare);
const compText = (p: ResolvedProject) => p.compositions[0].composition.timeline.superTau.taus[0].text.string.trim().split(/\s+/).join(" ");

// PutGet: combined″ render (normalized) equals the cleaned markdown (normalized).
const norm = (s: string) => s.trim().split(/\s+/).join(" ");

// ─── scenarios ────────────────────────────────────────────────────────────────
describe("clean-into-descript — markdown clean → tracks → rollup", () => {
  it("1:1 correction routes to its track; combined + comp updated; dominated word preserved; drift 0", () => {
    const { project, seqId } = buildDedup();
    const clean = "alfa bravo charlie echo\n"; // alpha → alfa (a mistranscription fix)
    const { result, lift } = runClean(project, seqId, clean);

    expect(lift.unsupported).toEqual([]);
    expect(combinedText(result)).toBe("alfa bravo charlie echo");
    expect(compText(result)).toBe("alfa bravo charlie echo");
    expect(trackWords(result, "trkA")).toEqual(["alfa", "bravo", "charlie"]);
    expect(trackWords(result, "trkB")).toEqual(["delta", "echo"]); // dominated delta still forward
    expect(textProblems(result.doc)).toEqual([]);
  });

  it("punctuation + capitalization only (no bare change) survives rollup, drift 0", () => {
    const { project, seqId } = buildDedup();
    const { result } = runClean(project, seqId, "Alpha, bravo charlie echo\n");
    expect(combinedText(result)).toBe("Alpha, bravo charlie echo");
    expect(textProblems(result.doc)).toEqual([]);
  });

  it("MERGE (N→1): 'alpha bravo' → 'Corecursive', span unioned, drift 0", () => {
    const { project, seqId } = buildDedup();
    const { result, lift } = runClean(project, seqId, "Corecursive charlie echo\n");
    expect(lift.unsupported).toEqual([]);
    expect(lift.lifted.find((l) => l.kind === "merge")?.word.startTime).toBe(0); // alpha.start
    expect(lift.lifted.find((l) => l.kind === "merge")?.word.endTime).toBe(0.7); // bravo.end (union)
    // bare preserves the spelling's case (like bareFromFormatted everywhere); matching normalizes.
    expect(trackWords(result, "trkA")).toEqual(["Corecursive", "charlie"]);
    expect(combinedText(result)).toBe("Corecursive charlie echo");
    expect(trackWords(result, "trkB")).toEqual(["delta", "echo"]); // dominated survives the merge
    expect(textProblems(result.doc)).toEqual([]);
  });

  it("SPLIT (1→N): 'charlie' → 'char lie', span subdivided, drift 0", () => {
    const { project, seqId } = buildDedup();
    const { result, lift } = runClean(project, seqId, "alpha bravo char lie echo\n");
    expect(lift.unsupported).toEqual([]);
    const pieces = lift.lifted.filter((l) => l.kind === "split").map((l) => [l.word.bare, l.word.startTime, l.word.endTime]);
    expect(pieces.map((p) => p[0])).toEqual(["char", "lie"]); // charlie[1.0,1.3] split into two
    expect(pieces[0][1]).toBe(1.0); // first piece keeps the original start
    expect(pieces[1][2]).toBe(1.3); // last piece keeps the original end
    expect(trackWords(result, "trkA")).toEqual(["alpha", "bravo", "char", "lie"]);
    expect(combinedText(result)).toBe("alpha bravo char lie echo");
    expect(textProblems(result.doc)).toEqual([]);
  });

  it("PARAGRAPH break inside a speaker's run flows up through the rollup", () => {
    const { project, seqId } = buildDedup();
    const { result } = runClean(project, seqId, "alpha\n\nbravo charlie echo\n");
    // word content unchanged…
    expect(combinedText(result)).toBe("alpha bravo charlie echo");
    // …but the paragraph break after "alpha" survives into the combined render
    expect(combinedRaw(result)).toContain("alpha\n\nbravo");
    expect(textProblems(result.doc)).toEqual([]);
  });

  it("MIX: merge + capitalization + punctuation in one clean (both tracks), drift 0, dominated preserved", () => {
    const { project, seqId } = buildDedup();
    // alpha bravo → "Corecursive" (merge, track A); charlie → "Charlie" (cap, the merge's anchor);
    // echo → "Echo!" (punct, track B). A real heavy clean stays anchored — adjacent edits keep
    // unchanged words between them, which is what lets the diff align them.
    const { result, lift } = runClean(project, seqId, "Corecursive Charlie Echo!\n");
    expect(lift.unsupported).toEqual([]);
    expect(combinedText(result)).toBe("Corecursive Charlie Echo!");
    expect(trackWords(result, "trkA")).toEqual(["Corecursive", "charlie"]); // bare keeps spelling case; charlie's bare unchanged (cap is formatting-only)
    expect(trackWords(result, "trkB")).toEqual(["delta", "echo"]); // delta dominated, echo cleaned
    expect(textProblems(result.doc)).toEqual([]);
  });

  it("PutGet holds: combined″ render equals the cleaned markdown for a mixed clean", () => {
    const { project, seqId } = buildDedup();
    const clean = "alfa bravo charlie echo\n";
    const { result } = runClean(project, seqId, clean);
    expect(norm(combinedRaw(result))).toBe(norm(clean));
  });

  it("idempotent: re-running the same clean against the cleaned project changes nothing new", () => {
    const { project, seqId } = buildDedup();
    const once = runClean(project, seqId, "Corecursive charlie echo\n").result;
    const twice = runClean(once, seqId, "Corecursive charlie echo\n").result;
    expect(combinedText(twice)).toBe("Corecursive charlie echo");
    expect(trackWords(twice, "trkB")).toEqual(["delta", "echo"]);
    expect(textProblems(twice.doc)).toEqual([]);
  });

  it("N:N anchor-less run → positional corrections (text-only, each keeps its source span)", () => {
    const { project, seqId } = buildDedup();
    const seq = project.sequences.find((s) => s.mediaRef.id === seqId)!;
    // "alpha bravo" → "alfa bravado": 2→2, no shared token → two positional corrections, no timing.
    const lift = liftCleanToSTT(seq.formattedWords, "alfa bravado charlie echo\n");
    expect(lift.unsupported).toEqual([]);
    expect(lift.lifted.filter((l) => l.kind === "redistribute")).toEqual([]); // text sufficed
    const alfa = lift.lifted.find((l) => l.word.bare === "alfa")!;
    expect([alfa.kind, alfa.word.startTime, alfa.word.endTime]).toEqual(["correction", 0, 0.3]); // alpha's span
    const brav = lift.lifted.find((l) => l.word.bare === "bravado")!;
    expect([brav.kind, brav.word.startTime, brav.word.endTime]).toEqual(["correction", 0.4, 0.7]); // bravo's span
  });

  it("N:M anchor-less rewrite → redistribute across the source span (timing fallback, flagged)", () => {
    const { project, seqId } = buildDedup();
    const seq = project.sequences.find((s) => s.mediaRef.id === seqId)!;
    // "alpha bravo" (2) → "one two three" (3): unequal, no anchor → distribute across [0, 0.7].
    const lift = liftCleanToSTT(seq.formattedWords, "one two three charlie echo\n");
    expect(lift.unsupported).toEqual([]);
    const redis = lift.lifted.filter((l) => l.kind === "redistribute");
    expect(redis.map((l) => l.word.bare)).toEqual(["one", "two", "three"]);
    expect(redis[0].word.startTime).toBe(0); // alpha.start
    expect(redis[redis.length - 1].word.endTime).toBe(0.7); // bravo.end
  });
});

// ─── deletions + rejection ────────────────────────────────────────────────────
describe("clean-into-descript — deletions recorded, cross-speaker rewrites rejected", () => {
  it("a DELETION is a recorded cut (in .deletions, not .unsupported — the gate rejects on count)", () => {
    const { project, seqId } = buildDedup();
    const seq = project.sequences.find((s) => s.mediaRef.id === seqId)!;
    const lift = liftCleanToSTT(seq.formattedWords, "alpha charlie echo\n"); // bravo dropped
    expect(lift.unsupported).toEqual([]);
    expect(lift.deletions.map((d) => d.sources.map((s) => s.bare))).toEqual([["bravo"]]);
  });

  it("an in-scope deletion is applied through the round-trip (charlie cut from track + combined)", () => {
    const { project, seqId } = buildDedup();
    // Delete charlie (dominates nothing). Deleting bravo instead would un-dominate delta and
    // resurface it — a real dedup interaction, out of scope for testing the deletion itself.
    const { result, lift } = runClean(project, seqId, "alpha bravo echo\n");
    expect(lift.deletions.length).toBe(1);
    expect(combinedText(result)).toBe("alpha bravo echo");
    expect(trackWords(result, "trkA")).toEqual(["alpha", "bravo"]); // charlie gone
    expect(trackWords(result, "trkB")).toEqual(["delta", "echo"]); // dominated delta still forward
    expect(textProblems(result.doc)).toEqual([]);
  });

  it("a CROSS-SPEAKER merge (charlie+echo span two tracks) throws in distribute", () => {
    const { project, seqId } = buildDedup();
    const seq = project.sequences.find((s) => s.mediaRef.id === seqId)!;
    const lift = liftCleanToSTT(seq.formattedWords, "alpha bravo charlieecho\n"); // charlie(A)+echo(B)
    expect(() => distributeToTracks(lift, seq)).toThrow(/multiple tracks/);
  });
});
