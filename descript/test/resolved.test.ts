/**
 * resolved.test.ts — the resolved-log intra-batch dedupe (lib/fst/resolved.ts).
 *
 * A single lint pass can surface the same finding twice (e.g. mirror rows). Before the
 * fix, recordResolved built its `gone` batch straight from `before` without collapsing
 * identity-equal findings, so one edit could write two byte-identical entries sharing one
 * timestamp. dedupeFindings (used by recordResolved before addResolved) collapses them;
 * this pins "one lint batch with duplicate identity findings records one entry".
 */

import { asRef, asSeq } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { addResolved, buildActionRow, readResolved, removeActions, dedupeFindings, listedInComp, reversedIds, liveActions, newestUndoable, newestRedoable, editAvailability, staleHeadRefusal, reversalRefusal, REVERSED_IN_LOG, attributableLanes, reversalOf, type ResolvedEntry, type ActionEntry, type Reversal } from "../lib/fst/resolved.js";
import type { Band } from "../lib/fst/action-log.js";
import type { SpreadRecord } from "../lib/spread-edits.js";
import type { Edit } from "../lib/store/types.js";
import { ourText } from "./our-files.js";

const entry = (over: Partial<ResolvedEntry> = {}): ResolvedEntry => ({
  rule: "tau-crosstalk",
  speaker: "adam",
  s0: asRef(12.5),
  s1: asRef(13.75),
  message: "adam bleeds over don's clean cut",
  op: "redact",
  at: "2026-07-17T00:00:00.000Z",
  ...over,
});

describe("dedupeFindings", () => {
  it("collapses identity-equal findings, keeping the first", () => {
    const first = entry({ message: "first" });
    const dup = entry({ message: "second (same identity)" });
    const other = entry({ speaker: "don", s0: asRef(40), s1: asRef(41) });
    const out = dedupeFindings([first, dup, other]);
    expect(out).toHaveLength(2);
    expect(out[0].message).toBe("first"); // keep-first, not last
    expect(out[1].speaker).toBe("don");
  });

  it("is a no-op when every finding is distinct", () => {
    const a = entry({ speaker: "adam", s0: asRef(1), s1: asRef(2) });
    const b = entry({ speaker: "don", s0: asRef(3), s1: asRef(4) });
    expect(dedupeFindings([a, b])).toHaveLength(2);
  });
});

