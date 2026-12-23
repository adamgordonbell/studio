/**
 * What a struck composition clip's text is after the sequence under it changes.
 *
 * Ignore in the Descript app strikes a clip through (`isBlocked`): it stays in the composition,
 * plays nothing, keeps its text and can be un-struck. The app's text check does not look at the
 * strike at all (docs/document-format.md, "What the app checks"), and neither do our drift checks
 * (lib/checked-clips.ts) or the save gate. So every operation that writes clip text writes a struck
 * clip exactly as it would write the same clip live: full rebuild, track redact, breaks reset,
 * word reset. The rebuild and the breaks reset used to skip it, and un-striking gave drift.
 */
import { describe, it, expect } from "vitest";
import { sliceEdit, WHOLE } from "./ui-edit-slice.js";
import { shared, comps, cliUndo, editorUndo, uiEdit } from "./exact-fixtures.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { computeResetWordEdits } from "../lib/sequence-words.js";
import { computeAdoptRollupEdits, computeResetBreakEdits } from "../lib/sequence-breaks.js";
import { buildTrackRedactEdit } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { asSeq } from "../lib/clock-types.js";
import { validateDrift } from "../lib/validate-drift.js";
import { tauTextDriftRule } from "../lib/lint/rules/tau-text-drift.js";
import { runRule } from "../lib/lint/index.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject, Tau } from "../lib/types.js";
import { trackById } from "../lib/id-types.js";

const compTaus = (p: ResolvedProject): Tau[] => p.compositions.flatMap((c) => c.composition.timeline.superTau.taus);
const textOf = (p: ResolvedProject, id: string) => compTaus(p).find((t) => t.id === id)!.text.string;
const bare = (s: string) => s.split(/\s+/).filter(Boolean);

const start = (whole = false) => shared(`struck:start:${whole}`, () => applyEdits(whole ? uiEdit() : sliceEdit(), []), (p) => [p.doc]);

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
function clipChangedBy(edits: Edit[], words = true, p0 = start()): string {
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
function strikeRunUnstrike(edits: Edit[], id: string, p0 = start()) {
  const struck = withClip(p0, id, true);
  const after = applyEdits(struck, edits);
  return { struck, after, unstruck: withClip(after, id, false) };
}

const rebuild = (p0 = start()) => computeAdoptRollupEdits(p0).edits;

/** One word of a track silenced under a composition clip: the everyday edit that rebuilds. */
function redact(p0 = start()): Edit[] {
  const cited = compTaus(p0).filter((t) => t.audioSegment?.mediaRefId === p0.sequences[0].mediaRef.id && !t.isBlocked);
  const a = cited.sort((x, y) => y.audioSegment!.duration - x.audioSegment!.duration)[0].audioSegment!;
  for (const w of p0.sequences[0].formattedWords.filter((x) => x.startTime > a.offset + 1 && x.endTime < a.offset + a.duration - 1 && x.endTime - x.startTime > 0.2)) {
    const track = p0.sequences[0].tracks.find((t) => t.formattedWords.some((x) => x.speaker?.speakerId === w.speaker?.speakerId))!;
    try {
      return buildTrackRedactEdit(p0, { op: "redact", clock: "seq", track: trackById(track.mediaRef.id), s0: asSeq(w.startTime), s1: asSeq(w.endTime) });
    } catch { /* the word crosses a silence on this track: the next one */ }
  }
  throw new Error("no word to redact");
}

// on the slice, and in the exact tier on the whole episode too
describe.each([["full rebuild", false], ["track redact", false], ...(WHOLE ? [["full rebuild", true], ["track redact", true]] as const : [])] as const)("%s over a struck clip (whole episode: %o)", (name, whole) => {
  const edits = name === "full rebuild" ? rebuild : redact;
  const run = () =>
    shared(
      `struck:${name}:${whole}`,
      () => {
        const e = edits(start(whole));
        const id = clipChangedBy(e, true, start(whole));
        return { id, edits: e, ...strikeRunUnstrike(e, id, start(whole)) };
      },
      (r) => [r.struck.doc, r.after.doc, r.unstruck.doc],
    );

  it("writes the struck clip the text it would have live, and leaves it struck", () => {
    const { id, struck, after, edits } = run();
    expect(textOf(after, id)).toBe(textOf(applyEdits(start(whole), edits), id));
    expect(textOf(after, id)).not.toBe(textOf(struck, id));
    expect(compTaus(after).find((t) => t.id === id)!.isBlocked).toBe(true);
  });

  it("a struck clip can be un-struck afterwards without drift, and the save gate passes", () => {
    const { id, after, unstruck } = run();
    expect(drift(unstruck, id)).toEqual({ lint: 0, validateDrift: 0 });
    expect(gate(after, unstruck, id)).toEqual([]);
  });
});

describe("undoing a track redact under a struck clip", () => {
  /** The clip struck, with one word's case its own (a correction made in the composition). */
  const scene = () => {
    const edits = redact();
    const id = clipChangedBy(edits);
    const text = textOf(start(), id);
    const own = text.replace(/[a-z]{4,}/, (w) => w.toUpperCase());
    expect(own).not.toBe(text);
    const p0 = withClip(start(), id, true, own);
    const log = manualEntriesForEdits(p0, edits, { op: "redact" });
    return { p0, p1: applyEdits(p0, edits), id, own, log };
  };

  it("gives the clip back its own text, by both undo paths", async () => {
    const { p0, p1, id, own, log } = scene();
    expect(textOf(p1, id)).not.toBe(own);
    for (const back of [cliUndo(p1, log).project, await editorUndo(p1, log)]) {
      expect(textOf(back, id)).toBe(own);
      expect(comps(back)).toEqual(comps(p0));
    }
  });
});

describe("breaks reset over a struck clip", () => {
  const scene = () => {
    const edits = computeResetBreakEdits(start()).edits;
    const id = clipChangedBy(edits, false);
    return { edits, id, ...strikeRunUnstrike(edits, id) };
  };

  it("writes the clip the separators it would have live, and un-striking it is no drift", () => {
    const { edits, id, struck, after, unstruck } = scene();
    expect(textOf(after, id)).toBe(textOf(applyEdits(start(), edits), id));
    expect(textOf(after, id)).not.toBe(textOf(struck, id));
    expect(drift(unstruck, id)).toEqual({ lint: 0, validateDrift: 0 });
    expect(gate(after, unstruck, id)).toEqual([]);
  });

  it("its undo puts every clip back", () => {
    const { edits, struck, after } = scene();
    const back = cliUndo(after, manualEntriesForEdits(struck, edits, { op: "reset-sequence-breaks" })).project;
    expect(comps(back)).toEqual(comps(struck));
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

describe("a struck clip whose text disagrees", () => {
  it("is refused by the save gate and reported by the drift checks, as the app would; un-striking it changes neither", () => {
    const p0 = start();
    const id = compTaus(p0).find((t) => t.audioSegment?.mediaRefId && bare(t.text.string).length > 3)!.id;
    const struck = withClip(p0, id, true, "not these words\n");
    expect(drift(struck, id)).toEqual({ lint: 1, validateDrift: 1 });
    expect(gate(p0, struck, id)).toEqual([expect.stringContaining("tau-text-drift: ")]);
    const unstruck = withClip(struck, id, false);
    expect(drift(unstruck, id)).toEqual({ lint: 1, validateDrift: 1 });
    expect(gate(struck, unstruck, id)).toEqual([]);
  });
});
