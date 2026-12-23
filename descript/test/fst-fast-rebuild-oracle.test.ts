/**
 * fst-fast-rebuild-oracle.test.ts — the fast alignment rebuild (share path) produces
 * EXACTLY the from-scratch full rebuild, including its `alignmentSource`.
 *
 * The share path speeds `rebuildSequenceAlignment` (docs/edit-latency.md fix #1) by reading
 * the ~28k-word source alignment/energies off the plain base doc instead of the immer draft,
 * skipping a redundant terminal re-resolve. Those are pure read-relocations, so the rebuilt
 * four parallel structures must be byte-identical to the untouched clone-path rebuild — which
 * IS a from-scratch re-derivation from the per-track transcripts (rebuildSequenceFromTracks).
 *
 * The broad byte-identical gate lives in fst-commit-equivalence (120 seeded trim/cut/redact).
 * This suite pins the pieces that gate specifically omits:
 *   - the `alignmentSource` intervals deep-equal the oracle (the field that crashes Descript
 *     if wrong — descript/CLAUDE.md), and it PASSES `seq-alignment-source-schema` post-edit,
 *   - RESTORE (the redact inverse) is covered, and
 *   - edge cases: first/last audio tau, exact tau-boundary spans, back-to-back edits.
 *
 * UUIDs are mocked to a counter and reset between the two runs so the fast and oracle docs
 * consume the identical id stream — otherwise makeTau's random ids would diff spuriously.
 */
import { asRef, asSeq, asTrack } from "../lib/clock-types";
import { describe, it, expect, beforeAll } from "vitest";
import { vi } from "vitest";
vi.setConfig({ testTimeout: 180_000 }); // ~25-60 s per test on an 8-core Intel Mac under load (2026-12-21); 30 s timed out every run

import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildFstEdits, type FstEdit } from "../lib/fst/edits.js";
import { runLint } from "../lib/lint/index.js";
import { seqAlignmentSourceSchemaRule } from "../lib/lint/rules/seq-alignment-source-schema.js";
import type { AlignmentSourceEntry } from "../lib/store/alignment-source.js";
import type { DescriptDocument } from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";
import { trackById } from "../lib/id-types.js";
import { loadDoc, mulberry32, randomFstEdit, installUuidMock, resetUuid } from "./fst-commit-fuzz-util.js";

beforeAll(() => installUuidMock());

const seqRefIdOf = (doc: DescriptDocument) => resolveProject(doc).sequences[0].mediaRef.id;

function alignmentSourceOf(doc: DescriptDocument, seqRefId: string): AlignmentSourceEntry[] {
  const ref = (doc.mediaLibrary?.mediaRefs ?? []).find((r) => r.id === seqRefId);
  return (ref?.voiceover?.metadata?.alignmentSource ?? []) as AlignmentSourceEntry[];
}

/** Apply the SAME edits both ways (ids reset so they agree): fast share path vs the
 *  clone-path from-scratch full rebuild (the oracle). Returns both docs. */
function bothWays(base: DescriptDocument, edits: Edit[]) {
  resetUuid();
  const oracle = applyEdits(resolveProject(base), edits).doc; // clone path — untouched full rebuild
  resetUuid();
  const fast = applyEdits(resolveProject(base), edits, { share: true }).doc;
  return { fast, oracle };
}

/** A doc already in our roll-up form (production steady state — every prior edit rebuilt). */
function settledDoc(): DescriptDocument {
  const doc = loadDoc();
  const seqRefId = seqRefIdOf(doc);
  return applyEdits(resolveProject(doc), [{ type: "rebuildSequenceAlignment", sequenceMediaRefId: seqRefId } as Edit]).doc;
}

function assertOracleEqual(base: DescriptDocument, edit: FstEdit, label: string) {
  const edits = (resetUuid(), buildFstEdits(resolveProject(base), edit));
  const { fast, oracle } = bothWays(base, edits);
  const seqRefId = seqRefIdOf(base);

  // (1) alignmentSource deep-equals the from-scratch full rebuild.
  expect(alignmentSourceOf(fast, seqRefId), `${label}: alignmentSource`).toEqual(alignmentSourceOf(oracle, seqRefId));
  // (2) the WHOLE edited doc is byte-identical (subsumes combined alignment + comp/transcript text).
  expect(JSON.stringify(fast) === JSON.stringify(oracle), `${label}: whole-doc byte-identical`).toBe(true);
  // (3) the fast doc passes the schema guard that protects Descript's Shorten-word-gaps.
  const issues = runLint(fast, [seqAlignmentSourceSchemaRule]).issuesByRule.get("seq-alignment-source-schema") ?? [];
  expect(issues, `${label}: seq-alignment-source-schema clean`).toEqual([]);
}

