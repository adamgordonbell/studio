import { describe, it, expect } from "vitest";
import { vi } from "vitest";

// Real-episode .debackup fixtures — slow to load/apply under full-suite load
// (parallel benches); the 5s default flakes there while passing in isolation.
vi.setConfig({ testTimeout: 30_000 });
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits";
import { validateDocumentDeep } from "../lib/transport/validate-project-lib";
import { applyEdits } from "../lib/store/apply-edits";
import { activeWordsInRange } from "../lib/refresh-composition";
import { normalizeWord } from "../lib/text/formatted-word";
import type { Tau, AlignmentWord, ResolvedProject } from "../lib/types";

// ─── Helpers ────────────────────────────────────────────────────────────────

async function loadDoc(path: string) {
  const buf = readFileSync(join(__dirname, path));
  const zip = await JSZip.loadAsync(buf);
  return JSON.parse(await zip.file("document.json")!.async("string"));
}

function validateTauTextMatchesAlignment(
  tau: Tau,
  alignment: AlignmentWord[],
): { ok: boolean; message: string } {
  if (!tau.audioSegment?.mediaRefId) return { ok: true, message: "spacer" };
  if (tau.isScriptClip) return { ok: true, message: "script clip" };
  if (tau.isBlocked) return { ok: true, message: "blocked" };

  const offset = tau.audioSegment.offset;
  const end = offset + tau.audioSegment.duration;
  const words = activeWordsInRange(alignment, offset, end);

  const alignNorms = words.map((w) => normalizeWord(w.word)).filter(Boolean);
  const tokenRe = /\S+/g;
  const textNorms: string[] = [];
  let m;
  while ((m = tokenRe.exec(tau.text?.string || "")) !== null) {
    const norm = normalizeWord(m[0]);
    if (norm) textNorms.push(norm);
  }

  if (textNorms.length !== alignNorms.length) {
    return {
      ok: false,
      message: `word count: text=${textNorms.length} vs align=${alignNorms.length}`,
    };
  }
  for (let i = 0; i < textNorms.length; i++) {
    if (textNorms[i] !== alignNorms[i]) {
      return {
        ok: false,
        message: `word ${i}: text="${textNorms[i]}" vs align="${alignNorms[i]}"`,
      };
    }
  }
  return { ok: true, message: "ok" };
}

/** Look up alignment for a composition tau's mediaRefId */
function findAlignmentForTau(project: ResolvedProject, tau: Tau): AlignmentWord[] {
  const mediaRefId = tau.audioSegment?.mediaRefId;
  if (!mediaRefId) return [];

  for (const seq of project.sequences) {
    if (seq.mediaRef.id === mediaRefId) return seq.alignment;
  }
  for (const track of project.tracks) {
    if (track.mediaRef.id === mediaRefId) return track.alignment;
  }
  return [];
}

const COMP_NAME = "test-roundtrip";

function findTestComp(project: ResolvedProject) {
  return project.compositions.find(c => c.composition.name === COMP_NAME)!;
}

// ─── ep120 round-trip ───────────────────────────────────────────────────────

