/**
 * Which roll-up rule wrote a project's sequence text, read from its commit log
 * (lib/episode/rollup-version.ts), and the adopt step's place among the undo barriers.
 */
import { describe, it, expect } from "vitest";
import { rollupState, rollupNoteOp } from "../lib/episode/rollup-version.js";
import { formatCommitNote, parseCommitNote } from "../lib/commit-note.js";
import { ROLLUP_VERSION } from "../lib/resolve-formatted-words.js";
import { FIX_OPS, SEQUENCE_REWRITE_NOTES, rewritesStoredText } from "../lib/fst/fix-ops.js";
import { compositionStage } from "../lib/episode/stage.js";
import type { LogCommit } from "../lib/transport/history.js";
import { computeAdoptRollupEdits, sequenceBreakChanges } from "../lib/sequence-breaks.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { loadDoc } from "./fst-commit-fuzz-util.js";

const touched = (sections: string[], comps: string[] = []) => ({ comps, whole: [], sections });
const ours = (ops: string[], sections = ["sequenceScenes"], comps: string[] = []): LogCommit => ({ edit: { message: formatCommitNote({ ops }) }, server: { main: true }, touched: touched(sections, comps) });
const app = (sections: string[]): LogCommit => ({ edit: { actionType: "EDITOR/UPDATE_SCENE" }, server: { main: true }, touched: touched(sections) });
const server = (sections: string[]): LogCommit => ({ edit: { message: "merge" }, server: { main: true }, touched: touched(sections) });
const anon = (sections: string[]): LogCommit => ({ edit: {}, server: { main: true }, touched: touched(sections) });
const adopt = () => ours([rollupNoteOp(ROLLUP_VERSION)], ["sequenceScenes", "mediaLibrary", "compositions"], ["draft"]);
const log = (...cs: LogCommit[]) => ({ commits: cs.map((c, i) => ({ ...c, server: { ...c.server, index: i } })), partial: false });

describe("rollupState", () => {
  it("no adopting commit: rule 1, and anything the app did counts", () => {
    expect(rollupState(log(ours(["build"], ["compositions"]), ours(["silence"], ["compositions"])))).toEqual({ rollupVersion: 1, appTouchedTracksOrSequenceSince: "no" });
    expect(rollupState(log(app(["sequenceScenes"]), ours(["build"])))).toEqual({ rollupVersion: 1, appTouchedTracksOrSequenceSince: "yes" });
  });

  it("the latest adopting commit is the version; only what came after it counts", () => {
    const s = rollupState(log(app(["sequenceScenes"]), adopt(), ours(["remove-fillers"], ["compositions"]), app(["compositions"])));
    expect(s).toEqual({ rollupVersion: ROLLUP_VERSION, adoptedAt: 1, appTouchedTracksOrSequenceSince: "no" });
  });

  it("an app or server commit on the tracks, transcripts or media after it: yes", () => {
    for (const sec of ["sequenceScenes", "transcripts", "mediaLibrary", "*"]) {
      expect(rollupState(log(adopt(), app([sec]))).appTouchedTracksOrSequenceSince).toBe("yes");
      expect(rollupState(log(adopt(), server([sec]))).appTouchedTracksOrSequenceSince).toBe("yes");
    }
  });

  it("our own sequence edits after it do not count (they roll up under the current rule)", () => {
    expect(rollupState(log(adopt(), ours(["spread-crosstalk"]), ours(["fst:silence-range"], ["sequenceScenes", "mediaLibrary"]))).appTouchedTracksOrSequenceSince).toBe("no");
  });

  it("cannot tell: the log was not replayed, it is incomplete, or a source-less commit touched the tracks", () => {
    const notReplayed = { ...app(["sequenceScenes"]), touched: undefined };
    expect(rollupState(log(adopt(), notReplayed)).appTouchedTracksOrSequenceSince).toBe("unknown");
    expect(rollupState({ ...log(adopt()), partial: true }).appTouchedTracksOrSequenceSince).toBe("unknown");
    expect(rollupState(log(adopt(), anon(["sequenceScenes"]))).appTouchedTracksOrSequenceSince).toBe("unknown");
    // but "yes" wins over a source-less commit
    expect(rollupState(log(adopt(), anon(["sequenceScenes"]), app(["sequenceScenes"]))).appTouchedTracksOrSequenceSince).toBe("yes");
  });

  it("an off-main commit is not history", () => {
    const stray = { ...app(["sequenceScenes"]), server: { main: false } };
    expect(rollupState(log(adopt(), stray)).appTouchedTracksOrSequenceSince).toBe("no");
  });
});

describe("the adopt step's note", () => {
  it("is `rollup-<version>`, written and read back by the commit-note vocabulary", () => {
    expect(ROLLUP_VERSION).toBe(3);
    expect(formatCommitNote({ ops: [rollupNoteOp(ROLLUP_VERSION)] })).toBe("studio: rollup-3");
    expect(parseCommitNote("studio: rollup-3")?.ops).toEqual(["rollup-3"]);
  });

  it("is an undo barrier, and adopt-rollup's row says it rewrites stored text", () => {
    expect(SEQUENCE_REWRITE_NOTES).toContain(rollupNoteOp(ROLLUP_VERSION));
    const row = FIX_OPS.find((o) => o.name === "adopt-rollup")!;
    expect(row).toMatchObject({ source: "edit", rebuild: "full", auto: false, undoExact: "none" });
    expect(rewritesStoredText(row)).toBe(true);
  });

  it("leaves a composition rebuildable: it only re-cites the composition's text", () => {
    const build = ours(["build"], ["compositions"], ["draft"]);
    build.touched!.whole = ["draft"];
    expect(compositionStage(log(build, adopt()), "draft")).toMatchObject({ state: "rebuildable" });
  });
});

describe("adopt-rollup on the app-written fixture", () => {
  it("before: the stored text is the app's; after: it is ours, words and separators", () => {
    const p0 = applyEdits(resolveProject(loadDoc()), []);
    const { edits, stats } = computeAdoptRollupEdits(p0);
    expect(stats).toMatchObject({ version: 3, separators: 19, words: { onlyStored: 0, onlyOurs: 100, places: 86 } });
    const p1 = applyEdits(p0, edits);
    const after = sequenceBreakChanges(p1.sequences[0]);
    expect({ separators: after.changes.length, words: after.words }).toEqual({ separators: 0, words: { onlyStored: 0, onlyOurs: 0, places: 0 } });
  }, 120_000);
});