// ─── property: a spread of random redacts / cuts (both doc states) ─────────────────

describe("fast rebuild === from-scratch full rebuild — random redact/cut spread", () => {
  for (const state of ["fixture", "settled"] as const) {
    it(`${state}: 24 seeded redact/cut edits — alignmentSource + whole doc deep-equal oracle, schema clean`, () => {
      const base = state === "fixture" ? loadDoc() : settledDoc();
      const rng = mulberry32(state === "fixture" ? 0x5EED : 0xB0BA);
      let applied = 0;
      for (let i = 0; i < 60 && applied < 24; i++) {
        const op = (["redact", "cut"] as const)[i % 2];
        const edit = randomFstEdit(resolveProject(base), rng, op);
        if (!edit) continue;
        assertOracleEqual(base, edit, `${state} #${applied} ${op}`);
        applied++;
      }
      expect(applied).toBeGreaterThanOrEqual(20);
    });
  }
});

// ─── restore: the redact inverse ──────────────────────────────────────────────────

describe("fast rebuild === oracle — restore", () => {
  it("redact then restore: the restore rebuild matches the from-scratch rebuild", () => {
    const base = settledDoc();
    const p = resolveProject(base);
    const tr = p.tracks[0];
    const w = tr.formattedWords.filter((x) => x.endTime - x.startTime > 0.15).sort((a, b) => (b.endTime - b.startTime) - (a.endTime - a.startTime))[0];
    // redact a real word, on the share path, then restore exactly that span.
    resetUuid();
    const redacted = applyEdits(p, buildFstEdits(p, { op: "redact", clock: "track", track: trackById(tr.mediaRef.id), s0: asTrack(w.startTime), s1: asTrack(w.endTime) }), { share: true }).doc;
    assertOracleEqual(redacted, { op: "restore", track: trackById(tr.mediaRef.id), s0: asSeq(w.startTime), s1: asSeq(w.endTime) }, "restore");
  });
});

// ─── edge cases: first/last tau, tau-boundary spans, back-to-back ──────────────────

describe("fast rebuild === oracle — edge cases", () => {
  const base = () => settledDoc();

  it("redact the FIRST audio tau of track 0 (from its exact start)", () => {
    const b = base();
    const tr = resolveProject(b).tracks[0];
    const first = tr.scene.timeline.superTau.taus.find((t) => t.audioSegment?.mediaRefId)!;
    const a = first.audioSegment!;
    assertOracleEqual(b, { op: "redact", clock: "track", track: trackById(tr.mediaRef.id), s0: asTrack(a.offset!), s1: asTrack(a.offset! + Math.min(0.3, a.duration! / 2)) }, "first-tau redact");
  });

  it("redact the LAST audio tau of track 0 (to its exact end)", () => {
    const b = base();
    const tr = resolveProject(b).tracks[0];
    const audios = tr.scene.timeline.superTau.taus.filter((t) => t.audioSegment?.mediaRefId);
    const last = audios[audios.length - 1];
    const a = last.audioSegment!;
    assertOracleEqual(b, { op: "redact", clock: "track", track: trackById(tr.mediaRef.id), s0: asTrack(a.offset! + a.duration! - Math.min(0.3, a.duration! / 2)), s1: asTrack(a.offset! + a.duration!) }, "last-tau redact");
  });

  it("cut the FIRST comp clip at its exact start edge (degenerates to a trim)", () => {
    const b = base();
    const rc = resolveProject(b).compositions.find((c) => c.composition.name === "ui-edit-fixture")!;
    const t = rc.composition.timeline.superTau.taus.find((x) => x.audioSegment?.mediaRefId && (x.audioSegment.duration ?? 0) > 0.4)!;
    const a = t.audioSegment!;
    assertOracleEqual(b, { op: "cut", comp: "ui-edit-fixture", tauId: t.id, s0: asRef(a.offset!), s1: asRef(a.offset! + 0.2) }, "first-clip edge cut");
  });

  it("back-to-back redacts on the same track compound identically to the oracle", () => {
    let b = settledDoc();
    const rng = mulberry32(0x1234);
    for (let k = 0; k < 4; k++) {
      const edit = randomFstEdit(resolveProject(b), rng, "redact");
      if (!edit) continue;
      // apply on the share path, then verify the NEXT rebuild off this evolved doc still matches.
      assertOracleEqual(b, edit, `chain #${k}`);
      resetUuid();
      b = applyEdits(resolveProject(b), buildFstEdits(resolveProject(b), edit), { share: true }).doc;
    }
  });
});