describe("applyEdits round-trip: ep120", () => {
  it("no-op edit round-trip preserves document", async () => {
    const doc = await loadDoc("fixtures/120/120-sequence.debackup");
    let project = resolveProject(doc);
    const { edits: createEdits } = computeCreateCompositionEdits(project, { compositionName: "test-roundtrip" });
    project = applyEdits(project, createEdits);

    const compBefore = findTestComp(project);
    const tauCountBefore = compBefore.taus.length;
    const textBefore = compBefore.taus.map((t) => t.text.string).join("");

    const result = applyEdits(project, []);

    const { errors } = validateDocumentDeep(result.doc);
    expect(errors, `Validation errors:\n${errors.join("\n")}`).toEqual([]);

    const compAfter = findTestComp(result);
    expect(compAfter.taus.length).toBe(tauCountBefore);
    expect(compAfter.taus.map((t) => t.text.string).join("")).toBe(textBefore);
  });

  it("replaceTau: split, update, and delete", async () => {
    const doc = await loadDoc("fixtures/120/120-sequence.debackup");
    let project = resolveProject(doc);
    const { edits: createEdits } = computeCreateCompositionEdits(project, { compositionName: "test-roundtrip" });
    project = applyEdits(project, createEdits);

    const comp = findTestComp(project);
    const taus = comp.taus;
    const tauCountBefore = taus.length;

    // Find taus with multiple words for splitting — pick audio taus that aren't blocked
    const audioTaus = taus.filter(
      (t) => t.audioSegment?.mediaRefId && !t.isBlocked && !t.isScriptClip,
    );

    // Pick taus spread across the composition
    const splitTau = audioTaus[Math.floor(audioTaus.length * 0.2)];
    const updateTau = audioTaus[Math.floor(audioTaus.length * 0.5)];
    const deleteTau = audioTaus[Math.floor(audioTaus.length * 0.8)];

    // Build split edit: divide the tau roughly in half by time
    const splitSeg = splitTau.audioSegment!;
    const splitMid = splitSeg.offset + splitSeg.duration / 2;
    const splitEdit = {
      type: "replaceTau" as const,
      tauId: splitTau.id,
      newTaus: [
        {
          mediaRefId: splitSeg.mediaRefId,
          offset: splitSeg.offset,
          duration: splitMid - splitSeg.offset,
        },
        {
          mediaRefId: splitSeg.mediaRefId,
          offset: splitMid,
          duration: splitSeg.offset + splitSeg.duration - splitMid,
        },
      ],
    };

    // Build update edit: same geometry, let text be derived
    const updateSeg = updateTau.audioSegment!;
    const updateEdit = {
      type: "replaceTau" as const,
      tauId: updateTau.id,
      newTaus: [
        {
          mediaRefId: updateSeg.mediaRefId,
          offset: updateSeg.offset,
          duration: updateSeg.duration,
        },
      ],
    };

    // Build delete edit: empty newTaus
    const deleteEdit = {
      type: "replaceTau" as const,
      tauId: deleteTau.id,
      newTaus: [],
    };

    const result = applyEdits(project, [splitEdit, updateEdit, deleteEdit]);

    // Validate structure
    const { errors } = validateDocumentDeep(result.doc);
    expect(errors, `Validation errors:\n${errors.join("\n")}`).toEqual([]);

    // Tau count: +1 from split, +0 from update, -1 from delete = net 0
    const resultComp = findTestComp(result);
    expect(resultComp.taus.length).toBe(tauCountBefore);

    // Validate text matches alignment for every non-blocked audio tau
    const mismatches: string[] = [];
    for (const tau of resultComp.taus) {
      const alignment = findAlignmentForTau(result, tau);
      const check = validateTauTextMatchesAlignment(tau, alignment);
      if (!check.ok) {
        mismatches.push(`tau ${tau.id.slice(0, 8)}: ${check.message}`);
      }
    }
    expect(mismatches, `Text/alignment mismatches:\n${mismatches.join("\n")}`).toEqual([]);
  });

  it("marker integrity after edits", async () => {
    const doc = await loadDoc("fixtures/120/120-sequence.debackup");
    let project = resolveProject(doc);
    const { edits: createEdits } = computeCreateCompositionEdits(project, { compositionName: "test-roundtrip" });
    project = applyEdits(project, createEdits);

    const comp = findTestComp(project);
    const taus = comp.taus;
    const audioTaus = taus.filter(
      (t) => t.audioSegment?.mediaRefId && !t.isBlocked && !t.isScriptClip,
    );

    // Apply a split edit to exercise marker reanchoring
    const splitTau = audioTaus[Math.floor(audioTaus.length * 0.3)];
    const seg = splitTau.audioSegment!;
    const mid = seg.offset + seg.duration / 2;

    const result = applyEdits(project, [
      {
        type: "replaceTau",
        tauId: splitTau.id,
        newTaus: [
          { mediaRefId: seg.mediaRefId, offset: seg.offset, duration: mid - seg.offset },
          { mediaRefId: seg.mediaRefId, offset: mid, duration: seg.offset + seg.duration - mid },
        ],
      },
    ]);

    const resultComp = findTestComp(result);
    const timeline = resultComp.composition.timeline;
    const tauIds = new Set(timeline.superTau.taus.map((t) => t.id));

    // Check all anchor tracks
    const anchorTracks = ["noAudioTrack", "cards", "pins", "cues"] as const;
    const danglingAnchors: string[] = [];
    for (const trackName of anchorTracks) {
      const track = timeline[trackName];
      if (!track?.components) continue;
      for (const c of track.components) {
        const anchor = (c as { tauAnchor?: { tauId: string } }).tauAnchor;
        if (anchor && !tauIds.has(anchor.tauId)) {
          danglingAnchors.push(`${trackName}: anchor references missing tau ${anchor.tauId.slice(0, 8)}`);
        }
      }
    }
    expect(danglingAnchors, `Dangling anchors:\n${danglingAnchors.join("\n")}`).toEqual([]);
  });
});

