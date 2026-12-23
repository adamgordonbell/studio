/**
 * revert-roundtrip.test.ts — the acceptance harness for edit history
 * (docs/edit-history-design.md): is every op class revertible, and does revert-of-revert redo it?
 *
 *   clocks(doc0)              === clocks(revert(apply(op, doc0)))          # revert
 *   clocks(apply(op, doc0))   === clocks(revert(revert(apply(op, doc0))))  # redo
 *
 * WHY CLOCKS, NOT DOCUMENTS: a revert is a COMPENSATING EDIT, not a rewind
 * (lib/fst/revert.ts:5) — it mints fresh taus and re-splits spacers, so a correctly
 * reverted doc is never byte-identical to the pre-edit doc and a deep-equal oracle
 * would fail on correct behaviour. What must match is what you HEAR: which source
 * spans play, in what order. Both layers matter — a comp-level cut never touches a
 * track scene, and a redact never touches the composition — so the observable is
 * track scene clocks PLUS the composition's clip list.
 */

import { describe, it, expect } from "vitest";
import { asSeq, asComp, asRef, plus } from "../lib/clock-types";
import { randomFstEdit, mulberry32, installUuidMock, resetUuid, cloneJson, COMP } from "./fst-commit-fuzz-util.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { EPISODES, sliceEdit } from "./ui-edit-slice.js"; // the fixture, loaded once for the worker and never changed
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildFstEdits, buildCompRangeDeleteEdits, buildCompCutBatchEdits, buildTrackRedactRangeEdits, MIN_TRIM_DUR, type FstEdit } from "../lib/fst/edits.js";
import { computeAppliedLanes, attachSourceAnchors, computeInverseEdits, uninvertibleReason, type AppliedLane, type TrackBand } from "../lib/fst/action-log.js";
import { buildStrikeMarkdown, computeApplyStrikesEdits } from "../lib/apply-strikes-edits.js";
import type { Edit } from "../lib/store/types.js";
import { computeRevert } from "../lib/fst/revert.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { sceneClocks } from "../lib/audio/track-clock.js";
import { computeSpreadEdits, findSpreadSpacers } from "../lib/spread-edits.js";
import type { ManualEntry } from "../lib/fst/resolved.js";
import type { ResolvedProject } from "../lib/types.js";
import { asTrackName, trackByName } from "../lib/id-types.js";

const R = (n: number | undefined): number => Math.round((n ?? 0) * 1e6) / 1e6;
const EPS = 1e-6;

/**
 * Coalesce runs that are CONTIGUOUS in source on the same ref at the same rate. A revert
 * restores the right audio but not the original tau boundaries — reverting a redact of
 * [693.357, 693.477] yields three segments (0→693.357, 693.357→693.477, 693.477→5131.18)
 * where the pre-edit doc had one (0→5131.18). Identical to the ear, and identical after
 * this merge. Without it the harness fails on correct behaviour.
 */
type Row = [string, number, number, number, number, number];

function coalesce(rows: Row[]): unknown[] {
  const out: Row[] = [];
  for (const r of rows) {
    const p = out[out.length - 1];
    if (p && p[0] === r[0] && p[3] === r[3] && p[4] === r[4] && p[5] === r[5] && Math.abs(p[2] - r[1]) < EPS) {
      p[2] = r[2]; // extend the run's source end
      continue;
    }
    out.push([...r]);
  }
  return out.map((r) => [r[0], R(r[1]), R(r[2]), r[3], r[4], r[5]]);
}

/**
 * What you hear: per-track source spans in order, plus the comp's clip list.
 *
 * The last column is `isBlocked`, and it is load-bearing rather than decorative. A strike
 * MUTES — it removes no duration and moves nothing — so without it the oracle cannot tell a
 * struck composition from an unstruck one at all: the blocked piece has the same ref, offsets,
 * speed and gain as its neighbours, and `coalesce` would merge it straight back in. Track rows
 * carry 0 because `sceneClocks` already drops blocked taus (they emit no `Seg`), so a muted
 * span shows up there as an absence.
 */
function observable(p: ResolvedProject): unknown {
  const tracks: Record<string, unknown> = {};
  for (const [name, segs] of sceneClocks(p)) {
    tracks[name] = coalesce(segs.map((s) => [s.refId, s.srcStart, s.srcEnd, s.speed, 1, 0]));
  }
  const rc = p.compositions.find((c) => c.composition.name === COMP);
  const comp = coalesce(
    (rc?.composition.timeline?.superTau?.taus ?? []).map((t) => {
      const a = t.audioSegment;
      const off = a?.offset ?? 0;
      return [a?.mediaRefId ?? "spacer", off, off + (a?.duration ?? 0), a?.speed ?? 1, a?.gain ?? 1, t.isBlocked ? 1 : 0];
    }),
  );
  return { tracks, comp };
}

const apply = (p: ResolvedProject, edits: Parameters<typeof applyEdits>[1]): ResolvedProject =>
  resolveProject(applyEdits(p, edits, { share: true }).doc);

const manual = (op: string, applied: ReturnType<typeof computeAppliedLanes>): ManualEntry =>
  ({ manual: true, op, at: "2026-07-29T00:00:00.000Z", id: `rt-${op}`, applied }) as ManualEntry;

