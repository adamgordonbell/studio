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

describe("revertGuards on a whole log that could not be replayed", () => {
  const unread = (...commits: StageCommit[]) => log(...commits.map(({ touched: _, ...c }) => c));
  const both = [onComp, onSequence];

  it("answers as the replayed log does when nothing was built since: the messages say all of it", () => {
    for (const commits of [[], [commit("silence")], [commit("restore-alignment")], [commit("build", ["draft1"], false)]]) {
      const [seen, blind] = [log(...commits), unread(...commits)].map((l) => revertGuards(l, none));
      expect(blind.run(AT)).toEqual(seen.run(AT));
      for (const r of both) expect(blind.row(r)).toBe(seen.row(r));
    }
  });

  it("never lets through a row the replayed log refuses: a build since may be of any composition", () => {
    for (const flags of [none, { ...none, builtOnOk: true }, { ...none, pastRebuild: true }]) {
      const [seen, blind] = [log(commit("build", ["draft1"])), unread(commit("build", ["draft1"]))].map((l) => revertGuards(l, flags));
      for (const r of both) if (seen.row(r) && !(r === onComp && flags.pastRebuild)) expect(blind.row(r)).toMatch(/built since.*could not be replayed/);
    }
    expect(revertGuards(unread(commit("build", ["draft1"])), { ...none, pastRebuild: true }).row(onComp)).toBeNull(); // the flag, as on a partial log
  });

  it("a build before the row does not count", () => {
    const g = revertGuards(unread(commit("build", ["draft1"])), none);
    for (const r of both) expect(g.row({ ...r, at: "2026-10-01T12:00:00.000Z" })).toBeNull();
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
