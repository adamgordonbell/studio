/**
 * Characterization tests for carveText (module-private in apply-edits.ts).
 *
 * carveText is not exported, so we test it indirectly through applyEdits
 * with replaceTau edits that split a tau (specs without explicit text).
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits";
import { applyEdits } from "../lib/store/apply-edits";
import { activeWordsInRange } from "../lib/refresh-composition";
import { normalizeWord } from "../lib/text/formatted-word";
import type { ResolvedProject, AlignmentWord, Tau } from "../lib/types";

// ─── Helpers ────────────────────────────────────────────────────────────────

const COMP_NAME = "test-carve-comp";

async function loadDoc() {
  const buf = readFileSync(join(__dirname, "fixtures/120/120-sequence-small.debackup"));
  const zip = await JSZip.loadAsync(buf);
  return JSON.parse(await zip.file("document.json")!.async("string"));
}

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

function extractNormWords(text: string): string[] {
  const tokenRe = /\S+/g;
  const result: string[] = [];
  let m;
  while ((m = tokenRe.exec(text)) !== null) {
    const norm = normalizeWord(m[0]);
    if (norm) result.push(norm);
  }
  return result;
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe("carveText (via applyEdits replaceTau)", () => {
  let project: ResolvedProject;

  it("loads ep120 fixture and creates composition", async () => {
    const doc = await loadDoc();
    const p = resolveProject(doc);
    const { edits } = computeCreateCompositionEdits(p, { compositionName: COMP_NAME });
    project = applyEdits(p, edits);
    expect(project.compositions.length).toBeGreaterThan(0);
  });

  it("two-way split preserves all words", () => {
    // Find a composition tau with enough words to split
    const comp = project.compositions.find(c => c.composition.name === COMP_NAME)!;
    const tau = comp.taus.find(
      (t) => t.audioSegment?.mediaRefId && !t.isBlocked && !t.isScriptClip,
    );
    expect(tau).toBeDefined();

    const seg = tau!.audioSegment!;
    const alignment = findAlignmentForTau(project, tau!);
    const words = activeWordsInRange(alignment, seg.offset, seg.offset + seg.duration);
    expect(words.length).toBeGreaterThanOrEqual(2);

    // Split at midpoint
    const midWord = words[Math.floor(words.length / 2)];
    const splitTime = midWord.startTime;

    const result = applyEdits(project, [
      {
        type: "replaceTau",
        tauId: tau!.id,
        newTaus: [
          { mediaRefId: seg.mediaRefId, offset: seg.offset, duration: splitTime - seg.offset },
          { mediaRefId: seg.mediaRefId, offset: splitTime, duration: seg.offset + seg.duration - splitTime },
        ],
      },
    ]);

    // Find the resulting taus (first reuses original ID)
    const resultComp = result.compositions.find(
      (c) => c.composition.name === comp.composition.name,
    )!;
    const resultTaus = resultComp.taus;

    // Find the two new taus by looking for the original ID and the one after it
    const idx = resultTaus.findIndex((t) => t.id === tau!.id);
    expect(idx).toBeGreaterThanOrEqual(0);

    const firstText = resultTaus[idx].text.string;
    const secondText = resultTaus[idx + 1].text.string;

    // Combined normalized words should equal original
    const originalWords = extractNormWords(tau!.text.string);
    const combinedWords = [...extractNormWords(firstText), ...extractNormWords(secondText)];
    expect(combinedWords).toEqual(originalWords);

    // Each half should have words
    expect(extractNormWords(firstText).length).toBeGreaterThan(0);
    expect(extractNormWords(secondText).length).toBeGreaterThan(0);
  });

  it("three-way split distributes words correctly", () => {
    const comp = project.compositions.find(c => c.composition.name === COMP_NAME)!;
    // Find a tau with enough words for 3 pieces
    const tau = comp.taus.find((t) => {
      if (!t.audioSegment?.mediaRefId || t.isBlocked || t.isScriptClip) return false;
      const seg = t.audioSegment;
      const align = findAlignmentForTau(project, t);
      const words = activeWordsInRange(align, seg.offset, seg.offset + seg.duration);
      return words.length >= 6;
    });
    expect(tau).toBeDefined();

    const seg = tau!.audioSegment!;
    const alignment = findAlignmentForTau(project, tau!);
    const words = activeWordsInRange(alignment, seg.offset, seg.offset + seg.duration);

    const split1 = words[Math.floor(words.length / 3)].startTime;
    const split2 = words[Math.floor((2 * words.length) / 3)].startTime;

    const result = applyEdits(project, [
      {
        type: "replaceTau",
        tauId: tau!.id,
        newTaus: [
          { mediaRefId: seg.mediaRefId, offset: seg.offset, duration: split1 - seg.offset },
          { mediaRefId: seg.mediaRefId, offset: split1, duration: split2 - split1 },
          { mediaRefId: seg.mediaRefId, offset: split2, duration: seg.offset + seg.duration - split2 },
        ],
      },
    ]);

    const resultComp = result.compositions.find(
      (c) => c.composition.name === comp.composition.name,
    )!;
    const idx = resultComp.taus.findIndex((t) => t.id === tau!.id);

    const texts = [
      resultComp.taus[idx].text.string,
      resultComp.taus[idx + 1].text.string,
      resultComp.taus[idx + 2].text.string,
    ];

    const originalWords = extractNormWords(tau!.text.string);
    const combinedWords = texts.flatMap(extractNormWords);
    expect(combinedWords).toEqual(originalWords);

    // Each piece should have at least one word
    for (const t of texts) {
      expect(extractNormWords(t).length).toBeGreaterThan(0);
    }
  });

  it("spec covering no words gets newline text", () => {
    const comp = project.compositions.find(c => c.composition.name === COMP_NAME)!;
    const tau = comp.taus.find(
      (t) => t.audioSegment?.mediaRefId && !t.isBlocked && !t.isScriptClip,
    );
    expect(tau).toBeDefined();

    const seg = tau!.audioSegment!;
    const alignment = findAlignmentForTau(project, tau!);
    const words = activeWordsInRange(alignment, seg.offset, seg.offset + seg.duration);
    expect(words.length).toBeGreaterThanOrEqual(2);

    // Create a spec with a tiny range before any words
    const firstWordStart = words[0].startTime;
    const emptyDuration = 0.001; // too small to contain any word

    // If we can create a range before the first word
    if (firstWordStart > seg.offset + emptyDuration) {
      const result = applyEdits(project, [
        {
          type: "replaceTau",
          tauId: tau!.id,
          newTaus: [
            { mediaRefId: seg.mediaRefId, offset: seg.offset, duration: emptyDuration },
            { mediaRefId: seg.mediaRefId, offset: seg.offset + emptyDuration, duration: seg.duration - emptyDuration },
          ],
        },
      ]);

      const resultComp = result.compositions.find(
        (c) => c.composition.name === comp.composition.name,
      )!;
      const idx = resultComp.taus.findIndex((t) => t.id === tau!.id);

      // The empty spec should get "\n"
      expect(resultComp.taus[idx].text.string).toBe("\n");
      // The other spec should have all the words
      const otherWords = extractNormWords(resultComp.taus[idx + 1].text.string);
      const originalWords = extractNormWords(tau!.text.string);
      expect(otherWords).toEqual(originalWords);
    }
  });
});
