/**
 * fst-redact-alignment-identity.test.ts — locks the identity-preserving alignment
 * write (lib/store/sequence-alignment.ts reconcilePreservingEnds).
 *
 * A redact fully re-derives the combined alignment (load-bearing cross-talk dedup,
 * see rebuildSequenceFromTracks), but a length-preserving edit changes only the
 * touched span. writeSequenceAlignment keeps the EXISTING entry objects for the
 * unchanged head/tail so the share-path commit diff short-circuits them. This test
 * pins both halves of that contract:
 *
 *   (A) VALUE unchanged — share-path alignment is byte-identical to the clone path
 *       (so the optimization can't silently alter what gets committed), and
 *   (B) IDENTITY preserved — on a settled (already-rolled-up) doc, the vast
 *       majority of alignment entry OBJECTS survive a redact reference-identical;
 *       only the touched band is reallocated. That reference survival is exactly
 *       what collapses the jsondiffpatch delta on the share path.
 */
import { asTrack } from "../lib/clock-types";
import { describe, it, expect, beforeAll } from "vitest";
import { vi } from "vitest";

// Real-episode .debackup fixtures — slow to load/apply under full-suite load
// (parallel benches); the 5s default flakes there while passing in isolation.
vi.setConfig({ testTimeout: 30_000 });
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildFstEdits } from "../lib/fst/edits.js";
import type { AlignmentWord, DescriptDocument } from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";
import { trackById } from "../lib/id-types.js";
import { loadDoc, installUuidMock, resetUuid } from "./fst-commit-fuzz-util.js";
import { shared } from "./exact-fixtures.js";

beforeAll(() => installUuidMock());

const alignmentOf = (doc: DescriptDocument, seqRefId: string): AlignmentWord[] => {
  const refs = (doc as unknown as { mediaLibrary?: { mediaRefs?: Array<{ id?: string; voiceover?: { metadata?: { alignment?: AlignmentWord[] } } }> } })
    .mediaLibrary?.mediaRefs ?? [];
  return (refs.find((r) => r.id === seqRefId)?.voiceover?.metadata?.alignment ?? []) as AlignmentWord[];
};

/** A doc whose combined alignment is already in our roll-up form (the steady state
 *  after any prior rebuild-based edit) — the case FST inline editing actually hits. Made once
 *  for the file; each case resolves its own projects off it. */
const settledDoc = (): DescriptDocument => shared("settled", makeSettledDoc, (d) => [d]);
function makeSettledDoc(): DescriptDocument {
  const seqRefId = resolveProject(loadDoc()).sequences[0].mediaRef.id;
  return applyEdits(resolveProject(loadDoc()), [{ type: "rebuildSequenceAlignment", sequenceMediaRefId: seqRefId } as Edit]).doc;
}

/** A real redact of the longest word on track 0 (deterministic). */
function redactEdits(doc: DescriptDocument): { edits: Edit[]; seqRefId: string } {
  const p = resolveProject(doc);
  const tr = p.tracks[0];
  const w = tr.formattedWords
    .filter((x) => x.endTime - x.startTime > 0.15)
    .sort((a, b) => b.endTime - b.startTime - (a.endTime - a.startTime))[0];
  return { edits: buildFstEdits(p, { op: "redact", clock: "track", track: trackById(tr.mediaRef.id), s0: asTrack(w.startTime), s1: asTrack(w.endTime) }), seqRefId: p.sequences[0].mediaRef.id };
}

describe("redact alignment write — identity preserved, value unchanged", () => {
  it("(A) share-path alignment is byte-identical to the clone path", () => {
    const base = settledDoc();
    const { edits, seqRefId } = redactEdits(base);
    resetUuid();
    const clone = applyEdits(resolveProject(base), edits).doc;
    resetUuid();
    const share = applyEdits(resolveProject(base), edits, { share: true }).doc;
    expect(JSON.stringify(alignmentOf(share, seqRefId))).toBe(JSON.stringify(alignmentOf(clone, seqRefId)));
  });

  it("(B) a settled-doc redact keeps almost every alignment entry OBJECT (only the touched band is reallocated)", () => {
    const base = settledDoc();
    const { edits, seqRefId } = redactEdits(base);
    const preAlign = alignmentOf(base, seqRefId);
    const preRefs = new Set<AlignmentWord>(preAlign);

    const edited = applyEdits(resolveProject(base), edits, { share: true }).doc;
    const postAlign = alignmentOf(edited, seqRefId);

    const preserved = postAlign.reduce((n, w) => n + (preRefs.has(w) ? 1 : 0), 0);
    const reallocated = postAlign.length - preserved;

    // The whole sequence is ~27.7k words; a one-word redact (+ its cross-talk
    // surface) touches only a tiny contiguous band. Demand that reference
    // survival is overwhelming — if a future change went back to a wholesale
    // fresh array, `reallocated` would jump to the full length and this fails.
    expect(postAlign.length).toBeGreaterThan(10_000);
    expect(reallocated).toBeLessThan(200);
    expect(preserved).toBeGreaterThan(postAlign.length - 200);
  });
});
