/**
 * outbox.test.ts — edits that wait in the browser (lib/fst/outbox.ts) and the server that takes them late, twice
 * and after it was started again (cli/fst/command-ledger.ts, write-pipeline.ts), over test/outbox-harness.ts.
 * The random walks here are a taste: test/outbox-exact.test.ts.
 */
import fs from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ledgerFile } from "../cli/fst/command-ledger.js";
import { asRef } from "../lib/clock-types.js";
import { buildFstEdits, type FstEdit } from "../lib/fst/edits.js";
import { readDeed } from "../lib/fst/commands/read-deed.js";
import { readResolved } from "../lib/fst/resolved.js";
import { shown, whyNotNow } from "../lib/fst/page-sync.js";
import { isAudioTau, type ResolvedProject } from "../lib/types.js";
import { smallProjects } from "./commands-harness.js";
import { asMade, digest, PROJECT, Remote, settledDoc, World } from "./outbox-harness.js";
import { walks } from "./outbox-walk.js";

const docs = smallProjects().filter(([name]) => !name.startsWith("twins")); // the harness opens a project whole
const plain = settledDoc(docs[0][1]);
const COMP = plain.compositions[0].composition.name ?? "";
const clips = (p: ResolvedProject) => p.compositions[0].taus.filter(isAudioTau).filter((t) => !t.isBlocked);
const total = (p: ResolvedProject) => clips(p).reduce((s, t) => s + t.audioSegment.duration, 0);

/** Cut `len` seconds out of the i-th clip, `at` seconds into it. */
function cutOf(p: ResolvedProject, i: number, at = 1, len = 0.5): Extract<FstEdit, { op: "cut" }> {
  const { id: tauId, audioSegment: { offset, mediaRefId: refId } } = clips(p)[i];
  return { op: "cut", comp: COMP, tauId, refId, s0: asRef(offset + at), s1: asRef(offset + at + len) };
}
const cut = (w: World, i: number, at?: number, len?: number): string => {
  const on = shown(w.tab.page), made = on && asMade({ kind: "edit", edit: cutOf(on, i, at, len) });
  const id = made && w.tab.edit(made.edit, made.body);
  if (!id) throw new Error("the page would not make it");
  return id;
};
const world = async (): Promise<World> => {
  const w = new World(new Remote(plain.doc));
  await w.settles();
  return w;
};
const lengths = (w: World) => ({ page: total(shown(w.tab.page) ?? plain), saved: total(plain) - w.remote.doc.compositions[0].timeline.superTau.taus.reduce((s, t) => s + (t.audioSegment?.mediaRefId && !t.isBlocked ? t.audioSegment.duration : 0), 0) });
const rows = () => readResolved(PROJECT).map((r) => r.op);

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("with the server gone", () => {
  it("edits are on the screen, wait, outlive the page, and are saved once each, in order, when it is back", async () => {
    const w = await world();
    await w.cut();
    cut(w, 0);
    cut(w, 1);
    await w.rest();
    expect(lengths(w).page).toBeCloseTo(total(plain) - 1);
    expect([w.tab.box.waiting.length, w.tab.box.state.up, w.store.size]).toEqual([2, false, 2]);
    await w.reloadTab();
    expect(w.tab.box.waiting).toHaveLength(2);
    expect(lengths(w).saved).toBeCloseTo(0);
    await w.settles();
    expect(lengths(w).saved).toBeCloseTo(1);
    expect([w.tab.box.kept.length, w.store.size, rows()]).toEqual([0, 0, ["cut", "cut"]]);
  });
  it("a page opened again shows the edits at once, takes more, and undoes them", async () => {
    const w = await world();
    await w.cut();
    cut(w, 0);
    await w.rest();
    await w.reloadTab();
    w.tab.fetchArrives();
    await w.rest();
    expect(lengths(w).page).toBeCloseTo(total(plain) - 0.5);
    cut(w, 1);
    await w.rest();
    cut(w, 2);
    await w.rest();
    expect([w.tab.undo(), w.tab.box.waiting.length]).toEqual(["taken off", 2]);
    await w.settles();
    expect([lengths(w).saved, rows()]).toEqual([expect.closeTo(1), ["cut", "cut"]]);
  });
  it("an edit that never left is undone by taking it off, and leaves nothing", async () => {
    const w = await world();
    await w.cut();
    cut(w, 0);
    await w.rest();
    expect(w.tab.undo()).toBe("taken off");
    await w.settles();
    expect([shown(w.tab.page)?.doc && digest(shown(w.tab.page)!.doc), rows()]).toEqual([digest(plain.doc), []]);
  });
  it("one that may have been made is undone on the screen at once, and on the server when it is back", async () => {
    const w = await world();
    cut(w, 0);
    await w.rest();
    await w.arrives(); // and its answer is lost
    await w.cut();
    expect(w.tab.undo()).toBe("undone");
    await w.rest();
    expect(lengths(w).page).toBeCloseTo(total(plain));
    await w.settles();
    expect(lengths(w).saved).toBeCloseTo(0);
    expect(rows()).toEqual(["cut", "revert:cut"]);
  });
  it("what the server has to work out is given up at once, and edits go on", async () => {
    const w = await world();
    await w.cut();
    cut(w, 0);
    w.tab.hear({ ev: "ask", ask: { id: 900, op: "spread", audio: true } });
    w.tab.box.cut();
    await w.rest();
    w.tab.tick(true); // the next try fails too
    await w.rest();
    expect(whyNotNow(w.tab.page, true)).toBeNull();
    expect(w.tab.page).toMatchObject({ at: "ahead", asks: [] });
  });
});