/** A row for an op that moved no taus: the inverse is stored, not derived from lanes. */
const manualInverse = (op: string, inverse: Edit[]): ManualEntry =>
  ({ manual: true, op, at: "2026-07-29T00:00:00.000Z", id: `rt-${op}`, inverse }) as ManualEntry;

/** Apply one FstEdit and return everything the round trip needs. */
function applyOp(p0: ResolvedProject, e: FstEdit) {
  const edits = buildFstEdits(p0, e);
  const lanes = computeAppliedLanes(p0, edits);
  return { p1: apply(p0, edits), lanes, entry: manual(e.op, lanes) };
}

/** The fixture's labels — spread's phrase-edge anchoring needs them, and the repo's own
 *  `.labels/` is for a different recording (the coverage gate rejects it). */
const LABELS_DIR = "test/fixtures/ui-edit/labels";

/** First genuine crosstalk in the fixture: an adam word overlapping a don word. Deterministic
 *  (first hit in document order), so the spread under test is the same every run. */
function firstCrosstalk(p: ResolvedProject): { s0: number; s1: number } {
  const don = [...p.tracks[1].formattedWords].sort((a, b) => a.startTime - b.startTime);
  for (const a of p.tracks[0].formattedWords) {
    if (a.endTime - a.startTime < 0.15) continue;
    const d = don.find((x) => x.startTime < a.endTime - 0.05 && x.endTime > a.startTime + 0.05);
    if (d) return { s0: Math.min(a.startTime, d.startTime), s1: Math.max(a.endTime, d.endTime) };
  }
  throw new Error("no crosstalk in the fixture");
}

/** Pick a valid edit of the given kind off the fixture (the generator can return null). */
function pickEdit(p: ResolvedProject, kind: "trim" | "cut" | "redact", seed = 7): FstEdit {
  const rng = mulberry32(seed);
  for (let i = 0; i < 200; i++) {
    const e = randomFstEdit(p, rng, kind);
    if (e) return e;
  }
  throw new Error(`no valid ${kind} edit found in the fixture`);
}

describe.each(EPISODES)("revert round-trip — is each op class revertible? (plan criterion 1), on %s", (_, on) => {
  installUuidMock();

  for (const kind of ["redact", "cut", "trim"] as const) {
    it(`${kind}: clocks(doc0) === clocks(revert(apply(${kind}, doc0)))`, () => {
      resetUuid();
      const p0 = on.edit();
      const before = observable(p0);
      const { p1, entry } = applyOp(p0, pickEdit(p0, kind));

      // the edit must actually have changed something, or the test proves nothing
      expect(observable(p1)).not.toEqual(before);

      const plan = computeRevert(p1, entry);
      if (!plan.ok) throw new Error(`NOT REVERTIBLE (${kind}): ${plan.reason}`);
      expect(observable(apply(p1, plan.edits))).toEqual(before);
    });
  }

  /**
   * Sub-frame projection drift must NOT read as "a later edit restored this".
   *
   * A cut lane's bands are re-projected through the SPEAKING track's scene clock
   * (refreshCutFromSource), but the composition is laid out on the COMBINED-SEQUENCE
   * clock. The two coincide only while both tracks keep the same length — a spread nudge
   * on the co-speaker's track breaks it. Measured on a live ep123 clone (2026-07-29):
   * after a `spread-tight-seam` batch every re-projection sat a constant 7.8ms early, so
   * each band overhung its neighbouring clip and the audibility guard greyed 110 of 258
   * rows that were plainly revertible — band width and live gap width still matched
   * exactly. Nothing had been restored; the projection had merely shifted.
   *
   * Simulated here by nudging the recorded bands off the true cut, which is precisely
   * what the drift does. The bound is MIN_TRIM_DUR: no edit builder emits a clip shorter
   * than one frame, so an overhang under it cannot be audible material. A drift LARGER
   * than that stays undecidable from the projection alone and must still grey — the
   * second case pins that, so a future widening of the clamp fails here.
   */
  for (const [label, drift, revertible] of [
    ["sub-frame drift still reverts", MIN_TRIM_DUR / 2, true],
    ["supra-frame drift greys out", MIN_TRIM_DUR * 4, false],
  ] as const) {
    on.sliceOnly(`cut: ${label} (${drift}s)`, () => {
      resetUuid();
      const p0 = on.edit();
      const before = observable(p0);
      const { p1, entry } = applyOp(p0, pickEdit(p0, "cut"));
      expect(observable(p1)).not.toEqual(before);

      // shift every recorded band earlier, exactly as a co-speaker-side length change does
      const drifted = {
        ...entry,
        applied: (entry.applied ?? []).map((l) => ({
          ...l,
          bands: l.bands.map(([a, b]) => [a - drift, b - drift] as [number, number]),
          src: undefined, // force the stored (drifted) bands to be used
        })),
      } as typeof entry;

      const plan = computeRevert(p1, drifted);
      expect(plan.ok).toBe(revertible);
      if (plan.ok) expect(observable(apply(p1, plan.edits))).toEqual(before);
    });
  }
});

