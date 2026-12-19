/**
 * Splitting a track clip whose text does not pair carves each piece from the clip's words
 * (carveMediaText's drift fallback). Only the piece that ends where the clip ended ends its
 * paragraph: a "\n" forced onto a mid-clip piece became a mid-sentence paragraph break, and
 * re-joining the pieces (rejoinRestoredEdits, texts end to end) kept it for good.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { rejoinRestoredEdits } from "../lib/fst/revert.js";
import type { ResolvedProject, Tau } from "../lib/types.js";
import { asRef } from "../lib/clock-types.js";

async function driftedClip(): Promise<{ p: ResolvedProject; tau: Tau; splitAt: number }> {
  const zip = await JSZip.loadAsync(readFileSync(join(__dirname, "fixtures/120/120-sequence-small.debackup")));
  const doc = JSON.parse(await zip.file("document.json")!.async("string"));
  const p0 = resolveProject(doc);
  const tr = p0.tracks[0];
  // The clip opening "Oh, oh. It's probably a story that doesn't make any sense, um, these days…":
  // no paragraph break after "sense".
  const tau = tr.scene.timeline.superTau.taus.find((t) => t.audioSegment?.mediaRefId && t.text.string.startsWith("Oh, oh. It's probably"))!;
  const a = tau.audioSegment!;
  const words = tr.alignment.filter((w) => w.startTime >= a.offset && w.endTime <= a.offset + a.duration);
  expect(words[10].word).toBe("sense");
  tau.text.string = "Drifted words only.\n"; // no longer pairs with the clip's words
  return { p: resolveProject(p0.doc), tau, splitAt: words[10].endTime };
}

const inSpan = (p: ResolvedProject, off: number, end: number) =>
  p.tracks[0].scene.timeline.superTau.taus.filter((t) => t.audioSegment && t.audioSegment.offset >= off - 1e-9 && t.audioSegment.offset < end - 1e-9);

describe("splitting a drifted clip, then re-joining it", () => {
  it("adds no paragraph break where the clip was split", async () => {
    const { p, tau, splitAt } = await driftedClip();
    const a = tau.audioSegment!;
    const ref = a.mediaRefId!;
    const end = a.offset + a.duration;

    const whole = applyEdits(resolveProject(JSON.parse(JSON.stringify(p.doc))), [
      { type: "replaceTau", tauId: tau.id, newTaus: [{ mediaRefId: ref, offset: a.offset, duration: a.duration }] },
    ]);
    const unsplit = inSpan(whole, a.offset, end)[0].text.string;

    const split = applyEdits(p, [{ type: "replaceTau", tauId: tau.id, newTaus: [
      { mediaRefId: ref, offset: a.offset, duration: splitAt - a.offset },
      { mediaRefId: ref, offset: splitAt, duration: end - splitAt },
    ] }]);
    const pieces = inSpan(split, a.offset, end).map((t) => t.text.string);
    expect(pieces).toHaveLength(2);
    expect(pieces[0].endsWith("\n")).toBe(false);
    expect(pieces[1].endsWith("\n")).toBe(true);

    const joined = applyEdits(split, rejoinRestoredEdits(split, [{ refId: ref, bands: [[asRef(a.offset), asRef(end)]] }]));
    const texts = inSpan(joined, a.offset, end).map((t) => t.text.string);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toBe(unsplit);
    expect(texts[0]).toContain("make any sense um these days");
  });
});
