/**
 * absorb.test.ts — the two silence gates, and which neighbour gets picked.
 *
 * Absorb swaps the sliver's audio for a neighbour's. That is inaudible when both spans are
 * room tone and an edit when either is not, so the gates ARE the feature — a permissive
 * gate does not produce a worse offer, it produces a silent unwanted edit inside a beat the
 * editor placed on purpose. Everything here is about refusing.
 */

import { describe, it, expect } from "vitest";
import { absorbOfferFor } from "../lib/fst/absorb.js";
import { buildAbsorbSliverEdits } from "../lib/fst/edits.js";
import { asRef, type RefT } from "../lib/clock-types.js";
import { tilingTo, type Written } from "./tiling-fixture.js";
import type { ResolvedProject, Tau } from "../lib/types.js";

const tile = (kind: string, start: number, end: number): Written => [kind, start, end];
const said = (...tiles: Written[]) => tilingTo<RefT>(0, ...tiles);

/** A comp audio clip on `ref`, source [offset, offset+duration). */
const clip = (id: string, ref: string, offset: number, duration: number, speed = 1): Tau =>
  ({ id, audioSegment: { mediaRefId: ref, offset, duration, speed } }) as unknown as Tau;

describe("absorbOfferFor", () => {
  // adam clip [0,10) · sliver [10,10.2) · don clip [40,45); adam is silent 10–12.
  const taus = [clip("A", "adam", 0, 10), clip("S", "adam", 10, 0.2), clip("B", "don", 40, 5)];
  const silentEverywhere = {
    adam: said(tile("word", 0, 10), tile("silence", 10, 12)),
    don: said(tile("silence", 38, 40), tile("word", 40, 45)),
  };

  it("never grows a struck clip, nor a clip across one: no time would come back", () => {
    const struck = (t: Tau): Tau => ({ ...t, isBlocked: true });
    expect(absorbOfferFor([struck(taus[0]), taus[1], taus[2]], "S", silentEverywhere)).toMatchObject({ tauId: "B" });
    expect(absorbOfferFor([taus[0], struck(clip("X", "adam", 10, 1)), taus[1], struck(taus[2])], "S", silentEverywhere)).toBeNull();
  });

  it("offers the PREVIOUS clip's end edge when both spans are silence", () => {
    const o = absorbOfferFor(taus, "S", silentEverywhere);
    expect(o).toEqual({ tauId: "A", edge: "end", toSrcTime: 10.2, side: "prev", gainS: 0.2 });
  });

  it("never grows a clip over audio the clip past the sliver plays", () => {
    // played at double speed the sliver's time takes twice the recording, and A's next clip starts first
    const next = clip("B", "adam", 10.3, 5), at = (speed: number) => absorbOfferFor([clip("A", "adam", 5, 5, speed), taus[1], next], "S", silentEverywhere);
    expect(at(1)).toMatchObject({ tauId: "A", toSrcTime: 10.2 });
    expect(at(2)).toMatchObject({ tauId: "B", toSrcTime: expect.closeTo(10.1) });
  });

  it("refuses when the sliver itself is not silence", () => {
    // A breath or a plosive tail — replacing it with tone is an edit, not a no-op.
    const noisy = { ...silentEverywhere, adam: said(tile("word", 0, 10), tile("noise", 10, 10.2), tile("silence", 10.2, 12)) };
    expect(absorbOfferFor(taus, "S", noisy)).toBeNull();
  });

  it("refuses when the span the neighbour would grow into is a word", () => {
    // Both gates read the SAME span here — prev grows [10, 10.2), which is also the sliver's
    // own span — so a word there fails on both counts. That coincidence is the common case:
    // the sliver sits exactly where its neighbour would extend.
    const speaksAtEdge = { ...silentEverywhere, adam: said(tile("word", 0, 10), tile("word", 10, 12)) };
    expect(absorbOfferFor(taus, "S", speaksAtEdge)).toBeNull();
  });

  it("still offers when speech resumes just AFTER the span that gets absorbed", () => {
    // The gate is the grow span, not the whole neighbourhood — tone up to 10.2 then a word is
    // fine, because nothing past 10.2 is being brought in.
    const resumes = { ...silentEverywhere, adam: said(tile("word", 0, 10), tile("silence", 10, 10.2), tile("word", 10.2, 12)) };
    expect(absorbOfferFor(taus, "S", resumes)).toEqual({ tauId: "A", edge: "end", toSrcTime: 10.2, side: "prev", gainS: 0.2 });
  });

  it("falls back to the NEXT clip's start edge when the previous one cannot grow", () => {
    // adam's tone runs out immediately after the sliver, but don has 2s of tone before it.
    const onlyNext = {
      adam: said(tile("word", 0, 10), tile("silence", 10, 10.2), tile("word", 10.2, 12)),
      don: said(tile("silence", 38, 40), tile("word", 40, 45)),
    };
    // prev's grow span is [10,10.2) — silent, so prev still wins here. Remove prev entirely
    // to force the fallback.
    const noPrev = [clip("S", "adam", 10, 0.2), clip("B", "don", 40, 5)];
    const o = absorbOfferFor(noPrev, "S", onlyNext);
    expect(o).toEqual({ tauId: "B", edge: "start", toSrcTime: 39.8, side: "next", gainS: 0.2 });
  });

  it("judges each clip against its OWN track", () => {
    // don is silent where the sliver sits, adam is not. A single merged silence map would
    // wrongly clear this; per-ref maps refuse it.
    const crossed = {
      adam: said(tile("word", 0, 12)),
      don: said(tile("silence", 0, 50)),
    };
    expect(absorbOfferFor(taus, "S", crossed)).toBeNull();
  });

  it("returns null when there is no neighbour at all", () => {
    expect(absorbOfferFor([clip("S", "adam", 10, 0.2)], "S", silentEverywhere)).toBeNull();
  });

  it("returns null for an unknown or non-audio sliver", () => {
    expect(absorbOfferFor(taus, "nope", silentEverywhere)).toBeNull();
    expect(absorbOfferFor([{ id: "T" } as unknown as Tau, ...taus], "T", silentEverywhere)).toBeNull();
  });

  it("gives back RENDERED duration, converting through the neighbour's speed", () => {
    // Sliver plays at 2× → 0.2s of source is 0.1s of comp. The neighbour plays at 1×, so it
    // must grow 0.1s of source to return 0.1s of comp. Mixing the two clocks here would
    // leave the composition the wrong length, which is the whole thing absorb exists to avoid.
    const sped = [clip("A", "adam", 0, 10), clip("S", "adam", 10, 0.2, 2), clip("B", "don", 40, 5)];
    const o = absorbOfferFor(sped, "S", silentEverywhere);
    expect(o?.gainS).toBeCloseTo(0.1, 9);
    expect(o?.toSrcTime).toBeCloseTo(10.1, 9);
  });

  it("does not run a next-clip edge past zero", () => {
    const atZero = [clip("S", "adam", 0, 0.2), clip("B", "don", 0.05, 5)];
    const tiles = { adam: said(tile("silence", 0, 1)), don: said(tile("silence", 0, 1)) };
    expect(absorbOfferFor(atZero, "S", tiles)).toBeNull();
  });
});

it("a sliver that plays on from its neighbour is absorbed by it: the audio it leaves bounds nothing", () => {
  const taus = [clip("A", "adam", 0, 10), clip("S", "adam", 10, 0.2), clip("B", "adam", 12, 5)];
  const p = { compositions: [{ composition: { name: "C", timeline: { superTau: { taus } } } }], sequences: [] } as unknown as ResolvedProject;
  const absorb = (toSrcTime: number) => buildAbsorbSliverEdits(p, { op: "absorb", comp: "C", sliverTauId: "S", tauId: "A", edge: "end", toSrcTime: asRef(toSrcTime) });
  expect(absorb(10.2)).toMatchObject([{ tauId: "A", newTaus: [{ offset: 0, duration: 10.2 }] }, { tauId: "S", newTaus: [] }]);
  expect(() => absorb(12.5)).toThrow(/overlap the next clip/);
});
