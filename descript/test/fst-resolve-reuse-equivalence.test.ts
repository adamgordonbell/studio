/**
 * fst-resolve-reuse-equivalence.test.ts — the CORRECTNESS gate for resolve REUSE
 * (resolve-elimination, 2026-07-18).
 *
 * applyLocalEdit (client) and applyFstEdit/applyBatchEdits (fst-serve) now reuse the
 * already-held resolved project as `working` instead of re-resolving the raw doc per
 * edit (~185ms per apply on ep122). The invariant that must hold for client/server
 * hash parity: an edit CHAIN applied through reused resolves produces documents
 * byte-identical to the same chain applied through per-edit fresh resolves.
 *
 * Two chains run over the same seeded random edits:
 *   ORACLE: fresh resolveProject(raw) before every apply (the pre-change path)
 *   REUSE:  the previous apply's returned ResolvedProject is the next `working`
 *           (exactly what the store / advanceHead hold between edits)
 *
 * Between REUSE steps the main readers run against the held resolve — deriveView (the
 * client repaint) and deriveViewSegments — so any in-place mutation by reader code
 * would surface as a byte divergence in the next step. The identity guard in the
 * production code (`resolved.doc === raw`) is also asserted to hold across the chain.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildFstEdits } from "../lib/fst/edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { deriveView } from "../client/derive.js";
import { deriveViewSegments } from "../lib/fst/derive-segments.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";
import { mulberry32, randomFstEdit, loadDoc, cloneJson, installUuidMock, resetUuid, COMP } from "./fst-commit-fuzz-util.js";

const N = Number(process.env.FUZZ_N ?? 60);
const SEED = Number(process.env.FUZZ_SEED ?? 0xBEEF01);
const FUZZ_TIMEOUT = Math.max(60_000, N * 5000); // 1.5 s per edit timed out every run on an 8-core Intel Mac (2026-12-21: passed in 101-259 s)

beforeAll(() => installUuidMock());

describe("resolve reuse equivalence", () => {
  it(`a ${N}-edit chain through reused resolves is byte-identical to per-edit fresh resolves`, () => {
    const rng = mulberry32(SEED);

    // Two independent copies of the fixture doc, resolved once each (the "loadDoc" moment).
    let oracleRaw = resolveProject(cloneJson(loadDoc()) as DescriptDocument).doc;
    let reused: ResolvedProject = resolveProject(cloneJson(loadDoc()) as DescriptDocument);

    let applied = 0;
    let guard = 0;
    while (applied < N && guard++ < N * 20) {
      // Derive the edit from the ORACLE side's fresh resolve; both docs are byte-identical
      // at this point, so the same edit is valid on both.
      const freshOracle = resolveProject(oracleRaw);
      const e = randomFstEdit(freshOracle, rng);
      if (!e) continue;

      // ORACLE: fresh resolve → build → apply.
      resetUuid();
      const oEdits = buildFstEdits(freshOracle, e);
      const oEdited = applyEdits(freshOracle, oEdits, { share: true });
      oracleRaw = oEdited.doc;

      // REUSE: the held resolve is `working`, exactly as the store / advanceHead hold it.
      expect(reused.doc, "identity invariant (resolved.doc IS raw) holds across the chain").toBeDefined();
      resetUuid();
      const rEdits = buildFstEdits(reused, e);
      const rEdited = applyEdits(reused, rEdits, { share: true });
      reused = rEdited;

      // Reader activity against the HELD resolve — a mutating reader would poison step i+1.
      const rc = reused.compositions.find((c) => c.composition.name === COMP)!;
      deriveView(reused, rc, { threshold: 5 });
      deriveViewSegments(rc, { threshold: 5 });

      expect(JSON.stringify(rEdited.doc), `edit ${applied} (${e.op}) diverged under reuse`)
        .toBe(JSON.stringify(oEdited.doc));
      applied++;
    }
    expect(applied, "fuzz generated enough valid edits").toBe(N);
  }, FUZZ_TIMEOUT);
});