/**
 * Redo needs NO separate mechanism: a revert is itself a logged action (fst-serve.ts:2695
 * stamps `op = "revert:<op>"`), so redo is just reverting that row.
 *
 * Both cases here failed until 2026-07-29, for two independent reasons — the harness is
 * what separated them:
 *
 *   cut    → "revert of restore (revert:cut) not supported yet"  — no inverse existed for a
 *            `restore` lane (plan 6a; fixed by revertRestoreLane)
 *   redact → "recorded before revert support (no applied data)"  — a redact's revert replaces
 *            the SPACER with audio, and computeAppliedLanes recorded nothing for that shape,
 *            so the revert row was unrevertible by construction (plan 6b; fixed in
 *            action-log.ts). Independent of 6a: fixing only the verb would not have helped.
 */
describe.each(EPISODES)("redo round-trip — revert of revert (plan criterion 2), on %s", (_, on) => {
  installUuidMock();

  for (const kind of ["redact", "cut"] as const) {
    it(`${kind}: clocks(apply) === clocks(revert(revert(apply)))`, () => {
      resetUuid();
      const p0 = on.edit();
      const { p1, entry } = applyOp(p0, pickEdit(p0, kind));
      const afterEdit = observable(p1);

      const undoPlan = computeRevert(p1, entry);
      if (!undoPlan.ok) throw new Error(`NOT REVERTIBLE (${kind}): ${undoPlan.reason}`);
      // the revert is itself a logged action (fst-serve.ts:2695 stamps op="revert:<op>"),
      // so redo is just reverting THAT row — no separate mechanism.
      const revertLanes = computeAppliedLanes(p1, undoPlan.edits);
      const p2 = apply(p1, undoPlan.edits);

      const redoPlan = computeRevert(p2, manual(`revert:${kind}`, revertLanes));
      if (!redoPlan.ok) throw new Error(`NO REDO (${kind}): ${redoPlan.reason}`);
      expect(observable(apply(p2, redoPlan.edits))).toEqual(afterEdit);
    });
  }
});

/**
 * Spread is the op that most needed proving rather than assuming (plan item 7). It is
 * length-CHANGING — it injects silence — so it carries no revertible audio lanes and records
 * a SpreadRecord instead, which computeRevert routes on before anything else (revert.ts:47).
 *
 * The open question was redo: a `revert:spread` row carries no SpreadRecord of its own
 * (spreadRec is stamped only on the spread path), so its inverse has to come from lanes.
 */
// whole-document work on the larger fixtures: 10-25 s alone, past 30 s under full-suite load
describe.each(EPISODES)("spread — revert and redo (plan item 7), on %s", { timeout: 90_000 }, (_, on) => {
  installUuidMock();

  const applySpread = (p0: ResolvedProject) => {
    const { s0, s1 } = firstCrosstalk(p0);
    const { edits, stats } = computeSpreadEdits(p0, { first: "adam", second: "don", s0: asSeq(s0), s1: asSeq(s1), labelsDir: LABELS_DIR });
    const p1 = apply(p0, edits);
    const spacerIds = findSpreadSpacers(p1, stats.plan) ?? undefined;
    const entry = {
      manual: true,
      op: "spread:adam→don",
      at: "2026-07-29T00:00:00.000Z",
      id: "rt-spread",
      spread: { first: "adam", second: "don", pFirst: stats.plan.pFirst, pSecond: stats.plan.pSecond, d: stats.plan.d, spacerIds },
    } as unknown as ManualEntry;
    return { p1, entry, d: stats.plan.d };
  };

  on.sliceOnly("revert: clocks(doc0) === clocks(revert(apply(spread, doc0)))", () => {
    resetUuid();
    const p0 = on.edit();
    const before = observable(p0);
    const { p1, entry, d } = applySpread(p0);

    expect(d).toBeGreaterThan(0); // a no-op spread would prove nothing
    expect(observable(p1)).not.toEqual(before);

    const plan = computeRevert(p1, entry);
    if (!plan.ok) throw new Error(`NOT REVERTIBLE (spread): ${plan.reason}`);
    expect(observable(apply(p1, plan.edits))).toEqual(before);
  });

  it("redo: clocks(apply) === clocks(revert(revert(apply)))", () => {
    resetUuid();
    const p0 = on.edit();
    const { p1, entry } = applySpread(p0);
    const afterSpread = observable(p1);

    const undoPlan = computeRevert(p1, entry);
    if (!undoPlan.ok) throw new Error(`NOT REVERTIBLE (spread): ${undoPlan.reason}`);
    const revertLanes = computeAppliedLanes(p1, undoPlan.edits);
    const p2 = apply(p1, undoPlan.edits);

    // The revert row carries the plan to re-apply, NOT lanes: a spread revert's lanes
    // describe the comp-clip shift its removal caused (32 cut/restore pairs on this
    // fixture), so inverting them re-cuts composition spans instead of re-inserting the
    // silence. This is what fst-serve stamps when it records a spread's revert.
    const redoRow = { ...manual("revert:spread:adam→don", revertLanes), spreadRedo: entry.spread } as ManualEntry;
    const redoPlan = computeRevert(p2, redoRow);
    if (!redoPlan.ok) throw new Error(`NO REDO (spread): ${redoPlan.reason}`);
    expect(observable(apply(p2, redoPlan.edits))).toEqual(afterSpread);
  });
});