describe("an answer that does not come", () => {
  it("is asked for again under the same name: the edit is made once", async () => {
    const w = await world();
    cut(w, 0);
    await w.rest();
    await w.arrives();
    await w.timesOut(true);
    expect(lengths(w).page, "and stays on the screen").toBeCloseTo(total(plain) - 0.5);
    await w.settles();
    expect([lengths(w).saved, rows()]).toEqual([expect.closeTo(0.5), ["cut"]]);
  });
  it("nor is it made again by a server started since", async () => {
    const w = await world();
    cut(w, 0);
    await w.rest();
    await w.arrives();
    await w.timesOut(true);
    await w.saves("saved");
    await w.restarts();
    await w.settles();
    expect([lengths(w).saved, rows(), w.tab.box.kept]).toEqual([expect.closeTo(0.5), ["cut"], []]);
  });
  it("a save that landed unheard is found when the project is opened again, and History has its row", async () => {
    const w = await world();
    cut(w, 0);
    await w.rest();
    await w.arrives();
    await w.answers();
    await w.saves("half");
    expect(rows()).toEqual([]);
    await w.settles();
    expect([lengths(w).saved, rows()]).toEqual([expect.closeTo(0.5), ["cut"]]);
  });
  it("one that comes after the server ended in the middle of the save is made then", async () => {
    const w = await world();
    cut(w, 0);
    await w.rest();
    await w.arrives();
    await w.restarts(); // the save had not gone out
    expect(rows(), "History lets go of the row of what is not there").toEqual([]);
    await w.settles();
    expect([lengths(w).saved, rows()]).toEqual([expect.closeTo(0.5), ["cut"]]);
  });
});

describe("with somebody else's edit between", () => {
  const theirs = async (w: World, e: FstEdit) => {
    const { project } = w.server!;
    await w.server!.foreign(buildFstEdits(project, e));
    await w.saves("saved");
  };
  it("an edit goes to its own tape, wherever that is now", async () => {
    const w = await world();
    await w.cut();
    cut(w, 1);
    await w.rest();
    await theirs(w, cutOf(plain, 0, 1, 2));
    await w.settles();
    expect(lengths(w).saved).toBeCloseTo(2.5);
    expect(w.tab.box.kept).toEqual([]);
  });
  it("one with no place left is held and says why; the others are made; dropped, nothing is left", async () => {
    const w = await world();
    await w.cut();
    const held = cut(w, 0, 1, 1);
    cut(w, 1);
    await w.rest();
    await theirs(w, cutOf(plain, 0, 1.5, 1));
    await w.settles();
    expect(w.tab.box.heldBack.map((k) => [k.id, k.held?.how, k.held?.error])).toEqual([[held, "conflict", "part of it is already taken out"]]);
    expect(lengths(w).saved).toBeCloseTo(1.5);
    expect(w.tab.page.at).toBe("level");
    await w.reloadTab();
    expect(w.tab.box.heldBack, "it is still there after a reload").toHaveLength(1);
    w.tab.box.drop(held);
    await w.settles();
    expect([w.tab.box.kept.length, w.store.size]).toEqual([0, 0]);
  });
  it("an undo of an edit that could not be made leaves neither to ask about", async () => {
    const w = await world();
    cut(w, 0, 1, 1);
    await w.rest();
    await w.cut();
    expect(w.tab.undo()).toBe("undone");
    await w.rest();
    w.wire = [];
    await theirs(w, cutOf(plain, 0, 1.5, 1));
    await w.settles();
    expect([w.tab.box.kept, lengths(w).saved]).toEqual([[], expect.closeTo(1)]);
  });
  it("one the save gate refuses is held for that, and the next one is made without it", async () => {
    const w = await world();
    cut(w, 0);
    await w.rest();
    await w.arrives();
    await w.saves("refused");
    await w.settles();
    expect(w.tab.box.heldBack.map((k) => k.held)).toEqual([{ how: "lost", error: "the save gate refuses it" }]);
    cut(w, 1);
    await w.settles();
    expect(lengths(w).saved).toBeCloseTo(0.5);
  });
});

