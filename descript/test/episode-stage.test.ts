import { describe, it, expect } from "vitest";
import { compositionStage, type StageCommit } from "../lib/episode/stage.js";
import { formatCommitNote, parseCommitNote } from "../lib/commit-note.js";
import { annotateTouched, holdsEveryCommit, type LogCommit } from "../lib/transport/history.js";

/** A commit of ours: its ops, and what it changed. `on` = compositions changed inside,
 *  `whole` = made or removed whole, `sections` defaults to "compositions" when any is named. */
const c = (ops: string[] | null, t: { on?: string[]; whole?: string[]; sections?: string[] } = {}, extra: Partial<StageCommit> = {}): StageCommit => ({
  edit: ops ? { message: formatCommitNote({ ops }) } : {},
  server: { main: true },
  touched: { comps: [...(t.on ?? []), ...(t.whole ?? [])], whole: t.whole ?? [], sections: t.sections ?? (t.on || t.whole ? ["compositions"] : ["sequenceScenes"]) },
  ...extra,
});
const build = (comp: string) => c(["build"], { whole: [comp] });
const log = (...cs: StageCommit[]) => ({ commits: cs.map((x, i) => ({ ...x, server: { ...x.server, index: i } })), partial: false });

describe("commit notes", () => {
  it("say the tool and the operation, and nothing of the user's", () => {
    expect(formatCommitNote({ ops: ["build"] })).toBe("studio: build");
    expect(formatCommitNote({ ops: ["silence", "remove-fillers"] })).toBe("studio: silence,remove-fillers");
    // FST's parameter (speaker names) is dropped; so is anything that is not a plain word
    expect(formatCommitNote({ ops: ["fst:spread:adam bell→don"] })).toBe("studio: fst:spread");
    expect(formatCommitNote({ ops: ["revert:edit-comp remove"] })).toBe("studio: revert:edit-comp_remove");
    expect(parseCommitNote("studio: silence,remove-fillers")?.ops).toEqual(["silence", "remove-fillers"]);
    // a note from the day they carried a composition name still reads
    expect(parseCommitNote('studio: build comp="draft 6"')?.ops).toEqual(["build"]);
    expect(parseCommitNote("In-place edit via CLI")).toBeNull();
    expect(parseCommitNote(undefined)).toBeNull();
  });
});

