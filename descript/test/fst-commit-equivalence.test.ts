/**
 * fst-commit-equivalence.test.ts — the CORRECTNESS gate for the fast commit.
 *
 * For ≥500 seeded random trim/cut/redact edits, build the edited document two ways —
 *   OLD (oracle): structuredClone + mutate (today's path)
 *   NEW:          applyEdits(..., { share: true }) — immer structural sharing
 * — and assert they are **byte-identical**.
 *
 * Why byte-identical-DOC is the right correctness bound (not byte-identical-DELTA):
 * the commit posts `jsondiffpatch.diff(baseDoc, editedDoc)` (lib/transport/projects.ts:121).
 * That delta is a pure function of the *values* (baseDoc, editedDoc) AND the reference
 * topology between them — the latter only changes which subtrees the trivial filter
 * short-circuits (unchanged ones, correctly emitting nothing) and how the array differ
 * matches items. Concretely: the share path shares unchanged taus by reference, so the
 * array differ matches them by identity and encodes a splice as remove+insert+move; the
 * clone path can't match any (deep copies, no objectHash) and encodes per-index edits.
 * BOTH are valid jsondiffpatch deltas for the SAME transform baseDoc→editedDoc — the
 * document the backend reconstructs is identical. So the invariant that actually matters
 * is: the edited DOCUMENT is byte-identical. (Verified empirically: the delta encodings
 * differ for cut/redact but the docs are byte-identical.)
 *
 * The wire delta itself can't be oracle-checked in JS: jsondiffpatch's `with-text-diffs`
 * `patch` does not round-trip its own `diff` output for these docs (the diff_match_patch
 * text-patch step) — and it fails identically on the OLD path, so it's not introduced by
 * sharing. The authoritative patcher is the Descript backend; the live smoke commit per op
 * (the goal's end gate) closes that loop.
 *
 * Also asserts: (a) the share path never mutates its input doc (the copy-on-write
 * tripwire), and (b) the share delta is non-null, touches only the expected top-level
 * keys (proving sharing short-circuited the unchanged 99%), and round-trips through our
 * encodeDelta/decodeDelta transport.
 *
 * Determinism: a mulberry32 PRNG drives edit selection; crypto.randomUUID is mocked to a
 * counter and reset between the two runs so both consume the identical UUID sequence.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { tick } from "./tick.js";
import * as jsondiffpatch from "jsondiffpatch/with-text-diffs";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildFstEdits, type FstEdit } from "../lib/fst/edits.js";
import { encodeDelta } from "../lib/transport/split-doc-for-commits.js";
import { decodeDelta } from "../lib/transport/validate-project-lib.js";
import type { DescriptDocument } from "../lib/types.js";
import { mulberry32, randomFstEdit, freshProject, installUuidMock, resetUuid } from "./fst-commit-fuzz-util.js";

// Default keeps the everyday `vitest run` gate fast (~90s); the goal's hard bound is the
// explicit `FUZZ_N=500` run (passes).
const N = Number(process.env.FUZZ_N ?? 120);
const SEED = Number(process.env.FUZZ_SEED ?? 0xC0FFEE);
// Each iteration runs applyEdits twice (clone + share); the redact rebuild is heavy, so budget
// generously and scale with N. (~0.7s/iter worst case → headroom.)
const FUZZ_TIMEOUT = Math.max(60_000, N * 5000); // 1.5 s per edit timed out every run on an 8-core Intel Mac (2026-12-21: passed in 101-259 s)

beforeAll(() => installUuidMock());

// Build the edited doc both ways for the SAME edit list, with UUIDs reset so they agree.
function editBothWays(edits: ReturnType<typeof buildFstEdits>, baseProject: ReturnType<typeof freshProject>) {
  resetUuid();
  const oldDoc = applyEdits(baseProject, edits).doc;
  resetUuid();
  const newDoc = applyEdits(baseProject, edits, { share: true }).doc;
  return { oldDoc, newDoc };
}

// Top-level doc keys an FST edit is allowed to touch. If the share delta names anything
// else, structural sharing leaked / failed and the whole-doc diff is back.
const ALLOWED_DELTA_KEYS = new Set(["compositions", "sequenceScenes", "mediaLibrary", "transcripts"]);

describe(`FST commit equivalence — share path === clone path (${N} seeded edits)`, () => {
  it(`generates a balanced corpus and every edited doc is byte-identical`, async () => {
    const rng = mulberry32(SEED);
    // `merge` is in the FstEdit union but this fuzzer never generates one (it needs a
    // pre-existing contiguous run, which the random-edit generator won't produce) — it is
    // here so the op tally type-checks against the union, and stays 0.
    // every FstEdit op the generator can emit; "remove-taus" is listed so the union stays
    // exhaustive, though the generator does not produce it (batch-only, no random form).
    const counts = { trim: 0, cut: 0, redact: 0, restore: 0, merge: 0, "remove-taus": 0, absorb: 0, space: 0, split: 0, music: 0 };
    let applied = 0;

    for (let i = 0; applied < N && i < N * 4; i++) {
      if (i % 8 === 0) await tick(); // a long synchronous fuzz otherwise trips vitest's RPC (tick.ts)
      const project = freshProject();
      const e = randomFstEdit(project, rng);
      if (!e) continue;

      let edits;
      try {
        edits = buildFstEdits(project, e);
      } catch {
        continue; // a degenerate span the builder rejects — not an equivalence concern
      }

      const docBefore = JSON.stringify(project.doc);
      let oldDoc: DescriptDocument, newDoc: DescriptDocument;
      try {
        ({ oldDoc, newDoc } = editBothWays(edits, project));
      } catch {
        // Both paths run the same handlers; a throw is an edit-validity issue, not an
        // equivalence one. Skip — but only if BOTH throw identically.
        let oldErr = "", newErr = "";
        resetUuid();
        try { applyEdits(project, edits); } catch (x) { oldErr = String((x as Error).message); }
        resetUuid();
        try { applyEdits(project, edits, { share: true }); } catch (x) { newErr = String((x as Error).message); }
        expect(newErr, `${e.op}: share path threw differently than clone path`).toBe(oldErr);
        continue;
      }

      // 1. byte-identical edited document ⇒ identical committed transform (see header).
      //    Compare via JSON.stringify; on mismatch surface a SHORT located diff, never the
      //    5 MB docs (huge expect() messages stall vitest's reporter).
      if (JSON.stringify(newDoc) !== JSON.stringify(oldDoc)) {
        expect.fail(`${e.op} #${applied} (seed ${SEED}): edited docs differ at ${firstJsonDiff(oldDoc, newDoc)}`);
      }
      // 2. the share path did not mutate its input (copy-on-write tripwire)
      expect(JSON.stringify(project.doc), `${e.op} #${applied}: input doc was mutated`).toBe(docBefore);

      counts[e.op]++;
      applied++;
    }

    expect(applied, "generated enough valid edits").toBe(N);
    // balanced-ish across all three ops (each should appear a healthy share of the time)
    expect(counts.trim, "trim coverage").toBeGreaterThan(N * 0.1);
    expect(counts.cut, "cut coverage").toBeGreaterThan(N * 0.1);
    expect(counts.redact, "redact coverage").toBeGreaterThan(N * 0.1);
  }, FUZZ_TIMEOUT);

  // The share path must produce a delta that (a) exists, (b) only touches the subtrees the
  // edit changed — proving structural sharing short-circuited the unchanged 99% rather than
  // deep-diffing the whole doc — and (c) survives our on-wire encode/decode transport.
  it("share delta is localized and round-trips through encodeDelta/decodeDelta (sample per op)", async () => {
    const rng = mulberry32(SEED ^ 0x1234);
    for (const op of ["trim", "cut", "redact"] as const) {
      let done = 0;
      for (let i = 0; done < 3 && i < 200; i++) {
        if (i % 8 === 0) await tick();
        const project = freshProject();
        const e = randomFstEdit(project, rng, op) as FstEdit | null;
        if (!e) continue;
        let edits;
        try {
          edits = buildFstEdits(project, e);
        } catch {
          continue;
        }
        const base = project.doc; // the shared base — production diffs against THIS object
        resetUuid();
        const shareDoc = applyEdits(project, edits, { share: true }).doc;

        const delta = jsondiffpatch.diff(base, shareDoc);
        expect(delta, `${op}: share diff produced no delta`).toBeTruthy();

        const keys = Object.keys(delta as object);
        for (const k of keys) {
          expect(ALLOWED_DELTA_KEYS.has(k), `${op}: share delta touched unexpected top-level key "${k}"`).toBe(true);
        }

        // on-wire transport round-trip (our encode/decode code)
        const wire = encodeDelta(delta);
        expect(wire.startsWith("jdp1:") || wire.startsWith("gzjdp1:"), `${op}: bad wire prefix`).toBe(true);
        const { delta: decoded } = decodeDelta(wire);
        expect(JSON.stringify(decoded), `${op}: encode/decode did not round-trip`).toBe(JSON.stringify(delta));
        done++;
      }
      expect(done, `${op}: produced delta samples`).toBe(3);
    }
  }, FUZZ_TIMEOUT);
});

/** Locate the first differing JSON path between two objects (for compact failure messages). */
function firstJsonDiff(a: unknown, b: unknown, path = "$"): string {
  if (JSON.stringify(a) === JSON.stringify(b)) return `${path} (equal?)`;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    const s = (v: unknown) => { const j = JSON.stringify(v); return j && j.length > 80 ? j.slice(0, 80) + "…" : j; };
    return `${path}: ${s(a)} (old) vs ${s(b)} (new)`;
  }
  const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
  for (const k of keys) {
    const av = (a as Record<string, unknown>)[k], bv = (b as Record<string, unknown>)[k];
    if (JSON.stringify(av) !== JSON.stringify(bv)) return firstJsonDiff(av, bv, `${path}.${k}`);
  }
  return `${path} (key-set differs)`;
}
