import { playedTo } from "./tiling-fixture.js";
import { describe, it, expect } from "vitest";
import { trackLabel } from "../lib/labels";
import { tailEnd, TAIL_LEAD_IN, TAIL_MAX, type TileLabel } from "../lib/labels.js";
import { detectFillers, wordConfidence, type TrackLabeling } from "../lib/filler-detect.js";
import { inPool } from "../lib/remove-fillers-edits.js";
import { asTrackName } from "../lib/id-types";

const word = (w: string, start: number, end: number, db = 0): TileLabel => trackLabel({
  kind: "word",
  w,
  start,
  end,
  startKind: "silence",
  endKind: "silence",
  startDb: db,
  endDb: db,
});
const sil = (start: number, end: number): TileLabel => trackLabel({ kind: "silence", w: "", start, end });
const track = (name: string, labels: TileLabel[]): TrackLabeling => ({ speakerId: name, name: asTrackName(name), tiling: playedTo(0, ...labels) });

describe("tailEnd — the word-tail bound", () => {
  it("reaches the next own onset minus the lead-in", () => {
    expect(tailEnd(10.0, 10.5)).toBeCloseTo(10.5 - TAIL_LEAD_IN, 6);
  });
  it("the other track's onset bounds it the same way", () => {
    expect(tailEnd(10.0, 12.0, 10.4)).toBeCloseTo(10.4 - TAIL_LEAD_IN, 6);
  });
  it("caps at TAIL_MAX when the next onset is far", () => {
    expect(tailEnd(10.0, 20.0)).toBeCloseTo(10.0 + TAIL_MAX, 6);
  });
  it("open end (no next word anywhere) still capped", () => {
    expect(tailEnd(10.0)).toBeCloseTo(10.0 + TAIL_MAX, 6);
  });
  it("never retreats before the word end (next onset closer than the lead-in)", () => {
    expect(tailEnd(10.0, 10.05)).toBe(10.0);
  });
  it("{max:0} disables the tail", () => {
    expect(tailEnd(10.0, 10.5, Infinity, { max: 0 })).toBe(10.0);
  });
});

describe("detectFillers — cut range takes the tail", () => {
  it("cutEnd rides the trailing silence to the next own word minus the lead-in", () => {
    const t = track("adam", [
      word("so", 0.0, 0.4),
      sil(0.4, 1.0),
      word("um", 1.0, 1.4),
      sil(1.4, 2.0),
      word("anyway", 2.0, 2.5),
    ]);
    const [h] = detectFillers([t]).filter((x) => x.text === "um");
    expect(h.cutStart).toBeCloseTo(1.0, 6); // pre-gap belongs to the previous word
    expect(h.cutEnd).toBeCloseTo(2.0 - TAIL_LEAD_IN, 6);
  });
  it("the other speaker's onset bounds the tail before the own-track word does", () => {
    const adam = track("adam", [word("um", 1.0, 1.4), sil(1.4, 3.0), word("anyway", 3.0, 3.5)]);
    const don = track("don", [word("yeah", 1.8, 2.2)]);
    const [h] = detectFillers([adam, don]).filter((x) => x.text === "um");
    expect(h.cutEnd).toBeCloseTo(1.8 - TAIL_LEAD_IN, 6);
  });
  it("a filler ending the track keeps a bounded tail", () => {
    const t = track("adam", [word("thanks", 0.0, 0.5), sil(0.5, 1.0), word("um", 1.0, 1.4), sil(1.4, 9.0)]);
    const [h] = detectFillers([t]).filter((x) => x.text === "um");
    expect(h.cutEnd).toBeCloseTo(1.4 + TAIL_MAX, 6);
  });
  it("opts.tail {max:0} restores word-only cuts", () => {
    const t = track("adam", [word("um", 1.0, 1.4), sil(1.4, 2.0), word("anyway", 2.0, 2.5)]);
    const [h] = detectFillers([t], { tail: { max: 0 } }).filter((x) => x.text === "um");
    expect(h.cutEnd).toBeCloseTo(1.4, 6);
  });
});