/**
 * The remaining FST edit endpoints. FST has seven write endpoints (trim, redact, cut, spread,
 * restore, delete-range, remove-pool); the suites above cover four. These are the other two
 * that can be driven from the fixture — each was verified to round-trip when this was written,
 * so the point of the suite is to keep them that way.
 *
 * remove-pool has no coverage here: the fixture yields zero filler hits, so exercising it needs
 * a fixture with detectable fillers rather than a test change.
 */
describe("remaining edit endpoints", () => {
  installUuidMock();

  it("restore: re-silencing a restored span returns the redacted state", () => {
    resetUuid();
    const p0 = sliceEdit();
    const e = pickEdit(p0, "redact") as Extract<FstEdit, { op: "redact" }>;
    const redacted = apply(p0, buildFstEdits(p0, e)); // restore needs a spacer to act on
    const before = observable(redacted);

    const spec: FstEdit = { op: "restore", track: e.track, s0: asSeq(e.s0), s1: asSeq((e.s0 + e.s1) / 2) }; // the fixture has no spacers, so the redact's track span is also its sequence span
    const edits = buildFstEdits(redacted, spec);
    const lanes = computeAppliedLanes(redacted, edits);
    const p1 = apply(redacted, edits);
    expect(observable(p1)).not.toEqual(before);
    expect(lanes.some((l) => l.kind === "restore")).toBe(true); // the kind 6a added an inverse for

    const plan = computeRevert(p1, manual("restore", lanes));
    if (!plan.ok) throw new Error(`NOT REVERTIBLE (restore): ${plan.reason}`);
    expect(observable(apply(p1, plan.edits))).toEqual(before);
  });

  it("delete-range (comp): revert restores the deleted composition range", () => {
    resetUuid();
    const p0 = sliceEdit();
    const before = observable(p0);
    const edits = buildCompRangeDeleteEdits(p0, { comp: COMP, t0: asComp(2.0), t1: asComp(3.0) });
    const lanes = computeAppliedLanes(p0, edits);
    attachSourceAnchors(p0, lanes); // what fst-serve does before recording
    const p1 = apply(p0, edits);
    expect(observable(p1)).not.toEqual(before);

    const plan = computeRevert(p1, manual("delete-range", lanes));
    if (!plan.ok) throw new Error(`NOT REVERTIBLE (delete-range comp): ${plan.reason}`);
    expect(observable(apply(p1, plan.edits))).toEqual(before);
  });

  /**
   * SEVERAL bands of one lane landing in ONE live gap.
   *
   * The normal shape of a batch op: `silence` removes many separate pauses, neighbouring
   * removals coalesce into a single gap, and the surviving lane's bands then all abut the
   * same clip edge. Reverting them as independent replaceTaus cannot work — the second
   * edit would address a tau the first had already split — so this used to refuse with
   * "multiple removed bands share one clip edge" and greyed 18 of 281 `silence` rows on a
   * live ep123 clone (2026-07-29). Now the bands merge into one replaceTau per host clip.
   *
   * Simulated by deleting a wide range and reverting only two disjoint slices of it: the
   * restore must bring back exactly those two, leaving the material between them cut.
   */
  it("cut: several bands sharing one gap restore together", () => {
    resetUuid();
    const p0 = sliceEdit();
    const before = observable(p0);
    const edits = buildCompRangeDeleteEdits(p0, { comp: COMP, t0: asComp(2.0), t1: asComp(6.0) });
    const p1 = apply(p0, edits);
    expect(observable(p1)).not.toEqual(before);

    // two disjoint islands inside the one removed band, in the SOURCE clock the lane uses
    const lane = computeAppliedLanes(p0, edits).find((l) => l.kind === "cut")!;
    const [g0] = lane.bands[0];
    const bands = ([
      [g0 + 0.5, g0 + 1.0],
      [g0 + 2.0, g0 + 3.0],
    ] as [number, number][]) as TrackBand[];
    const plan = computeRevert(p1, manual("silence", [{ ...lane, bands }]));
    if (!plan.ok) throw new Error(`NOT REVERTIBLE (shared gap): ${plan.reason}`);
    const p2 = apply(p1, plan.edits);

    // exactly 1.5s of audio comes back — the two islands, nothing between them
    const dur = (p: ResolvedProject): number =>
      (p.compositions.find((c) => c.composition.name === COMP)?.composition.timeline?.superTau?.taus ?? []).reduce(
        (s, t) => s + (t.audioSegment?.duration ?? 0),
        0,
      );
    expect(dur(p2) - dur(p1)).toBeCloseTo(1.5, 6);
    expect(dur(p2)).toBeLessThan(dur(p0));
  });

  /**
   * The multi-band comp cut, undone and redone. This is the shape `apply-strikes` produces
   * when two struck utterances live in the same composition clip: ONE lane, two bands.
   *
   * It was broken in both halves, and each half hid the other. The record was truncated
   * first — undoing the cut re-opened one `tau-strike` finding, so fst-serve wrote the undo
   * as a resolved row and `lanesForFinding` kept only the band overlapping that finding's
   * span, silently dropping the other. Redo then inverted the truncated record and put back
   * only one band; measured on an ep123 clone, 0.1701s of struck audio survived a redo that
   * claimed to have re-applied the edit. And once the record was complete, the comp branch of
   * `revertRestoreLane` refused two bands outright, so redo failed instead of half-working.
   *
   * Hence a full there-and-back: after undo the comp must be byte-identical to before the
   * cut, and after redo identical to the cut state — with BOTH bands gone, not one.
   */
  it("cut: a two-band comp cut in one clip undoes and redoes whole", () => {
    resetUuid();
    const p0 = sliceEdit();
    const before = observable(p0);

    // Two disjoint spans inside ONE comp clip — the case a per-span builder loop cannot do
    // (the second call would address a tau the first had already split).
    const host = (p0.compositions.find((c) => c.composition.name === COMP)?.composition.timeline?.superTau?.taus ?? [])
      .filter((t) => t.audioSegment?.mediaRefId && (t.audioSegment?.duration ?? 0) > 4)
      .sort((a, b) => (b.audioSegment!.duration ?? 0) - (a.audioSegment!.duration ?? 0))[0];
    if (!host) throw new Error("fixture has no comp clip longer than 4s");
    const lo = host.audioSegment!.offset!;
    const spans = [
      { s0: plus(lo, 0.5), s1: plus(lo, 1.0) },
      { s0: plus(lo, 2.5), s1: plus(lo, 3.0) },
    ];

    const cut = buildCompCutBatchEdits(p0, COMP, spans);
    expect(cut.skipped).toEqual([]);
    const cutLanes = computeAppliedLanes(p0, cut.edits);
    attachSourceAnchors(p0, cutLanes);
    // One lane, two bands — the record has to carry both or the redo below cannot be right.
    expect(cutLanes.filter((l) => l.kind === "cut")).toHaveLength(1);
    expect(cutLanes.find((l) => l.kind === "cut")!.bands).toHaveLength(2);
    const p1 = apply(p0, cut.edits);
    const cutState = observable(p1);
    expect(cutState).not.toEqual(before);

    // Undo: reverse the cut row. Back to the original exactly.
    const undo = computeRevert(p1, manual("apply-strikes", cutLanes));
    if (!undo.ok) throw new Error(`NOT REVERTIBLE (two-band cut): ${undo.reason}`);
    const undoLanes = computeAppliedLanes(p1, undo.edits);
    const p2 = apply(p1, undo.edits);
    expect(observable(p2)).toEqual(before);
    // The undo's own record must describe BOTH bands it gave back, else redo re-cuts one.
    expect(undoLanes.flatMap((l) => l.bands)).toHaveLength(2);

    // Redo: reverse the undo row. Back to the cut state — both bands gone again.
    const redo = computeRevert(p2, manual("revert:apply-strikes", undoLanes));
    if (!redo.ok) throw new Error(`REDO NOT AVAILABLE (two-band restore): ${redo.reason}`);
    expect(observable(apply(p2, redo.edits))).toEqual(cutState);
  });

  it("delete-range (track): revert un-silences the deleted track range", () => {
    resetUuid();
    const p0 = sliceEdit();
    const before = observable(p0);
    const edits = buildTrackRedactRangeEdits(p0, { track: trackByName(asTrackName("adam")), s0: asSeq(100.0), s1: asSeq(101.0) }).edits;
    const lanes = computeAppliedLanes(p0, edits);
    const p1 = apply(p0, edits);
    expect(observable(p1)).not.toEqual(before);

    const plan = computeRevert(p1, manual("delete-range", lanes));
    if (!plan.ok) throw new Error(`NOT REVERTIBLE (delete-range track): ${plan.reason}`);
    expect(observable(apply(p1, plan.edits))).toEqual(before);
  });
});

