/**
 * clip-piece.test.ts — what a piece of a clip keeps of the clip (lib/clip-piece.ts).
 */
import { describe, it, expect } from "vitest";
import { storedBreaks, shared } from "./exact-fixtures.js";
import { asRef } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildFillerCutEdit } from "../lib/fst/edits.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject, Tau } from "../lib/types.js";

const COMP = storedBreaks().p0.compositions[0].composition.name!;
const compTaus = (p: ResolvedProject): Tau[] => p.compositions[0].taus;

/** The fixture with one clip of the composition changed by `change`: the longest one that has
 *  room before it in the recording to be trimmed outward. */
const withClip = (key: string, change: (t: Tau) => void) =>
  shared(
    key,
    () => {
      const doc = structuredClone(storedBreaks().p0.doc);
      const taus = doc.compositions!.find((c) => c.name === COMP)!.timeline.superTau.taus;
      const roomy = taus.filter((t, i) => {
        const a = t.audioSegment;
        const p = taus[i - 1]?.audioSegment;
        return a?.mediaRefId && p?.mediaRefId === a.mediaRefId && a.offset - (p.offset + p.duration) > 0.5;
      });
      const clip = roomy.sort((x, y) => y.audioSegment!.duration - x.audioSegment!.duration)[0];
      change(clip);
      return { p0: resolveProject(doc), id: clip.id };
    },
    (x) => [x.p0.doc],
  );

interface Clip { p0: ResolvedProject; id: string; tau: Tau; index: number; lo: number; hi: number }
function clipOf({ p0, id }: { p0: ResolvedProject; id: string }): Clip {
  const taus = compTaus(p0);
  const index = taus.findIndex((t) => t.id === id);
  const a = taus[index].audioSegment!;
  return { p0, id, tau: taus[index], index, lo: a.offset, hi: a.offset + a.duration };
}

/** The clip's pieces after `edits`. */
function piecesAfter(c: Clip, edits: Edit[]): Tau[] {
  const after = compTaus(applyEdits(c.p0, edits));
  const n = after.length - compTaus(c.p0).length + 1;
  return after.slice(c.index, c.index + n);
}

describe("a piece of a muted clip keeps the clip's own text", () => {
  it.each([false, true])("muted: %s", (isBlocked) => {
    const c = clipOf(withClip(`own-text-${isBlocked}`, (t) => {
      t.isBlocked = isBlocked;
      t.text.string = t.text.string.trimEnd().replace(/ /g, ", ") + "\n"; // punctuation the sequence does not have
    }));
    const edits = buildFillerCutEdit(c.p0, { op: "cut", comp: COMP, tauId: c.id, s0: asRef(c.lo + 1), s1: asRef(c.lo + 1.5) });
    for (const p of piecesAfter(c, edits)) expect(p.text.string.trim().split(" ").slice(0, -1).filter((w) => !/,$/.test(w))).toEqual([]);
  });
});
