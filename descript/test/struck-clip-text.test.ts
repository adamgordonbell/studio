/**
 * What a struck composition clip's text is after the sequence under it changes.
 *
 * Ignore in the Descript app strikes a clip through (`isBlocked`): it stays in the composition,
 * plays nothing, keeps its text and can be un-struck. Its text is checked by nobody while it is
 * struck (docs/document-format.md: `isBlocked` → "skipped during check"), and by everybody from
 * the moment it is not. So text left stale under a strike is drift that shows on the un-strike.
 *
 *   word reset                 writes struck clips: nothing shows on the un-strike
 *   full rebuild, track redact  skip them: un-striking gives drift, and the save is refused
 *   breaks reset               skips them, but changes no words: old separators, no drift
 */
import { describe, it, expect } from "vitest";
import { loadDoc } from "./fst-commit-fuzz-util.js";
import { shared } from "./exact-fixtures.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { computeResetWordEdits } from "../lib/sequence-words.js";
import { computeAdoptRollupEdits, computeResetBreakEdits } from "../lib/sequence-breaks.js";
import { buildTrackRedactEdit } from "../lib/fst/edits.js";
import { asSeq } from "../lib/clock-types.js";
import { validateDrift } from "../lib/validate-drift.js";
import { tauTextDriftRule } from "../lib/lint/rules/tau-text-drift.js";
import { runRule } from "../lib/lint/index.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject, Tau } from "../lib/types.js";

const compTaus = (p: ResolvedProject): Tau[] => p.compositions.flatMap((c) => c.composition.timeline.superTau.taus);
const textOf = (p: ResolvedProject, id: string) => compTaus(p).find((t) => t.id === id)!.text.string;
const bare = (s: string) => s.split(/\s+/).filter(Boolean);

const start = () => shared("struck:start", () => applyEdits(resolveProject(loadDoc()), []), (p) => [p.doc]);

/** The project with one composition clip's flag and text set. */
function withClip(p: ResolvedProject, id: string, isBlocked: boolean, text?: string): ResolvedProject {
  const doc = structuredClone(p.doc);
  const tau = doc.compositions!.flatMap((c) => c.timeline.superTau.taus).find((t) => t.id === id)!;
  tau.isBlocked = isBlocked;
  if (text !== undefined) tau.text.string = text;
  return resolveProject(doc);
}

/** The two drift checks' findings on one clip. */
const drift = (p: ResolvedProject, id: string) => ({
  lint: runRule(tauTextDriftRule, p.doc).filter((i) => i.data.tauId === id).length,
  validateDrift: validateDrift(p).filter((e) => e.includes(` tau ${id.substring(0, 8)}:`)).length,
});

/** ProjectStore's own save gate, for `edited` saved over `loaded`: its refusals naming the clip. */
function gate(loaded: ResolvedProject, edited: ResolvedProject, id: string): string[] {
  const store = new ProjectStore("no-network");
  (store as unknown as { snapshots: Map<string, unknown> }).snapshots.set("p", { originalDoc: loaded.doc });
  return store.gate("p", edited).filter((e) => e.includes(id.substring(0, 8)));
}

/** The first composition clip whose text `edits` changes when it is not struck: by its words, or
 *  (`words: false`) by its separators only. */
function clipChangedBy(edits: Edit[], words = true): string {
  const p0 = start();
  const p1 = applyEdits(p0, edits);
  const hit = compTaus(p0).find((t) => {
    if (!t.audioSegment?.mediaRefId || t.isBlocked) return false;
    const to = textOf(p1, t.id);
    return to !== t.text.string && (JSON.stringify(bare(to)) !== JSON.stringify(bare(t.text.string))) === words;
  });
  expect(hit, "a clip the operation changes").toBeDefined();
  return hit!.id;
}

/** Strike the clip, run the operation, un-strike it. */
function strikeRunUnstrike(edits: Edit[], id: string) {
  const struck = withClip(start(), id, true);
  const after = applyEdits(struck, edits);
  return { struck, after, unstruck: withClip(after, id, false) };
}

const rebuild = () => computeAdoptRollupEdits(start()).edits;