/**
 * apply-strikes — the op the lane model could not describe (plan revised item 4).
 *
 * A strike BLOCKS: the tau stays, at its own offset and duration, and stops playing. Nothing
 * shortens. `computeAppliedLanes` built its coverage diff without consulting `isBlocked`, so a
 * muted span counted as surviving audio and appeared in NO lane — what the row recorded was the
 * inter-word gaps the word-boundary re-split incidentally dropped. Reverting one put the gaps
 * back and left the speech muted, and the round trip looked exact because apply and revert
 * consulted the same wrong record (confirmed on clone 4cd40fe7, 2026-07-30: strike A's recorded
 * band starts at exactly the struck run's END).
 *
 * So the harness has to check the document, not the record. Both halves matter and they are
 * different claims:
 *   - the gaps are REAL removals; a revert must still restore them (the collateral `cut` bands stay)
 *   - the mute is what the row exists for; a revert must make the speech audible again
 */
describe("apply-strikes: muted material is recorded and revertible (plan revised item 4)", () => {
  installUuidMock();

  /** Strike every stop word in the fixture comp — many small blocked runs across many clips. */
  function strike(p: ResolvedProject): { edits: Edit[]; blockedSeconds: number } {
    const { markdown } = buildStrikeMarkdown(p, { compositionName: COMP });
    const struck = markdown.replace(/\b(um|uh|like|so|well|actually)\b/gi, "~~$1~~");
    const { edits, stats } = computeApplyStrikesEdits(p, { compositionName: COMP, struckMarkdown: struck });
    expect(stats.skipped).toEqual([]);
    expect(stats.blockedSeconds).toBeGreaterThan(0);
    return { edits, blockedSeconds: stats.blockedSeconds };
  }

  const compTaus = (p: ResolvedProject) =>
    p.compositions.find((c) => c.composition.name === COMP)?.composition.timeline?.superTau?.taus ?? [];
  /** Seconds of source the comp holds MUTED, and seconds it actually plays. */
  const mutedSec = (p: ResolvedProject): number =>
    compTaus(p).filter((t) => t.isBlocked).reduce((s, t) => s + (t.audioSegment?.duration ?? 0), 0);
  const audibleSec = (p: ResolvedProject): number =>
    compTaus(p)
      .filter((t) => !t.isBlocked && t.audioSegment?.mediaRefId)
      .reduce((s, t) => s + (t.audioSegment?.duration ?? 0), 0);
  const laneSec = (lanes: AppliedLane[], kind: AppliedLane["kind"]): number =>
    lanes.filter((l) => l.kind === kind).flatMap((l) => l.bands).reduce((s, [a, b]) => s + (b - a), 0);

  it("the oracle sees mutedness — the same clips, one flag apart, are not the same thing", () => {
    resetUuid();
    const p0 = sliceEdit();
    const p1 = apply(p0, strike(p0).edits);
    expect(mutedSec(p1)).toBeGreaterThan(0);

    // Same document with every strike lifted. Ref, offsets, speed and gain are untouched, so
    // an oracle blind to `isBlocked` reads this as identical to p1 — and would let a revert
    // that leaves the taus blocked pass. It must not.
    const lifted = cloneJson(p1.doc);
    for (const c of lifted.compositions ?? []) {
      for (const t of c.timeline?.superTau?.taus ?? []) delete (t as { isBlocked?: boolean }).isBlocked;
    }
    expect(observable(resolveProject(lifted))).not.toEqual(observable(p1));
  });

  it("the row records the struck material AND the collateral gaps", () => {
    resetUuid();
    const p0 = sliceEdit();
    const { edits, blockedSeconds } = strike(p0);
    const lanes = computeAppliedLanes(p0, edits);
    attachSourceAnchors(p0, lanes);

    // Both kinds present. The gaps are not an artifact to suppress — one confirmed band sat
    // 2.26s from its struck run, because the re-split drops inter-word gaps across the clip.
    expect(lanes.some((l) => l.kind === "mute")).toBe(true);
    expect(lanes.some((l) => l.kind === "cut")).toBe(true);
    expect(laneSec(lanes, "cut")).toBeGreaterThan(0);

    // The mute bands are the blocked material, to the microsecond — not near it, not most of it.
    expect(laneSec(lanes, "mute")).toBeCloseTo(blockedSeconds, 6);
    expect(laneSec(lanes, "mute")).toBeCloseTo(mutedSec(apply(p0, edits)), 6);

    // Every comp-level band is anchored to immutable track-source time, mutes included — the
    // comp sits on the combined-sequence clock, which a spread renumbers underneath it.
    expect(lanes.every((l) => l.src)).toBe(true);
  });

  it("revert unmutes the struck spans and restores the gaps; redo re-mutes", () => {
    resetUuid();
    const p0 = sliceEdit();
    const { edits } = strike(p0);
    const lanes = computeAppliedLanes(p0, edits);
    attachSourceAnchors(p0, lanes);
    const p1 = apply(p0, edits);
    const struckState = observable(p1);
    expect(struckState).not.toEqual(observable(p0));

    // What the strike actually took out of the timeline, straight from the edits — the ground
    // truth the recorded bands are measured against below.
    let geometryRemoved = 0;
    for (const ed of edits) {
      if (ed.type !== "replaceTau") continue;
      const old = compTaus(p0).find((t) => t.id === ed.tauId)!;
      geometryRemoved +=
        (old.audioSegment?.duration ?? 0) - ed.newTaus.reduce((s, n) => s + (n.duration ?? 0), 0);
    }

    const undo = computeRevert(p1, manual("apply-strikes", lanes));
    if (!undo.ok) throw new Error(`NOT REVERTIBLE (apply-strikes): ${undo.reason}`);
    const undoLanes = computeAppliedLanes(p1, undo.edits);
    attachSourceAnchors(p1, undoLanes);
    const p2 = apply(p1, undo.edits);

    // THE POINT: nothing is muted any more. Before this change the revert restored the gaps and
    // left every struck word blocked, and the row's own arithmetic still balanced.
    expect(mutedSec(p1)).toBeGreaterThan(0);
    expect(mutedSec(p2)).toBe(0);

    // And it gave back exactly what the row recorded — the gaps AND the muted speech, no more.
    expect(audibleSec(p2) - audibleSec(p1)).toBeCloseTo(laneSec(lanes, "cut") + laneSec(lanes, "mute"), 6);

    // The remaining shortfall against the original is the sub-frame gaps `significant` drops on
    // purpose (a band under one frame is not a producible edit), and NOTHING else — that
    // equality is the honest form of "the revert lost nothing it recorded".
    const droppedByFilter = geometryRemoved - laneSec(lanes, "cut");
    expect(droppedByFilter).toBeGreaterThan(0);
    expect(droppedByFilter).toBeLessThan(MIN_TRIM_DUR * edits.length * 2);
    expect(audibleSec(p0) - audibleSec(p2)).toBeCloseTo(droppedByFilter, 6);

    // The undo's own record has to describe the flag change too, or redo cannot re-apply it.
    expect(undoLanes.some((l) => l.kind === "unmute")).toBe(true);
    expect(laneSec(undoLanes, "unmute")).toBeCloseTo(laneSec(lanes, "mute"), 6);

    // Redo: reverse the undo row. Back to the struck state exactly — clips AND mutedness.
    const redo = computeRevert(p2, manual("revert:apply-strikes", undoLanes));
    if (!redo.ok) throw new Error(`REDO NOT AVAILABLE (apply-strikes): ${redo.reason}`);
    const p3 = apply(p2, redo.edits);
    expect(mutedSec(p3)).toBeCloseTo(mutedSec(p1), 6);
    expect(observable(p3)).toEqual(struckState);
  });

  it("refuses cleanly when a later edit lifted the strike itself (class B)", () => {
    resetUuid();
    const p0 = sliceEdit();
    const { edits } = strike(p0);
    const lanes = computeAppliedLanes(p0, edits);
    attachSourceAnchors(p0, lanes);
    const p1 = apply(p0, edits);

    // Someone unblocks the struck taus outside the log — a repair CLI, a hand edit in Descript.
    // The row's `cut` bands are still perfectly restorable, so a lane-by-lane revert would half
    // apply. It must refuse instead, and say which way the document moved.
    const lifted = cloneJson(p1.doc);
    for (const c of lifted.compositions ?? []) {
      for (const t of c.timeline?.superTau?.taus ?? []) delete (t as { isBlocked?: boolean }).isBlocked;
    }
    const plan = computeRevert(resolveProject(lifted), manual("apply-strikes", lanes));
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.reason).toContain("already audible here");
  });
});