describe("an edit the server cannot read", () => {
  it("is held, and an undo of it does not wait for it for ever", async () => {
    const w = await world();
    const id = w.tab.edit({ op: "space", comp: COMP, at: { before: clips(plain)[1].id }, seconds: 1 as never }, { comp: COMP });
    expect(id).not.toBeNull();
    await w.rest();
    await w.cut();
    expect(w.tab.undo()).toBe("undone");
    await w.settles();
    expect([w.tab.box.kept, w.tab.page.at]).toEqual([[], "level"]);
  });
});

describe("the server's record of them", () => {
  const post = (w: World, more: object) => {
    return w.server!.post("/edit/cut", { ...cutOf(plain, 0), id: "x:1", base: w.server!.head.hash, ...more });
  };
  it("another edit under the same name is refused, not answered for the first", async () => {
    const w = await world();
    expect(await post(w, {})).toMatchObject({ ok: { op: "cut" } });
    expect(await post(w, { s1: asRef(3) })).toMatchObject({ status: 409, payload: { fate: "conflict" } });
  });
  it("one whose forerunner the server does not have is sent back for that", async () => {
    const w = await world();
    expect(await post(w, { after: "x:0" })).toMatchObject({ status: 409, payload: { fate: "again" } });
    expect(await post(w, {}), "and may come again").toMatchObject({ ok: { op: "cut" } });
  });
  it("lines cut short by the end of the server are passed over", async () => {
    const w = await world();
    await post(w, {});
    await w.rest();
    await w.saves("saved");
    await new Promise((r) => setTimeout(r, 20));
    fs.appendFileSync(ledgerFile(PROJECT), '{"saving":[{"id":"x:');
    await w.restarts();
    expect(await post(w, { base: "of old" })).toMatchObject({ ok: { saved: true } });
  });
  it("a deed with a field that makes no sense is refused whole", () => {
    const run = { ref: "r", tape: { t: [[1, 2]] }, clip: "c", alone: true, whole: false };
    expect(readDeed({ kind: "cut", comp: "c", runs: [run] })).toEqual({ kind: "cut", comp: "c", runs: [run] });
    const bad: unknown[] = [{ ...run, tape: { t: [[2, 1]] } }, { ...run, tape: {} }, { ...run, tape: { t: [[1, null]] } }, { ...run, alone: 1 }, { ...run, ref: "" }];
    for (const b of bad) expect(readDeed({ kind: "cut", comp: "c", runs: [run, b] })).toBeUndefined();
    expect([readDeed({ kind: "cut", comp: "c", runs: [] }), readDeed({ kind: "revert", undoes: "x", of: {} }), readDeed(null)]).toEqual([undefined, undefined, undefined]);
  });
});

describe("whatever happens, in any order", () => {
  it("alone: the document is the one the same edits leave online", async () => {
    const t = await walks(docs, 14, { foreign: false });
    expect(t).toMatchObject({ wrong: [], held: 0 });
    expect(t.saved).toBeGreaterThan(15);
  });
  it("with others: each edit is in the document or held, and none is gone", async () => {
    const t = await walks(docs, 10, { foreign: true });
    expect(t.wrong).toEqual([]);
    expect([t.saved > t.held, t.saved]).toEqual([true, expect.any(Number)]);
  });
});