describe("recordResolved dedupe end-to-end (via addResolved)", () => {
  it("one lint batch with duplicate identity findings records one entry", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fst-resolved-"));
    try {
      // recordResolved runs its batch through dedupeFindings before addResolved — mirror that here.
      const batch = dedupeFindings([entry(), entry({ message: "mirror row, same identity" })]);
      addResolved("proj-x", batch, dir);
      const list = readResolved("proj-x", dir);
      expect(list).toHaveLength(1);
      expect((list[0] as ResolvedEntry).message).toBe(entry().message);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Nothing is ever evicted.
 *
 * There used to be an entry cap (500). Measured on ep123 (2026-07-29), one CLI pipeline pass
 * writes 539 rows — remove-continuers 41 + remove-fillers 117 + redact-bleeds 7 +
 * spread-tight-seam 93 + silence 281 — so a NORMAL run evicted its own earliest op mid-pass:
 * `remove-continuers` was down to 2 of its 41 rows by the end. That silently destroys the
 * record the edit-history design (docs/edit-history-design.md) makes durable, which is the one property it cannot lose.
 * The cap is gone; this pins that it stays gone.
 */
describe("action log retention", () => {
  it("evicts nothing — several full CLI pipeline passes survive whole", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fst-cap-"));
    const ops: [string, number][] = [
      ["remove-continuers", 41],
      ["remove-fillers", 117],
      ["redact-bleeds", 7],
      ["spread-tight-seam", 93],
      ["silence", 281],
    ];
    // three passes — an episode gets re-run, and older passes are the ones worth keeping
    for (let pass = 0; pass < 3; pass++) {
      for (const [op, n] of ops) {
        addResolved(
          "cap-test",
          Array.from({ length: n }, (_, i) => ({ manual: true, op, at: `2026-07-29T00:00:0${pass}.000Z`, id: `${pass}-${op}-${i}` })),
          dir,
        );
      }
    }
    const list = readResolved("cap-test", dir);
    expect(list.length).toBe(539 * 3);
    // every op of every pass is whole — including the first, which the cap used to eat
    for (let pass = 0; pass < 3; pass++) {
      for (const [op, n] of ops) {
        expect(list.filter((e) => e.id === `${pass}-${op}-0` || e.id?.startsWith(`${pass}-${op}-`)).length, `${pass}/${op}`).toBe(n);
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

/**
 * The log describing its own net state (undo unification).
 *
 * `reverts` is what makes "the newest row that hasn't been undone" computable. Before it, a
 * revert row said `op: "revert:redact-bleeds"` — WHICH KIND of thing was undone, not WHICH ROW —
 * so the log could not answer the one question undo asks. Measured on a live clone 2026-07-29:
 * four revert rows, none referencing its target.
 *
 * With it, undo stops being a second mechanism: it is "revert the newest live row", the same
 * compensating-edit path the ↩ button uses on an old row, and redo is the same operation one
 * step later.
 */
describe("live actions (undo via the same mechanism)", () => {
  const row = (id: string, over: Partial<ActionEntry> = {}): ActionEntry =>
    ({ manual: true, maker: "editor", op: "cut", at: `2026-07-29T00:00:00.000Z`, id, applied: [{ refId: "r", kind: "cut", bands: [[0, 1]] }], ...over }) as ActionEntry;

  it("a spread row is undoable whether or not its composition-shift lanes sit near the finding", () => {
    // its inverse is the recorded plan, not the lanes — and those lanes are the clips a
    // spread pushed later, usually nowhere near the crosstalk it resolved
    const spreadRow = {
      rule: "tau-crosstalk", speaker: "both", s0: 500, s1: 500.4, raw: { adam: [480, 480.4] }, message: "crosstalk",
      op: "spread:adam→don", at: "2026-07-29T00:00:00.000Z", id: "s", maker: "editor",
      applied: [{ refId: "seq", comp: "main", kind: "cut", bands: [[900, 900.3]] }],
      spread: { first: "adam", second: "don", d: 0.3, pFirst: 500, pSecond: 500.2 },
    } as unknown as ActionEntry;
    expect(newestUndoable([spreadRow])?.id).toBe("s");
  });

  it("everything is live when nothing reverses anything", () => {
    const log = [row("a"), row("b"), row("c")];
    expect(liveActions(log).map((e) => e.id)).toEqual(["a", "b", "c"]);
    expect(newestUndoable(log)?.id).toBe("c");
  });

  it("a reverted row drops out", () => {
    const log = [row("a"), row("b"), row("r1", { op: "revert:cut", reverts: "b" })];
    expect(liveActions(log).map((e) => e.id)).toEqual(["a", "r1"]);
  });

  it("redo is just reverting the revert — no separate stack", () => {
    const log = [row("a"), row("r1", { op: "revert:cut", reverts: "a" }), row("r2", { op: "revert:revert:cut", reverts: "r1" })];
    // a is back (its revert was itself reverted), r1 is out, r2 is live
    expect(liveActions(log).map((e) => e.id)).toEqual(["a", "r2"]);
  });

  it("skips rows with no applied data — no inverse to compute, so never offer them", () => {
    const log = [row("a"), row("undo1", { op: "undo", applied: [] })];
    expect(newestUndoable(log)?.id).toBe("a");
  });

  it("returns nothing when the log is empty or has nothing invertible", () => {
    expect(newestUndoable([])).toBeUndefined();
    expect(newestUndoable([row("x", { applied: [] })])).toBeUndefined();
  });
});

/**
 * ⌘Z twice must undo two edits — the case that forces the `via` marker.
 *
 * "Undo = revert the newest live row" is correct exactly once. After one undo the newest live
 * row IS that undo, so a second press would revert it and REDO the edit. Conventional undo
 * needs a cursor; `via` is that cursor kept in the log rather than beside it.
 */
describe("undo/redo walk the log with a cursor, not a stack", () => {
  const row = (id: string, over: Partial<ActionEntry> = {}): ActionEntry =>
    ({ manual: true, maker: "editor", op: "cut", at: "2026-07-29T00:00:00.000Z", id, applied: [{ refId: "r", kind: "cut", bands: [[0, 1]] }], ...over }) as ActionEntry;
  const undoOf = (id: string, target: string): ActionEntry => row(id, { op: "revert:cut", reverts: target, via: "undo" });

  it("⌘Z ⌘Z undoes two edits rather than undo-then-redo", () => {
    const log: ActionEntry[] = [row("a"), row("b"), row("c")];
    expect(newestUndoable(log)?.id).toBe("c");
    log.push(undoOf("u1", "c"));
    expect(newestUndoable(log)?.id, "second ⌘Z must reach b, not the undo of c").toBe("b");
    log.push(undoOf("u2", "b"));
    expect(newestUndoable(log)?.id).toBe("a");
  });

  it("⌘⇧Z reverses the newest undo, and runs out when there are none", () => {
    const log: ActionEntry[] = [row("a"), row("b")];
    expect(newestRedoable(log)).toBeUndefined();
    log.push(undoOf("u1", "b"));
    expect(newestRedoable(log)?.id).toBe("u1");
    // reversing the undo brings b back and retires u1
    log.push(row("r1", { op: "revert:revert:cut", reverts: "u1", via: "redo" }));
    expect(liveActions(log).map((e) => e.id)).toEqual(["a", "b", "r1"]);
    expect(newestRedoable(log), "nothing left to redo").toBeUndefined();
  });

  it("a deliberate ↩ on an old row is not treated as an undo step", () => {
    // the review workflow: revert row "a" by hand, then ⌘Z should still target "c"
    const log: ActionEntry[] = [row("a"), row("b"), row("c"), row("h1", { op: "revert:cut", reverts: "a" })];
    expect(newestUndoable(log)?.id, "hand revert has no via, so it is itself undoable").toBe("h1");
    expect(newestRedoable(log), "and it is not a redo candidate").toBeUndefined();
  });
});

/**
 * ⌘Z / ⌘⇧Z availability comes from the LOG, not the snapshot stacks.
 *
 * The stacks answered a different question ("is there a snapshot in memory") and got this one
 * wrong in both directions: an undo runs through applyBatchEdits, which clears the redo stack, so
 * ⌘⇧Z went dark immediately after the ⌘Z that made a redo possible; and a restarted server starts
 * with empty stacks, so ⌘Z was dead against a log full of undoable rows. editAvailability is the
 * same pair of questions /undo and /redo ask, asked one step earlier, so the gate and the handler
 * cannot disagree.
 */
describe("edit availability is derived from the log", () => {
  const row = (id: string, over: Partial<ActionEntry> = {}): ActionEntry =>
    ({ manual: true, maker: "editor", op: "cut", at: "2026-07-29T00:00:00.000Z", id, applied: [{ refId: "r", kind: "cut", bands: [[0, 1]] }], ...over }) as ActionEntry;
  const undoOf = (id: string, target: string): ActionEntry => row(id, { op: "revert:cut", reverts: target, via: "undo" });

  it("an empty log offers neither", () => {
    expect(editAvailability([])).toEqual({ undo: false, redo: false });
  });

  it("one edit is undoable and nothing is redoable", () => {
    expect(editAvailability([row("a")])).toEqual({ undo: true, redo: false });
  });

  it("after one edit and one undo, REDO is available — the case the redo stack got wrong", () => {
    // /undo appends its row through applyBatchEdits, which empties the redo stack; the stack-fed
    // gate therefore read redo=0 here and disabled ⌘⇧Z on the one state where it must work.
    const log = [row("a"), undoOf("u1", "a")];
    expect(editAvailability(log)).toEqual({ undo: false, redo: true });
  });

  it("redoing retires the undo, putting the log back where it started", () => {
    const log = [row("a"), undoOf("u1", "a"), row("r1", { op: "revert:revert:cut", reverts: "u1", via: "redo" })];
    expect(editAvailability(log)).toEqual({ undo: true, redo: false });
  });

  it("with two edits, one undo leaves BOTH available", () => {
    const log = [row("a"), row("b"), undoOf("u1", "b")];
    expect(editAvailability(log)).toEqual({ undo: true, redo: true });
  });

  it("survives a restart: fresh process, empty stacks, non-empty log", () => {
    // What a restart looks like to this code is exactly "no in-memory state, read the file" —
    // so read a log back off disk the way fst-serve does and ask again.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fst-avail-"));
    try {
      addResolved("proj-restart", [row("a"), undoOf("u1", "a")], dir);
      expect(editAvailability(readResolved("proj-restart", dir))).toEqual({ undo: false, redo: true });
      addResolved("proj-restart", [row("b")], dir);
      expect(editAvailability(readResolved("proj-restart", dir))).toEqual({ undo: true, redo: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a row with no applied data is not offered — there would be no inverse to compute", () => {
    expect(editAvailability([row("z", { applied: [] })])).toEqual({ undo: false, redo: false });
  });
});

/**
 * A row can be invertible without lanes (plan blocker 2).
 *
 * `setSceneEffects` / `addComposition` replace no tau, so `computeAppliedLanes` yields nothing
 * and the row carries a stored `inverse` instead. Until this widening, `invertible()` asked only
 * for `applied.length > 0`, so those rows were invisible to newestUndoable/newestRedoable and to
 * editAvailability — the payload would have been stored and then never reached. `uninvertible`
 * rows stay hidden on purpose: they are DECLARED holes, and offering ⌘Z a row that can only
 * refuse is the behaviour the availability gate exists to prevent.
 */
describe("inverse-bearing rows count as invertible", () => {
  const row = (id: string, over: Partial<ActionEntry> = {}): ActionEntry =>
    ({ manual: true, maker: "editor", op: "cut", at: "2026-07-29T00:00:00.000Z", id, applied: [{ refId: "r", kind: "cut", bands: [[0, 1]] }], ...over }) as ActionEntry;
  const effectsRow = (id: string, over: Partial<ActionEntry> = {}): ActionEntry =>
    ({
      manual: true,
      maker: "editor",
      op: "apply-effects",
      at: "2026-07-29T00:00:00.000Z",
      id,
      inverse: [{ type: "setSceneEffects", sceneId: "sc1", effects: [] }],
      ...over,
    }) as ActionEntry;

  it("an effects row alone makes ⌘Z available", () => {
    expect(editAvailability([effectsRow("e1")])).toEqual({ undo: true, redo: false });
    expect(newestUndoable([effectsRow("e1")])?.id).toBe("e1");
  });

  it("⌘Z reaches an effects row sitting under a lane-less one", () => {
    const log = [row("a"), effectsRow("e1")];
    expect(newestUndoable(log)?.id, "the newest row is the effects row, and it is now offerable").toBe("e1");
  });

  it("undoing an effects row makes it redoable, like any other row", () => {
    const log = [effectsRow("e1"), effectsRow("u1", { op: "revert:apply-effects", reverts: "e1", via: "undo" })];
    expect(editAvailability(log)).toEqual({ undo: false, redo: true });
    expect(newestRedoable(log)?.id).toBe("u1");
  });

  it("a DECLARED hole is not offered — it could only refuse", () => {
    const hole = row("h1", { applied: undefined, uninvertible: "recreate the composition by re-running create-composition" });
    expect(editAvailability([hole])).toEqual({ undo: false, redo: false });
    expect(newestUndoable([row("a"), hole])?.id, "⌘Z skips past it to the real edit").toBe("a");
  });

  it("an empty inverse is not an inverse", () => {
    expect(editAvailability([effectsRow("e1", { inverse: [] })])).toEqual({ undo: false, redo: false });
  });
});

/**
 * The two refusals a reversal can hand back.
 *
 * Both exist because of the same measured incident (2026-07-29): a CLI commit landed
 * mid-session, so the log the undo handler re-read off disk described a document the server's
 * in-memory project had never seen. ⌘Z picked the CLI's newest row — a track lane — inverted it
 * against the stale project, and refused with a track-path reason; because the message named no
 * row, the refusal was read as a refusal of the comp row History was showing, and the bug was
 * misdiagnosed twice.
 */
describe("reversal refusals", () => {
  const row = (id: string, op: string): ActionEntry =>
    ({ manual: true, op, at: "2026-07-29T00:00:00.000Z", id }) as ActionEntry;

  it("says nothing while the head is ours", () => {
    expect(staleHeadRefusal("undo", false)).toBeNull();
    expect(staleHeadRefusal("revert", false)).toBeNull();
  });

  it("refuses each reversal in its own words once the head has diverged", () => {
    expect(staleHeadRefusal("undo", true)).toBe("undo: this project changed in Descript — reload before undoing");
    expect(staleHeadRefusal("redo", true)).toBe("redo: this project changed in Descript — reload before redoing");
    expect(staleHeadRefusal("revert", true)).toBe("revert: this project changed in Descript — reload before reverting");
  });

  it("names the row it refused, so a track-path reason can't be read against a comp row", () => {
    expect(reversalRefusal("undo", row("4c9e7e8a", "redact-bleeds"), "track restore needs a source anchor")).toBe(
      "undo: track restore needs a source anchor [row 4c9e7e8a · redact-bleeds]",
    );
  });

  it("falls back to a plain reason when there is no target at all", () => {
    expect(reversalRefusal("redo", null)).toBe("redo: no inverse available");
  });

  it("still names the op when a pre-slice-0 row carries no id", () => {
    const legacy = { manual: true, op: "cut", at: "2026-07-29T00:00:00.000Z" } as ActionEntry;
    expect(reversalRefusal("revert", legacy, "no applied lanes")).toBe("revert: no applied lanes [row unidentified · cut]");
  });
});

/**
 * The log is APPEND-ONLY — the fix for `addResolved` deleting older rows.
 *
 * `addResolved` used to delete an older row whenever a newer one matched its FINDING identity
 * (`sameFinding`: rule + speaker + span within 45ms, blind to op, comp and row id). That
 * identity does not mean "the same row again", it means "the same place again", so a normal
 * workflow ate its own record:
 *
 *   - a `revert:redact-bleeds` row was deleted by a later `undo` that wrote the byte-identical
 *     span (s0=7066.599999 on clone 55d370d4) — the row the user was looking at in History
 *     vanished under the click, and two `/edit/revert` calls failed with "entry not found (log
 *     rotated since?)", a refusal produced entirely by our own writes;
 *   - the Playwright fixture project kept 2 of 40+ runs' cut rows, each run's row replacing its
 *     predecessor.
 *
 * Nothing is deleted here now. The one thing the dedupe bought — one greyed marker per place in
 * the /lint resolved chip — moved to the render, where re-resolutions collapse newest-first.
 */
describe("append-only action log", () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "fst-append-"));
  const lanes = [{ refId: "r", kind: "cut" as const, bands: [[7066.6, 7067.1]] as Band[] }];
  const finding = (over: Partial<ResolvedEntry> = {}): ResolvedEntry => ({
    rule: "tau-crosstalk",
    speaker: "both",
    s0: asRef(7066.599999),
    s1: asRef(7067.1),
    message: "adam bleeds over don's clean cut",
    op: "redact-bleeds",
    at: "2026-07-29T18:00:00.000Z",
    id: "fwd-1",
    applied: lanes,
    ...over,
  });
  const reverting = (id: string, target: string, over: Partial<ActionEntry> = {}): ActionEntry =>
    ({ manual: true, id, op: "revert:redact-bleeds", at: "2026-07-29T18:05:00.000Z", applied: lanes, reverts: target, ...over }) as ActionEntry;

  it("a revert row survives a later same-span forward resolution AND a later undo row", () => {
    const dir = tmp();
    try {
      addResolved("p", [finding()], dir);
      addResolved("p", [reverting("rev-1", "fwd-1")], dir); // ↩ on the row above
      addResolved("p", [finding({ id: "fwd-2", at: "2026-07-29T18:10:00.000Z" })], dir); // resolved again, same span
      addResolved("p", [reverting("undo-1", "fwd-2", { via: "undo" })], dir); // ⌘Z, byte-identical span
      const list = readResolved("p", dir);
      expect(list.map((e) => e.id), "every write is still on disk").toEqual(["fwd-1", "rev-1", "fwd-2", "undo-1"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a row referenced by `reverts` stays resolvable — no 'entry not found' from our own writes", () => {
    const dir = tmp();
    try {
      addResolved("p", [finding()], dir);
      addResolved("p", [reverting("rev-1", "fwd-1")], dir);
      // whatever else lands afterwards, the target of a reverting row must still be findable by id
      for (let i = 0; i < 5; i++) addResolved("p", [finding({ id: `later-${i}`, at: `2026-07-29T19:0${i}:00.000Z` })], dir);
      const list = readResolved("p", dir);
      for (const e of list) {
        if (!e.reverts) continue;
        expect(list.find((t) => t.id === e.reverts), `target of ${e.id}`).toBeDefined();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the fixture scenario: 40 runs resolving the same finding keep 40 rows", () => {
    const dir = tmp();
    try {
      for (let run = 0; run < 40; run++) addResolved("fixture", [finding({ id: `run-${run}`, op: "cut", at: `2026-07-29T${String(run).padStart(2, "0")}:00:00.000Z` })], dir);
      const list = readResolved("fixture", dir);
      expect(list).toHaveLength(40);
      expect(list.every((e, i) => e.id === `run-${i}`), "in order, none replaced").toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("intra-batch mirror rows still collapse — one lint pass describing one event twice", () => {
    // The scope that survived: dedupeFindings, INSIDE a batch. Two calls are two events; two
    // rows in one call can be one event named twice.
    const dir = tmp();
    try {
      addResolved("p", dedupeFindings([finding(), finding({ id: "fwd-1b", message: "mirror row" })]), dir);
      expect(readResolved("p", dir)).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removeActions is the only remover, and it announces what it drops", () => {
    const dir = tmp();
    const said: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void said.push(a.join(" "));
    try {
      addResolved("p", [finding(), finding({ id: "fwd-2" })], dir);
      removeActions("p", ["fwd-1"], dir); // the persist-failure rollback
      expect(readResolved("p", dir).map((e) => e.id)).toEqual(["fwd-2"]);
      expect(said.join("\n")).toMatch(/\[log-prune\].*fwd-1/);
    } finally {
      console.log = log;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * History's comp filter must not hide a reversal.
 *
 * A reverting row inherits its `comp` from the reverted row's lane — the FINDING's comp — not
 * from the comp the user was working in when they pressed ⌘Z. `/history` lists a comp-tagged row
 * only under its own comp, so an undo performed while editing another comp filed itself out of
 * sight and read as "my undo recorded nothing". That is blocker 3's hypothesis 2: a real hiding
 * mechanism, confirmed on this op class, just not the row's disappearance from disk.
 */
describe("comp-stamp visibility", () => {
  const at = "2026-07-29T00:00:00.000Z";
  const manual = (over: Partial<ActionEntry> = {}): ActionEntry => ({ manual: true, id: "m", op: "cut", at, ...over }) as ActionEntry;

  it("an ordinary comp-tagged row stays in its own comp", () => {
    expect(listedInComp(manual({ comp: "draft1" }), "draft1")).toBe(true);
    expect(listedInComp(manual({ comp: "draft1" }), "draft2")).toBe(false);
  });

  it("a comp-less row (track/global op) belongs to every comp", () => {
    expect(listedInComp(manual(), "draft1")).toBe(true);
    expect(listedInComp(manual(), "draft2")).toBe(true);
  });

  it("a revert stamped with the finding's comp is visible from the comp being edited", () => {
    const rev = manual({ id: "rev", op: "revert:redact-bleeds", comp: "draft1", reverts: "fwd-1" });
    expect(listedInComp(rev, "draft2"), "↩ while working in draft2").toBe(true);
    expect(listedInComp(rev, "draft1")).toBe(true);
  });

  it("an undo/redo row is visible from every comp too", () => {
    expect(listedInComp(manual({ id: "u", op: "revert:cut", comp: "draft1", reverts: "a", via: "undo" }), "draft2")).toBe(true);
    expect(listedInComp(manual({ id: "r", op: "revert:revert:cut", comp: "draft1", reverts: "u", via: "redo" }), "draft2")).toBe(true);
  });
});

describe("buildActionRow — one builder, two shapes", () => {
  const at = "2026-07-30T12:00:00.000Z";
  const lane = { kind: "cut" as const, refId: "seq-1", bands: [[1, 2]] as Band[] };

  it("a finding-attributed row carries the finding and is not manual", () => {
    const row = buildActionRow({ op: "cut", at, lanes: [lane], comp: "draft1" }, { rule: "tau-filler", s0: asRef(1), s1: asRef(2), message: "um" });
    expect(row.rule).toBe("tau-filler");
    expect(row.message).toBe("um");
    expect(row.applied).toEqual([lane]);
    expect(row.comp).toBe("draft1");
    expect("manual" in row).toBe(false);
    expect(row.id, "every row is addressable — revert targeting + persist rollback").toBeTruthy();
  });

  it("a finding-less row is manual and carries the reversal markers", () => {
    const row = buildActionRow({ op: "revert:cut", at, lanes: [lane] }, null, { reverts: "fwd-1", via: "undo" });
    expect(row.manual).toBe(true);
    expect(row.reverts).toBe("fwd-1");
    expect(row.via).toBe("undo");
    expect(row.applied, "a reverting row carries its target's COMPLETE lane set (blocker 1)").toEqual([lane]);
  });

  it("drops empty fields rather than storing them — absent means 'this write had none'", () => {
    expect(Object.keys(buildActionRow({ op: "apply-effects", at, lanes: [] }, null)).sort()).toEqual(["at", "id", "manual", "op"]);
  });

  const plan = { first: "a", second: "b", pFirst: asSeq(2), pSecond: asSeq(1), d: 0.4 } as SpreadRecord;
  const inverse: Edit[] = [{ type: "deleteComposition", compositionName: "c" }];
  it.each<Reversal>([
    { by: "spread", plan }, { by: "respread", plan }, { by: "edits", edits: inverse }, { by: "none", reason: "no" }, { by: "lanes", lanes: [lane] },
  ])("a row is reversed the way it was recorded to be: $by", (by) => {
    const lanes = by.by === "lanes" ? by.lanes : [];
    expect(reversalOf(buildActionRow({ op: "x", at, lanes, by }, null))).toEqual(by);
    expect(reversalOf(buildActionRow({ op: "x", at, lanes: [lane], by }, null))).toEqual(by); // whatever bands it changed
  });

  it("mints a distinct id per row while sharing the batch's timestamp", () => {
    const a = buildActionRow({ op: "cut", at }, null);
    const b = buildActionRow({ op: "cut", at }, null);
    expect(a.id).not.toBe(b.id);
    expect(a.at).toBe(b.at);
  });
});

/**
 * History's greying asks TWO questions, and only one of them is about the document.
 *
 * computeRevert answers "is the material in a state an inverse can address" — and for a row a
 * live undo already reversed, it often says yes: the cut's audio is back, so a restore is
 * perfectly computable. The log's own net state is the other half, and the one that matters
 * here: reverting an already-reverted row applies a second, redundant compensating edit.
 */
describe("rows the log itself says are already reversed", () => {
  const row = (id: string, over: Partial<ActionEntry> = {}): ActionEntry =>
    ({ manual: true, op: "cut", at: "2026-07-30T00:00:00.000Z", id, applied: [{ refId: "r", kind: "cut", bands: [[0, 1]] }], ...over }) as ActionEntry;

  it("nothing is reversed when nothing reverses anything", () => {
    expect(reversedIds([row("a"), row("b")]).size).toBe(0);
  });

  it("a row a live reverter cancelled is reversed; the reverter itself is not", () => {
    const ids = reversedIds([row("a"), row("b"), row("r1", { op: "revert:cut", reverts: "b" })]);
    expect(ids.has("b"), "the target greys").toBe(true);
    expect(ids.has("r1"), "the reverter stays revertible — that is redo").toBe(false);
    expect(ids.has("a")).toBe(false);
  });

  it("a redone row is live again — greying follows the whole chain, not the last link", () => {
    const ids = reversedIds([
      row("a"),
      row("u1", { op: "revert:cut", reverts: "a", via: "undo" }),
      row("r1", { op: "revert:revert:cut", reverts: "u1", via: "redo" }),
    ]);
    expect(ids.has("a"), "the undo was itself undone, so a is back").toBe(false);
    expect(ids.has("u1")).toBe(true);
  });

  it("agrees with liveActions — it is the same notion, inverted", () => {
    const log = [row("a"), row("b"), row("r1", { op: "revert:cut", reverts: "a" })];
    const live = new Set(liveActions(log).map((e) => e.id));
    for (const e of log) expect(reversedIds(log).has(e.id!)).toBe(!live.has(e.id));
  });
});

// The Playwright suite cannot import this module (it uses import.meta, which Playwright's
// loader refuses), so test/fst-global-teardown.ts (the live smoke suite's drain) carries a COPY
// of this string and uses it to tell "already undone" apart from "cannot be inverted" when
// deciding what its drain still has to reverse. If it changes here and not there, the drain
// quietly starts treating undone rows as standing and spins its loop out. (The offline suites
// reset the fixture instead of draining, so they need no copy.)
describe("REVERSED_IN_LOG is copied into the Playwright drains", () => {
  it("matches the literal in fst-global-teardown.ts", () => {
    for (const [f, src] of Object.entries(ourText("test/fst-global-teardown.ts"))) {
      expect(src, `${f} must carry the current REVERSED_IN_LOG literal`).toContain(
        `const REVERSED_IN_LOG = ${JSON.stringify(REVERSED_IN_LOG)};`,
      );
    }
  });
});

// Regression: one write, several finding rows (found live on the Playwright fixture, 2026-07-30).
// A redact cleared a loud-cut row (then tau-energy-cut) AND a tau-suspect-seam at the same place; both rows carried
// the SAME applied lane, because there was one silence. Undo reversed one and left the other
// live, so ⌘Z stayed lit and every press refused "part of the span is audible again".
describe("a reversal retires every row recording the same physical edit", () => {
  const lane = [{ refId: "r", track: "adam", kind: "silence" as const, bands: [[5725.294, 5725.393]] as Band[] }];
  const sibling = (id: string, rule: string): ActionEntry =>
    ({ id, op: "redact", at: "2026-07-30T01:32:02.727Z", applied: lane, maker: "editor", rule, s0: 1, s1: 2, message: rule }) as ActionEntry;

  it("undoing one sibling drops them all from liveActions", () => {
    const log: ActionEntry[] = [
      sibling("bleed", "tau-cut-sound"),
      sibling("seam", "tau-suspect-seam"),
      { id: "u1", op: "revert:redact", at: "2026-07-30T01:32:02.983Z", applied: lane, reverts: "seam", via: "undo", maker: "editor", manual: true } as ActionEntry,
    ];
    expect(liveActions(log).map((e) => e.id)).toEqual(["u1"]);
    expect(editAvailability(log), "⌘Z must go dark — the sibling is not a second undoable edit").toEqual({ undo: false, redo: true });
    expect(reversedIds(log).has("bleed"), "the un-named sibling greys too").toBe(true);
  });

  it("a spread that cleared several findings is one edit: undoing it retires every row it logged", () => {
    // the rows carry the same plan and no lanes (or lanes that differ per finding)
    const plan = { first: "don", second: "adam", pFirst: 464.6, pSecond: 464.1, d: 0.2, spacerIds: { first: "s1", second: "s2" } };
    const row = (id: string, s0: number): ActionEntry => ({ id, op: "spread:don→adam", at: "2026-12-21T00:18:18.105Z", spread: plan, maker: "editor", rule: "tau-tight-seam", s0, s1: s0 + 1, message: id }) as unknown as ActionEntry;
    const log: ActionEntry[] = [
      row("here", 464),
      row("elsewhere", 808),
      { id: "u1", op: "revert:spread:don→adam", at: "2026-12-21T00:21:25.673Z", reverts: "elsewhere", via: "undo", maker: "editor", manual: true, spreadRedo: plan } as unknown as ActionEntry,
    ];
    expect(liveActions(log).map((e) => e.id)).toEqual(["u1"]);
    expect(editAvailability(log), "nothing older is left for ⌘Z to refuse on").toEqual({ undo: false, redo: true });
  });

  it("redo brings the whole batch back", () => {
    const log: ActionEntry[] = [
      sibling("bleed", "tau-cut-sound"),
      sibling("seam", "tau-suspect-seam"),
      { id: "u1", op: "revert:redact", at: "2026-07-30T01:32:02.983Z", applied: lane, reverts: "seam", via: "undo", maker: "editor", manual: true } as ActionEntry,
      { id: "r1", op: "revert:revert:redact", at: "2026-07-30T01:32:05.0Z", applied: lane, reverts: "u1", via: "redo", manual: true } as ActionEntry,
    ];
    expect(liveActions(log).map((e) => e.id)).toEqual(["bleed", "seam", "r1"]);
  });

  it("does NOT batch rows whose lanes differ — disjoint findings stay independently revertible", () => {
    const other = [{ refId: "r", track: "adam", kind: "silence" as const, bands: [[10, 11]] as Band[] }];
    const log: ActionEntry[] = [
      sibling("bleed", "tau-cut-sound"),
      { ...(sibling("elsewhere", "tau-cut-sound") as ResolvedEntry), applied: other } as ActionEntry,
      { id: "u1", op: "revert:redact", at: "2026-07-30T01:32:02.983Z", applied: lane, reverts: "bleed", via: "undo", maker: "editor", manual: true } as ActionEntry,
    ];
    expect(liveActions(log).map((e) => e.id)).toEqual(["elsewhere", "u1"]);
  });
});

// Regression (found live on the ep123 clone, 2026-07-30): the resolved diff hands a row to EVERY
// finding that vanished in the relint, each carrying the whole write's lanes — including findings
// nowhere near the edit (a /edit/restore at 600s was attributed to a continuer at 544s and a tight
// seam at 510s). computeRevert refuses such a row, so the availability gate must refuse it too;
// when it did not, ⌘Z targeted those rows forever and every press failed with no way past them.
describe("availability asks the same attributability question computeRevert does", () => {
  const laneAt600 = [{ refId: "r", track: "adam", kind: "restore" as const, bands: [[600.0, 600.3]] as Band[] }];
  const farFinding = {
    id: "far", maker: "editor", op: "restore", at: "2026-07-30T01:48:27.747Z", applied: laneAt600,
    rule: "tau-tight-seam", speaker: "both", s0: 510.21, s1: 516.54, message: "tight seam",
  } as ActionEntry;

  it("a finding-attributed row whose lanes are nowhere near its finding is NOT offered to ⌘Z", () => {
    expect(attributableLanes(farFinding), "no band overlaps the finding span").toBeNull();
    expect(editAvailability([farFinding]), "the gate must agree with computeRevert's refusal").toEqual({ undo: false, redo: false });
  });

  it("undo walks PAST it to the row underneath, instead of wedging on it", () => {
    const real = { id: "real", op: "redact", at: "2026-07-30T01:48:21.790Z", manual: true, maker: "editor",
      applied: [{ refId: "r", track: "adam", kind: "silence" as const, bands: [[600.0, 600.6] as [number, number]] }] } as ActionEntry;
    expect(newestUndoable([real, farFinding])?.id).toBe("real");
  });

  it("a manual row's lanes always attribute — its action IS the whole write", () => {
    const manual = { id: "m", op: "restore", at: "2026-07-30T01:48:27.747Z", manual: true, maker: "editor", applied: laneAt600 } as ActionEntry;
    expect(attributableLanes(manual)).toHaveLength(1);
    expect(editAvailability([manual])).toEqual({ undo: true, redo: false });
  });
});
