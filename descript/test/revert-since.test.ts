/**
 * What the commit log says happened after a recorded edit, as `descript revert` refuses on it
 * (lib/fst/revert-since.ts): a rebuild, a build on top, a rewrite of the sequence text, and a
 * log that cannot say.
 */
import { describe, it, expect } from "vitest";
import { revertGuards } from "../lib/fst/revert-since.js";
import { formatCommitNote } from "../lib/commit-note.js";
import type { StageCommit } from "../lib/episode/stage.js";
import type { ActionEntry } from "../lib/fst/resolved.js";

const AT = "2026-10-01T10:00:00.000Z";
const LATER = "2026-10-01T11:00:00.000Z";
const commit = (op: string, whole: string[] = [], main = true): StageCommit => ({ edit: { message: formatCommitNote({ ops: [op] }) }, server: { main, timestamp: LATER }, touched: { comps: whole, whole, sections: [] } });
const log = (...commits: StageCommit[]) => ({ commits, partial: false });
const onComp = { at: AT, applied: [{ comp: "draft1" }] } as unknown as ActionEntry;
const onSequence = { at: AT, applied: [] } as unknown as ActionEntry;
const none = { builtOnOk: false, pastRebuild: false };

describe("revertGuards on a whole log", () => {
  it("refuses a row whose composition was rebuilt, and a sequence row built on since", () => {
    const g = revertGuards(log(commit("build", ["draft1"])), none);
    expect(g.row(onComp)).toMatch(/"draft1" was rebuilt since/);
    expect(g.row(onSequence)).toMatch(/built on since: "draft1".*--built-on-ok/);
    expect(revertGuards(log(commit("build", ["draft1"])), { ...none, builtOnOk: true }).row(onSequence)).toBeNull();
  });

  it("refuses a run the sequence text was rewritten after, unless --past-rebuild", () => {
    const rewritten = log(commit("restore-alignment"));
    expect(revertGuards(rewritten, none).run(AT).refused?.why).toMatch(/rewritten since \(`restore-alignment`/);
    const past = revertGuards(rewritten, { ...none, pastRebuild: true }).run(AT);
    expect(past.refused).toBeUndefined();
    expect(past.rewrites).toHaveLength(1);
  });

  it("lets everything through when nothing happened since, an orphaned branch included", () => {
    const g = revertGuards(log(commit("silence"), commit("build", ["draft1"], false)), none);
    expect(g.run(AT)).toEqual({ rewrites: [] });
    expect(g.row(onComp)).toBeNull();
    expect(g.row(onSequence)).toBeNull();
  });
});

describe("revertGuards on a partial log: nothing in it is not nothing since", () => {
  // the build and the rewrite are past the point the log broke off
  const partial = { commits: [commit("silence")], partial: true };

  it("refuses the run, and says the log is why", () => {
    const { refused } = revertGuards(partial, none).run(AT);
    expect(refused?.why).toMatch(/commit log came back incomplete.*--past-rebuild/);
  });

  it("refuses rows on a composition and on the sequence", () => {
    expect(revertGuards(partial, none).row(onComp)).toMatch(/cannot be told/);
    expect(revertGuards(partial, none).row(onSequence)).toMatch(/cannot be told.*--built-on-ok/);
  });

  it("goes on when both flags are given, with no rewrite claimed", () => {
    const g = revertGuards(partial, { builtOnOk: true, pastRebuild: true });
    expect(g.run(AT)).toEqual({ rewrites: [] });
    expect(g.row(onComp)).toBeNull();
    expect(g.row(onSequence)).toBeNull();
  });

  it("still names what the log does show, and no flag undoes a row on clips known to be gone", () => {
    const known = { commits: [commit("build", ["draft1"]), commit("restore-alignment")], partial: true };
    expect(revertGuards(known, none).run(AT).refused?.why).toMatch(/`restore-alignment`/);
    expect(revertGuards(known, { builtOnOk: true, pastRebuild: true }).row(onComp)).toMatch(/was rebuilt since/);
  });
});