/** One word of a track silenced under a composition clip: the everyday edit that rebuilds. */
function redact(): Edit[] {
  const p0 = start();
  const cited = compTaus(p0).filter((t) => t.audioSegment?.mediaRefId === p0.sequences[0].mediaRef.id && !t.isBlocked);
  const a = cited.sort((x, y) => y.audioSegment!.duration - x.audioSegment!.duration)[0].audioSegment!;
  for (const w of p0.sequences[0].formattedWords.filter((x) => x.startTime > a.offset + 1 && x.endTime < a.offset + a.duration - 1 && x.endTime - x.startTime > 0.2)) {
    const track = p0.sequences[0].tracks.find((t) => t.formattedWords.some((x) => x.speaker?.speakerId === w.speaker?.speakerId))!;
    try {
      return buildTrackRedactEdit(p0, { op: "redact", trackMediaRefId: track.mediaRef.id, s0: asSeq(w.startTime), s1: asSeq(w.endTime), seqCoord: true });
    } catch { /* the word crosses a silence on this track: the next one */ }
  }
  throw new Error("no word to redact");
}

describe.each([["full rebuild", rebuild], ["track redact", redact]] as const)("%s over a struck clip", (name, edits) => {
  const run = () =>
    shared(
      `struck:${name}`,
      () => {
        const e = edits();
        const id = clipChangedBy(e);
        return { id, ...strikeRunUnstrike(e, id) };
      },
      (r) => [r.struck.doc, r.after.doc, r.unstruck.doc],
    );

  it("today: the struck clip keeps its old text, which nothing reports", () => {
    const { id, struck, after } = run();
    expect(drift(start(), id)).toEqual({ lint: 0, validateDrift: 0 }); // nor before the strike
    expect(textOf(after, id)).toBe(textOf(struck, id));
    expect(drift(after, id)).toEqual({ lint: 0, validateDrift: 0 });
    expect(gate(struck, after, id)).toEqual([]);
  });

  it("today: un-striking it is drift, and the save gate refuses it", () => {
    const { id, after, unstruck } = run();
    expect(drift(unstruck, id)).toEqual({ lint: 1, validateDrift: 1 });
    expect(gate(after, unstruck, id)).toEqual([expect.stringMatching(/^tau-text-drift: /)]);
  });

  // Not fixed: the rebuild (writeSequenceAlignment) skips a struck clip. Awaiting the owner.
  it.fails("a struck clip can be un-struck afterwards without drift", () => {
    const { id, unstruck } = run();
    expect(drift(unstruck, id)).toEqual({ lint: 0, validateDrift: 0 });
  });
});

describe("breaks reset over a struck clip", () => {
  it("keeps the clip's old separators, and un-striking it is no drift: no word changed", () => {
    const edits = computeResetBreakEdits(start()).edits;
    const id = clipChangedBy(edits, false);
    const { struck, after, unstruck } = strikeRunUnstrike(edits, id);
    expect(textOf(after, id)).toBe(textOf(struck, id));
    expect(textOf(applyEdits(start(), edits), id)).not.toBe(textOf(after, id));
    expect(drift(unstruck, id)).toEqual({ lint: 0, validateDrift: 0 });
    expect(gate(after, unstruck, id)).toEqual([]);
  });
});

describe("word reset over a struck clip", () => {
  it("writes the clip, so un-striking it is no drift", () => {
    const p0 = start();
    const id = computeResetWordEdits(p0).edits[0].comps![0].tauId;
    const struck = withClip(p0, id, true);
    const after = applyEdits(struck, computeResetWordEdits(struck).edits);
    const unstruck = withClip(after, id, false);
    expect(textOf(after, id)).not.toBe(textOf(struck, id));
    expect(drift(unstruck, id)).toEqual({ lint: 0, validateDrift: 0 });
    expect(gate(after, unstruck, id)).toEqual([]);
  });
});

describe("the drift checks and the save gate on a struck clip whose text disagrees", () => {
  it("all skip it while struck, and all report it un-struck", () => {
    const p0 = start();
    const id = compTaus(p0).find((t) => t.audioSegment?.mediaRefId && bare(t.text.string).length > 3)!.id;
    const struck = withClip(p0, id, true, "not these words\n");
    expect(drift(struck, id)).toEqual({ lint: 0, validateDrift: 0 });
    expect(gate(p0, struck, id)).toEqual([]);
    const unstruck = withClip(struck, id, false);
    expect(drift(unstruck, id)).toEqual({ lint: 1, validateDrift: 1 });
    expect(gate(struck, unstruck, id)).toHaveLength(1);
  });
});