describe("inPool — the three reviewed pools (chip-aligned)", () => {
  const mk = (text: string, category: "free" | "near" | "embedded") =>
    ({ text, category }) as unknown as import("../lib/filler-detect.js").FillerHit;
  it("auto = free pure hesitations", () => {
    expect(inPool(mk("um", "free"), "auto")).toBe(true);
    expect(inPool(mk("like", "free"), "auto")).toBe(false);
    expect(inPool(mk("um", "near"), "auto")).toBe(false);
  });
  it("seam-safe = free non-hesitations (like/right, mixed runs)", () => {
    expect(inPool(mk("like", "free"), "seam-safe")).toBe(true);
    expect(inPool(mk("like uh", "free"), "seam-safe")).toBe(true);
    expect(inPool(mk("um", "free"), "seam-safe")).toBe(false);
    expect(inPool(mk("like", "near"), "seam-safe")).toBe(false);
  });
  it("word-safe = near pure hesitations", () => {
    expect(inPool(mk("um", "near"), "word-safe")).toBe(true);
    expect(inPool(mk("like", "near"), "word-safe")).toBe(false);
    expect(inPool(mk("um", "free"), "word-safe")).toBe(false);
    expect(inPool(mk("um", "embedded"), "word-safe")).toBe(false);
  });
  it("near-word = near non-hesitations (the FST filler chip's fall-through tier)", () => {
    expect(inPool(mk("like", "near"), "near-word")).toBe(true);
    expect(inPool(mk("right", "near"), "near-word")).toBe(true);
    expect(inPool(mk("um", "near"), "near-word")).toBe(false); // that's word-safe
    expect(inPool(mk("like", "free"), "near-word")).toBe(false); // that's seam-safe
    expect(inPool(mk("like", "embedded"), "near-word")).toBe(false);
  });
  it("default = the union of the three original tiers, near-word NOT included", () => {
    expect(inPool(mk("like", "near"), "default")).toBe(false);
    expect(inPool(mk("um", "near"), "default")).toBe(true);
    expect(inPool(mk("like", "free"), "default")).toBe(true);
  });
});

describe("wordConfidence — boundary trust (calibrated on ep122 review labels)", () => {
  const stt = (arr: [string, number, number][]) => arr.map(([text, start, end]) => ({ text, start, end }));
  it("micro-tile is low even without STT", () => {
    const r = wordConfidence(1.0, 1.04, ["like"], undefined);
    expect(r.conf).toBe("low");
    expect(r.confWhy).toMatch(/too short/);
  });
  it("normal duration without STT defaults high", () => {
    expect(wordConfidence(1.0, 1.25, ["like"], undefined).conf).toBe("high");
  });
  it("one-to-one STT match with strong overlap is high", () => {
    expect(wordConfidence(1.0, 1.3, ["like"], stt([["like", 1.02, 1.28]])).conf).toBe("high");
  });
  it("no STT word under the tile = mis-anchor = low", () => {
    const r = wordConfidence(1.0, 1.3, ["like"], stt([["so", 0.2, 0.5]]));
    expect(r.conf).toBe("low");
    expect(r.confWhy).toMatch(/spans 0 STT/);
  });
  it("tile spanning two STT words = merge = low", () => {
    const r = wordConfidence(1.0, 1.5, ["like"], stt([["like", 1.0, 1.2], ["this", 1.25, 1.5]]));
    expect(r.conf).toBe("low");
    expect(r.confWhy).toMatch(/spans 2 STT/);
  });
  it("STT disagrees on the word text = low", () => {
    const r = wordConfidence(1.0, 1.3, ["like"], stt([["light", 1.02, 1.28]]));
    expect(r.conf).toBe("low");
    expect(r.confWhy).toMatch(/hears "light"/);
  });
  it("matched STT word mostly outside the tile = low", () => {
    const r = wordConfidence(1.0, 1.3, ["like"], stt([["like", 1.25, 1.8]]));
    expect(r.conf).toBe("low");
    expect(r.confWhy).toMatch(/% inside/);
  });
  it("multi-word run scales the duration floor and matches pairwise", () => {
    expect(wordConfidence(1.0, 1.5, ["you", "know"], stt([["you", 1.0, 1.2], ["know", 1.25, 1.5]])).conf).toBe("high");
    expect(wordConfidence(1.0, 1.15, ["you", "know"], undefined).conf).toBe("low"); // 0.15s for 2 words
  });
  it("detectFillers threads stt through and stamps conf on hits", () => {
    const t = track("adam", [word("so", 0.0, 0.4), sil(0.4, 1.0), word("um", 1.0, 1.4), sil(1.4, 2.0), word("anyway", 2.0, 2.5)]);
    const sttMap = new Map([[asTrackName("adam"), stt([["so", 0.0, 0.4], ["um", 1.02, 1.38], ["anyway", 2.0, 2.5]])]]);
    const [h] = detectFillers([t], { stt: sttMap }).filter((x) => x.text === "um");
    expect(h.conf).toBe("high");
    const sttBad = new Map([[asTrackName("adam"), stt([["so", 0.0, 0.4], ["anyway", 2.0, 2.5]])]]);
    const [h2] = detectFillers([t], { stt: sttBad }).filter((x) => x.text === "um");
    expect(h2.conf).toBe("low");
  });
});

describe("inPool default — the graduated union", () => {
  const mk = (text: string, category: "free" | "near" | "embedded") =>
    ({ text, category }) as unknown as import("../lib/filler-detect.js").FillerHit;
  it("takes all free plus near hesitations", () => {
    expect(inPool(mk("um", "free"), "default")).toBe(true); // auto
    expect(inPool(mk("like", "free"), "default")).toBe(true); // seam-safe
    expect(inPool(mk("um", "near"), "default")).toBe(true); // word-safe
  });
  it("still excludes near stop-words and embedded", () => {
    expect(inPool(mk("like", "near"), "default")).toBe(false); // the "filler" chip
    expect(inPool(mk("um", "embedded"), "default")).toBe(false);
  });
});
