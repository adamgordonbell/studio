import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers";
import {
  resolvedAlignmentForTrack,
} from "../lib/refresh-composition";
import { formattedWordsForSequence } from "../lib/resolve-formatted-words";
import type { ResolvedProject } from "../lib/types";

// ─── Helpers ────────────────────────────────────────────────────────────────

async function loadDoc() {
  const buf = readFileSync(join(__dirname, "fixtures/120/120-full.debackup"));
  const zip = await JSZip.loadAsync(buf);
  return JSON.parse(await zip.file("document.json")!.async("string"));
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe("formattedWords parity: ep120", () => {
  let project: ResolvedProject;

  it("loads fixture without errors", async () => {
    const doc = await loadDoc();
    project = resolveProject(doc);
    expect(project.sequences.length).toBeGreaterThan(0);
    expect(project.tracks.length).toBeGreaterThan(0);
  });

  it("track formattedWords bare words match resolvedAlignmentForTrack", () => {
    for (const track of project.tracks) {
      const newBareWords = track.formattedWords.map((w) => w.bare);
      const oldResolved = resolvedAlignmentForTrack(
        track.scene.timeline.superTau.taus,
        track.alignment,
      );
      const oldWords = oldResolved.map((w) => w.word);
      expect(newBareWords).toEqual(oldWords);
    }
  });

  it("fixture has energy data on track mediaRefs", () => {
    for (const seq of project.sequences) {
      for (const track of seq.tracks) {
        expect(track.mediaRef.audio?.energies?.hz).toBe(10);
        expect(track.mediaRef.audio?.energies?.rmsValuesEncoded?.length).toBeGreaterThan(0);
      }
    }
  });

  it("sequence formattedWords have energy annotations from dedup", () => {
    // resolveProject prefers transcript-pair (no dedup) when available, so
    // seq.formattedWords don't carry energy in the happy path. Test the dedup
    // path directly — that's what produces energy-annotated words.
    for (const seq of project.sequences) {
      const dedupedWords = formattedWordsForSequence(
        seq.tracks.map((t) => ({
          formattedWords: t.formattedWords,
          taus: t.scene.timeline.superTau.taus,
          energies: t.mediaRef.audio?.energies,
        })),
      );
      const withEnergy = dedupedWords.filter((w) => w.energy !== undefined);
      expect(withEnergy.length).toBe(dedupedWords.length);
    }
  });

  it("energy-based dedup: seq.formattedWords within 0.1% of Descript combined alignment", () => {
    // The energy-based dedup matches Descript's algorithm (58349.js function F,
    // module 91744 IR/Wx). The small remaining delta comes from inherent STT
    // differences between per-track and combined transcriptions, not dedup errors.
    for (const seq of project.sequences) {
      const seqCount = seq.formattedWords.length;
      const alignCount = seq.alignment.length;
      const delta = Math.abs(seqCount - alignCount);
      const pct = delta / alignCount;
      expect(pct, `delta=${delta} (${seqCount} vs ${alignCount})`).toBeLessThan(0.001);
    }
  });

  it("sequence formattedWords are time-ordered", () => {
    for (const seq of project.sequences) {
      const words = seq.formattedWords;
      for (let i = 1; i < words.length; i++) {
        expect(words[i].startTime).toBeGreaterThanOrEqual(words[i - 1].startTime);
      }
    }
  });

  it("composition formattedWords are populated for audio taus", () => {
    const comp = project.compositions[0];
    expect(comp.formattedWords.length).toBeGreaterThan(0);
  });
});