describe("compositionStage: read from the commit log", () => {
  it("build, then repeatable passes and sequence edits: rebuildable, passes listed once", () => {
    const s = compositionStage(log(build("a"), c(["silence"], { on: ["a"] }), c(["spread-crosstalk"]), c(["fst:spread"], { on: ["a"] }), c(["silence", "remove-fillers"], { on: ["a"] })), "a");
    expect(s).toMatchObject({ state: "rebuildable", rerun: ["silence", "remove-fillers"] });
  });
  it("a mute of fillers is on the sequence, so a rebuild keeps it: made from the rows, or by a command there no longer is", () => {
    expect(compositionStage(log(build("a"), c(["fst:redact"], { on: ["a"] }), c(["silence-fillers"], { on: ["a"] })), "a")).toMatchObject({ state: "rebuildable", rerun: [] });
  });
  it("a hand edit after the build freezes it and is named", () => {
    const s = compositionStage(log(build("a"), c(["silence"], { on: ["a"] }), c(["fst:trim"], { on: ["a"] }), c(["edit-comp"], { on: ["a"] })), "a");
    expect(s.state === "frozen" && s.blocking.map((b) => b.what)).toEqual(["an FST edit (trim)", "`edit-comp`"]);
  });
  it("applying the draft does not freeze; a hand edit before it still does", () => {
    expect(compositionStage(log(build("a"), c(["silence"], { on: ["a"] }), c(["apply"], { on: ["a"] })), "a")).toMatchObject({ state: "rebuildable", rerun: ["silence"] });
    expect(compositionStage(log(build("a"), c(["edit-comp"], { on: ["a"] }), c(["apply"], { on: ["a"] })), "a").state).toBe("frozen");
  });
  it("a new build clears what came before it", () => {
    expect(compositionStage(log(build("a"), c(["fst:cut"], { on: ["a"] }), build("a"), c(["silence"], { on: ["a"] })), "a")).toMatchObject({ state: "rebuildable", rerun: ["silence"] });
  });
  it("what a commit changed decides whose it is: another composition's edits, whoever made them, do not count", () => {
    const appOnB = c(null, { on: ["b"] }, { edit: { actionType: "EDITOR/deleteRange", message: "delete" } });
    expect(compositionStage(log(build("a"), c(["edit-comp"], { on: ["b"] }), c(["fst:cut"], { on: ["b"] }), appOnB, build("b")), "a").state).toBe("rebuildable");
    expect(compositionStage(log(build("b")), "a").state).toBe("unknown");
  });
  it("an app edit to this composition, an unlabelled commit on it and an unknown command on it all freeze", () => {
    const app = c(null, { on: ["a"] }, { edit: { actionType: "EDITOR/deleteRange", message: "delete" } });
    const old = c(null, { on: ["a"] }, { edit: { message: "In-place edit via CLI" } });
    const s = compositionStage(log(build("a"), app, old, c(["some-new-command"], { on: ["a"] })), "a");
    expect(s.state === "frozen" && s.blocking.map((b) => b.what)).toEqual(["an edit in the Descript app (delete)", 'a commit these tools did not make ("In-place edit via CLI")', "`some-new-command`"]);
  });
  it("a command the stage has never heard of that left this composition alone is nothing to it", () => {
    expect(compositionStage(log(build("a"), c(["some-new-command"]), c(["some-new-command"], { on: ["b"] })), "a").state).toBe("rebuildable");
  });
  it("a copy made under the name, or the name deleted, is not the composition that was built", () => {
    expect(compositionStage(log(build("a"), c(["copy-composition"], { whole: ["a"] })), "a").state).toBe("unknown");
    expect(compositionStage(log(build("a"), c(null, { whole: ["a"] }, { edit: { actionType: "EDITOR/x", message: "duplicate composition" } })), "a").state).toBe("unknown");
    expect(compositionStage(log(build("a"), c(["delete-composition"], { whole: ["a"] }), build("a")), "a").state).toBe("rebuildable");
    expect(compositionStage(log(build("a"), c(["delete-composition"], { whole: ["b"] })), "a").state).toBe("rebuildable");
  });
  it("flipping the project to video changes every composition and keeps them rebuildable", () => {
    expect(compositionStage(log(build("a"), c(["set-video"], { on: ["a", "b"] })), "a").state).toBe("rebuildable");
  });
  it("a layer change that names no composition: ours to run again is fine, anyone else's freezes", () => {
    expect(compositionStage(log(build("a"), c(["beds"], { sections: ["pinScenes"] })), "a").state).toBe("rebuildable");
    expect(compositionStage(log(build("a"), c(null, { sections: ["pinScenes"] }, { edit: { actionType: "EDITOR/x" } })), "a").state).toBe("frozen");
  });
  it("another composition made or removed together with its own layers is nothing to this one", () => {
    for (const op of ["build", "copy-composition", "delete-composition"]) {
      expect(compositionStage(log(build("a"), c([op], { whole: ["b"], sections: ["compositions", "pinScenes"] })), "a").state, op).toBe("rebuildable");
    }
  });
  it("an incomplete log, or one that was not replayed, is never read as rebuildable", () => {
    expect(compositionStage({ ...log(build("a")), partial: true }, "a").state).toBe("unknown");
    expect(compositionStage({ commits: [{ edit: { message: "studio: build" }, server: { main: true } }], partial: false }, "a").state).toBe("unknown");
  });
  it("commits that never reached main are ignored", () => {
    const orphan: StageCommit = { edit: { actionType: "EDITOR/x" }, server: { index: 9, main: false } };
    expect(compositionStage({ commits: [...log(build("a")).commits, orphan], partial: false }, "a").state).toBe("rebuildable");
  });
});

