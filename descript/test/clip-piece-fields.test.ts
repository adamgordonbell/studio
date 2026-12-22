/**
 * What a piece of a clip does NOT keep of the clip, as it is today (lib/clip-piece.ts).
 *
 * The clip's audio fades, its `channels` flag and `ignoreAlignment` are dropped from every piece,
 * and its volume keyframes are carried over with the offsets they had, wherever the piece starts.
 * These are not decided to be right. What the app does to them when it splits or trims a clip is
 * not recorded in docs/ (what is: its renderer, not its editor, takes the fade off a cut side,
 * docs/wav-export.md), and whether a keyframe offset counts from the clip's start or from the
 * recording's was only ever captured on a clip starting at 0, where the two are the same
 * (test/fixtures/music-layer). Change these tests with the evidence.
 */
import { describe, it, expect } from "vitest";
import { shared } from "./exact-fixtures.js";
import { COMP, freshProject } from "./fst-commit-fuzz-util.js";
import { asRef } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildCompTrimEdit, buildFillerCutEdit } from "../lib/fst/edits.js";
import type { Edit } from "../lib/store/types.js";
import type { Effect, ResolvedProject, Tau } from "../lib/types.js";

const VOLUME: Effect = { id: "0f0f0f0f-0000-4000-8000-000000000004", type: "volume", keyframes: [{ offset: 1, value: [1] }, { offset: 3, value: [0.5] }], isDisabled: false };
const compTaus = (p: ResolvedProject): Tau[] => p.compositions.find((c) => c.composition.name === COMP)!.composition.timeline.superTau.taus;

/** The fixture with its composition's longest clip carrying all four. */
const clip = () =>
  shared(
    "clip-fields",
    () => {
      const doc = structuredClone(freshProject().doc);
      const taus = doc.compositions!.find((c) => c.name === COMP)!.timeline.superTau.taus;
      const tau = taus.filter((t) => t.audioSegment?.mediaRefId).sort((x, y) => y.audioSegment!.duration - x.audioSegment!.duration)[0];
      tau.ignoreAlignment = true;
      Object.assign(tau.audioSegment!, { channels: "audio", audioFades: { fadeInDuration: 0.5, fadeOutDuration: 0.5 }, effects: [VOLUME] });
      return { p0: resolveProject(doc), id: tau.id, lo: tau.audioSegment!.offset };
    },
    (x) => [x.p0.doc],
  );

const cut = (): Edit[] => {
  const { p0, id, lo } = clip();
  return buildFillerCutEdit(p0, { op: "cut", comp: COMP, tauId: id, s0: asRef(lo + 1), s1: asRef(lo + 1.5) });
};
const trimStart = (): Edit[] => {
  const { p0, id, lo } = clip();
  return buildCompTrimEdit(p0, { op: "trim", comp: COMP, tauId: id, edge: "start", toSrcTime: asRef(lo + 1) });
};

function pieces(edits: Edit[], n: number): Tau[] {
  const { p0, id } = clip();
  const after = compTaus(applyEdits(p0, edits));
  const i = after.findIndex((t) => t.id === id);
  return after.slice(i, i + n);
}

describe.each([["cut in two", cut, 2], ["trimmed at its start", trimStart, 1]] as const)("today: a clip %s", (_name, edits, n) => {
  it("loses its audio fades, on the edges the edit left alone too", () => {
    expect(pieces(edits(), n).map((t) => t.audioSegment!.audioFades)).toEqual(Array(n).fill(undefined));
  });

  it("loses `channels`: an audio-only clip of a video file is a video clip again", () => {
    expect(pieces(edits(), n).map((t) => t.audioSegment!.channels)).toEqual(Array(n).fill(undefined));
  });

  it("loses `ignoreAlignment`", () => {
    expect(pieces(edits(), n).map((t) => t.ignoreAlignment)).toEqual(Array(n).fill(false));
  });
});

it("today: trimming a clip's start leaves its volume keyframes' offsets as they were", () => {
  const { lo } = clip();
  const [t] = pieces(trimStart(), 1);
  expect(t.audioSegment!.offset).toBeCloseTo(lo + 1, 6);
  expect(t.audioSegment!.effects).toEqual([VOLUME]);
});