// ─── ep112 multi-sequence round-trip ────────────────────────────────────────

describe("applyEdits round-trip: ep112", () => {
  it("multi-sequence composition preserves mediaRefIds", async () => {
    const doc = await loadDoc("fixtures/112/112.debackup");
    const project = resolveProject(doc);

    // Capture pre-existing drift errors before any edits
    const { errors: baselineErrors } = validateDocumentDeep(project.doc);
    const baselineDrift = new Set(baselineErrors.filter((e: string) => e.includes("drift")));

    // Find a composition with taus referencing multiple mediaRefIds
    const multiRefComp = project.compositions.find((rc) => {
      const refs = new Set(
        rc.taus
          .filter((t) => t.audioSegment?.mediaRefId)
          .map((t) => t.audioSegment!.mediaRefId!),
      );
      return refs.size > 1;
    });

    expect(multiRefComp, "No multi-mediaRefId composition found").toBeTruthy();
    const comp = multiRefComp!;

    // Group taus by mediaRefId and pick one from each
    const tausByRef = new Map<string, Tau[]>();
    for (const tau of comp.taus) {
      const ref = tau.audioSegment?.mediaRefId;
      if (!ref || tau.isBlocked || tau.isScriptClip) continue;
      if (!tausByRef.has(ref)) tausByRef.set(ref, []);
      tausByRef.get(ref)!.push(tau);
    }

    const edits = [];
    for (const [, refTaus] of tausByRef) {
      // Pick a tau from the middle of each ref group
      const tau = refTaus[Math.floor(refTaus.length / 2)];
      const seg = tau.audioSegment!;
      edits.push({
        type: "replaceTau" as const,
        tauId: tau.id,
        newTaus: [
          {
            mediaRefId: seg.mediaRefId,
            offset: seg.offset,
            duration: seg.duration,
          },
        ],
      });
    }

    const result = applyEdits(project, edits);

    // Verify each edited tau preserves its original mediaRefId
    for (const edit of edits) {
      const expectedRef = edit.newTaus[0].mediaRefId;
      const resultComp = result.compositions.find((rc) =>
        rc.taus.some((t) => t.id === edit.tauId),
      );
      if (resultComp) {
        const resultTau = resultComp.taus.find((t) => t.id === edit.tauId);
        expect(resultTau?.audioSegment?.mediaRefId).toBe(expectedRef);
      }
    }

    // Verify no NEW drift errors introduced by edits
    const { errors } = validateDocumentDeep(result.doc);
    const driftErrors = errors.filter((e: string) => e.includes("drift"));
    const newDriftErrors = driftErrors.filter((e: string) => !baselineDrift.has(e));
    expect(newDriftErrors, `New drift errors:\n${newDriftErrors.join("\n")}`).toEqual([]);
  });

  it("large composition stress test", async () => {
    const doc = await loadDoc("fixtures/112/112.debackup");
    const project = resolveProject(doc);

    // Capture pre-existing errors
    const { errors: baselineErrors } = validateDocumentDeep(project.doc);
    const baselineSet = new Set(baselineErrors);

    // Find the largest composition (the "clean" one with ~2073 taus)
    const largestComp = project.compositions.reduce((a, b) =>
      a.taus.length > b.taus.length ? a : b,
    );
    expect(largestComp.taus.length).toBeGreaterThan(1000);

    const taus = largestComp.taus;
    const tauCountBefore = taus.length;
    const step = Math.floor(taus.length / 10);

    // Build 10 update edits spread across the composition
    const edits = [];
    for (let i = 0; i < 10; i++) {
      const idx = i * step;
      const tau = taus[idx];
      if (!tau.audioSegment?.mediaRefId || tau.isBlocked || tau.isScriptClip) continue;
      const seg = tau.audioSegment;
      edits.push({
        type: "replaceTau" as const,
        tauId: tau.id,
        newTaus: [
          {
            mediaRefId: seg.mediaRefId,
            offset: seg.offset,
            duration: seg.duration,
          },
        ],
      });
    }

    const result = applyEdits(project, edits);

    // Verify no NEW validation errors introduced by edits
    const { errors } = validateDocumentDeep(result.doc);
    const newErrors = errors.filter((e: string) => !baselineSet.has(e));
    expect(newErrors, `New validation errors:\n${newErrors.join("\n")}`).toEqual([]);

    // Find the corresponding composition in result
    const resultComp = result.compositions.reduce((a, b) =>
      a.taus.length > b.taus.length ? a : b,
    );
    expect(resultComp.taus.length).toBe(tauCountBefore);
  });
});