describe("annotateTouched: which compositions each commit changed, from its delta", () => {
  // deltas as the log carries them: a JSON delta (jsondiffpatch) behind the format tag decodeDelta reads
  const enc = (delta: unknown) => `jdp1:${JSON.stringify(delta)}`;
  const chain = (...deltas: unknown[]): LogCommit[] => deltas.map((d, i) => ({ graph: { ref: `r${i}`, baseRef: i ? `r${i - 1}` : undefined, delta: enc(d) }, server: { main: true, index: i } }));
  const A = { id: "ia", name: "a", taus: [1] }, B = { id: "ib", name: "b", taus: [1] }, C = { id: "ic", name: "c", taus: [] as number[] };
  const doc0 = { compositions: [A, B, C], sequenceScenes: [{ x: 1 }] };

  it("changed inside, added whole, and a track edit that touches none", () => {
    const commits = chain(
      [doc0], // the whole document
      { compositions: { 0: { taus: { 0: [1, 2] } }, _t: "a" } }, // a changed inside
      { compositions: { 3: [{ id: "id", name: "d", taus: [] }], _t: "a" } }, // d added
      { sequenceScenes: { 0: { x: [1, 2] }, _t: "a" } }, // a track
    );
    expect(annotateTouched(commits)).toBe(true);
    const t = commits.map((x) => x.touched!);
    expect(t[0]).toMatchObject({ comps: ["a", "b", "c"], whole: ["a", "b", "c"] });
    expect(t[1]).toMatchObject({ comps: ["a"], whole: [], sections: ["compositions"] });
    expect(t[2]).toMatchObject({ comps: ["d"], whole: ["d"] });
    expect(t[3]).toMatchObject({ comps: [], sections: ["sequenceScenes"] });
  });
  it("a composition is told by its id: removing the middle one is not a change to the one that takes its place", () => {
    // as the list is diffed place by place: place 1 "changes" from b into c, place 2 is "removed"
    const commits = chain([doc0], { compositions: { 1: { id: ["ib", "ic"], name: ["b", "c"], taus: { _0: [1, 0, 0], _t: "a" } }, _2: [C, 0, 0], _t: "a" } });
    expect(annotateTouched(commits)).toBe(true);
    expect(commits[1].touched).toMatchObject({ comps: ["b"], whole: ["b"] });
  });
  it("a rename names both", () => {
    const commits = chain([doc0], { compositions: { 1: { name: ["b", "b2"] }, _t: "a" } });
    expect(annotateTouched(commits)).toBe(true);
    expect(commits[1].touched!.comps.sort()).toEqual(["b", "b2"]);
  });
  it("a log that starts mid-history or has a gap cannot be replayed, and says so", () => {
    const mid = chain({ compositions: { 0: { taus: { 0: [1, 2] } }, _t: "a" } });
    mid[0].graph!.baseRef = "earlier";
    expect(annotateTouched(mid)).toBe(false);
    const gap = chain([doc0], { sequenceScenes: { 0: { x: [1, 2] }, _t: "a" } });
    gap[1].graph!.baseRef = "elsewhere";
    expect(annotateTouched(gap)).toBe(false);
    expect(gap[0].touched).toBeUndefined();
  });

  it("a log that cannot be replayed is still known to be whole when its links say so, and only then", () => {
    const whole = () => { const c = chain([doc0], {}, { sequenceScenes: { 0: { x: [1, 2] }, _t: "a" } }); c[1].graph!.delta = "no-such-format:{}"; return c; };
    expect(annotateTouched(whole())).toBe(false);
    expect(holdsEveryCommit(whole())).toBe(true);
    const orphan = { graph: { ref: "o", baseRef: "r0" }, server: { main: false } } as LogCommit;
    expect(holdsEveryCommit([...whole(), orphan])).toBe(true);
    const broken: [string, (c: LogCommit[]) => LogCommit[]][] = [
      ["empty", () => []],
      ["one missing in the middle", (c) => [c[0], c[2]]],
      ["the first missing", (c) => c.slice(1)],
      ["the first missing, and the next not saying what it builds on", (c) => { c[2].graph!.baseRef = undefined; return c.slice(2); }],
      ["a commit with no ref", (c) => { c[1].graph!.ref = undefined; c[2].graph!.baseRef = undefined; return c; }],
    ];
    for (const [what, cut] of broken) expect(holdsEveryCommit(cut(whole())), what).toBe(false);
  });
});