/**
 * Criterion 5 — CLI and interactive edits are indistinguishable in History.
 *
 * The two paths build rows at DIFFERENT GRANULARITY, and that part is deliberate: the CLI
 * (`manualEntriesForEdits`) emits one row per lane, because one `remove-fillers` pass is
 * hundreds of independent removals a reviewer wants to accept or reverse one at a time;
 * FST (`fst-serve.ts:2812`) emits one row holding every lane of the gesture, because one
 * drag IS one action. What must NOT differ is the outcome — both share
 * `computeAppliedLanes` + `attachSourceAnchors`, so reverting either shape has to land
 * on the same clocks. This pins that, since it is currently true only by construction.
 */
describe("CLI ≡ interactive in History (plan criterion 5)", () => {
  installUuidMock();

  it("the same edit reverts to the same clocks through either row shape", () => {
    resetUuid();
    const p0 = sliceEdit();
    const before = observable(p0);
    const edits = buildCompRangeDeleteEdits(p0, { comp: COMP, t0: asComp(2.0), t1: asComp(6.0) });
    const p1 = apply(p0, edits);
    expect(observable(p1)).not.toEqual(before);

    // interactive shape: one row, every lane on it
    const lanes = computeAppliedLanes(p0, edits);
    attachSourceAnchors(p0, lanes);
    const fstPlan = computeRevert(p1, manual("delete-range", lanes));
    if (!fstPlan.ok) throw new Error(`FST row not revertible: ${fstPlan.reason}`);

    // CLI shape: one row per lane, reverted newest-first as History would
    const cliRows = manualEntriesForEdits(p0, edits, { op: "delete-range", comp: COMP });
    expect(cliRows.length).toBe(lanes.length);
    let cli = p1;
    for (const row of [...cliRows].reverse()) {
      const plan = computeRevert(cli, row);
      if (!plan.ok) throw new Error(`CLI row not revertible: ${plan.reason}`);
      cli = apply(cli, plan.edits);
    }

    expect(observable(apply(p1, fstPlan.edits))).toEqual(before);
    expect(observable(cli)).toEqual(before);
  });
});

/**
 * The ops that move no taus (plan blocker 2).
 *
 *   apply-effects       → `setSceneEffects` (a compressor/limiter on a scene)
 *   create-composition  → `addComposition`  (a new comp; removes nothing, moves nothing)
 *
 * Neither replaces a tau, so `computeAppliedLanes` has nothing to diff and these used to be
 * asserted here as out of scope — honest, but it scoped the gap rather than closing it: a
 * write that changed the document and left a row saying only THAT something happened is the
 * hole that stops the log being the only mechanism. They now carry a stored `inverse`
 * instead of lanes, so the round trip below is the same round trip every other op gets.
 *
 * The observable is not `observable()` here — an effects change and a new composition are
 * invisible to the audio clocks by construction. What matters is the value that changed.
 */
describe("ops that move no taus revert through a stored inverse (blocker 2)", () => {
  const sceneEffects = (p: ResolvedProject, sceneId: string): unknown =>
    (p.doc.sequenceScenes ?? []).find((s) => s.id === sceneId)?.effects;
  const compNames = (p: ResolvedProject): (string | undefined)[] =>
    (p.doc.compositions ?? []).map((c) => c.name);

  it("still yields no lanes — the inverse is a different mechanism, not a lane in disguise", () => {
    const p0 = sliceEdit();
    for (const type of ["setSceneEffects", "addComposition"] as const) {
      const lanes = computeAppliedLanes(p0, [{ type } as unknown as Parameters<typeof computeAppliedLanes>[1][number]]);
      expect(lanes).toEqual([]);
    }
  });

  it("setSceneEffects round-trips: the previous effects list comes back", () => {
    const p0 = sliceEdit();
    const sceneId = (p0.doc.sequenceScenes ?? [])[0]?.id;
    expect(sceneId, "fixture must have a sequence scene").toBeTruthy();
    const before = cloneJson(sceneEffects(p0, sceneId!));
    expect(before, "fixture scene must start WITH effects, else the test proves nothing").not.toEqual([]);

    const edits: Edit[] = [{ type: "setSceneEffects", sceneId: sceneId!, effects: [] }];
    const inverse = computeInverseEdits(p0, edits);
    const p1 = apply(p0, edits);
    expect(sceneEffects(p1, sceneId!)).toEqual([]);

    const plan = computeRevert(p1, manualInverse("apply-effects", inverse));
    if (!plan.ok) throw new Error(`effects row not revertible: ${plan.reason}`);
    expect(sceneEffects(apply(p1, plan.edits), sceneId!)).toEqual(before);
  });

  it("the stored inverse survives the doc being edited under it — it is keyed by sceneId, not geometry", () => {
    // The whole justification for storing this inverse rather than recomputing it: nothing a
    // later edit does to the timeline can make `sceneId` mean something else. Cut a range in
    // between, then revert the effects row anyway.
    const p0 = sliceEdit();
    const sceneId = (p0.doc.sequenceScenes ?? [])[0]!.id;
    const before = cloneJson(sceneEffects(p0, sceneId));
    const inverse = computeInverseEdits(p0, [{ type: "setSceneEffects", sceneId, effects: [] }]);
    let p = apply(p0, [{ type: "setSceneEffects", sceneId, effects: [] }]);
    p = apply(p, buildCompRangeDeleteEdits(p, { comp: COMP, t0: asComp(2.0), t1: asComp(6.0) }));

    const plan = computeRevert(p, manualInverse("apply-effects", inverse));
    if (!plan.ok) throw new Error(`effects row not revertible after a later edit: ${plan.reason}`);
    expect(sceneEffects(apply(p, plan.edits), sceneId)).toEqual(before);
  });

  it("addComposition round-trips: reverting deletes the composition it created", () => {
    const p0 = sliceEdit();
    const refId = p0.sequences[0].mediaRef.id;
    const edits: Edit[] = [
      { type: "addComposition", name: "rt-new-comp", specs: [{ mediaRefId: refId, offset: asRef(0), duration: 8 }] },
    ];
    const inverse = computeInverseEdits(p0, edits);
    const p1 = apply(p0, edits);
    expect(compNames(p1)).toContain("rt-new-comp");

    const plan = computeRevert(p1, manualInverse("create-composition", inverse));
    if (!plan.ok) throw new Error(`comp row not revertible: ${plan.reason}`);
    expect(compNames(apply(p1, plan.edits))).not.toContain("rt-new-comp");
  });

  it("redoing a create-composition refuses, and says why — the deliberate asymmetry", () => {
    // Reverting the revert would mean re-creating the composition, which needs its whole
    // payload back. The log is rewritten whole on every append, so it is not stored; the row
    // declares the hole instead of guessing or carrying megabytes.
    const p0 = sliceEdit();
    const created: Edit[] = [
      { type: "addComposition", name: "rt-new-comp", specs: [{ mediaRefId: p0.sequences[0].mediaRef.id, offset: asRef(0), duration: 8 }] },
    ];
    const p1 = apply(p0, created);
    const revertEdits = computeInverseEdits(p0, created); // what the revert applies: deleteComposition
    const p2 = apply(p1, revertEdits);

    // The row the REVERT itself records: no lanes, and no inverse of its own.
    expect(computeAppliedLanes(p1, revertEdits)).toEqual([]);
    expect(computeInverseEdits(p1, revertEdits)).toEqual([]);
    const reason = uninvertibleReason(revertEdits);
    expect(reason).toMatch(/re-running create-composition/);

    const plan = computeRevert(p2, { ...manualInverse("revert:create-composition", []), uninvertible: reason! });
    expect(plan.ok).toBe(false);
    expect(plan.ok === false && plan.reason).toBe(reason);
  });

  it("the CLI records an inverse-bearing row where it used to record nothing", () => {
    const p0 = sliceEdit();
    const sceneId = (p0.doc.sequenceScenes ?? [])[0]!.id;
    const rows = manualEntriesForEdits(p0, [{ type: "setSceneEffects", sceneId, effects: [] }], { op: "apply-effects" });
    expect(rows.length).toBe(1);
    expect(rows[0].applied).toBeUndefined();
    expect(rows[0].inverse).toEqual([
      { type: "setSceneEffects", sceneId, effects: (p0.doc.sequenceScenes ?? [])[0]!.effects },
    ]);
  });
});
