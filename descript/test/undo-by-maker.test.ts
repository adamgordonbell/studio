/**
 * undo-by-maker.test.ts — ⌘Z and ⌘⇧Z reach what was done in the editor, from any of its pages, and never what
 * a command did. The editor's real server, asked as the page asks it and as a command does (cli/fst-client.ts).
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fstApp, type TestApp } from "./fst-app.js";
import { CUT as COMP, FIXTURES, SEQ } from "./edit-table-fixtures.js";
import { writeGeneratedFixture } from "./ui-edit-bleed.js";
import { liveActions, readResolved, type ActionEntry } from "../lib/fst/resolved.js";
import { asTrackName, trackByName } from "../lib/id-types.js";

// the small document has no recordings to hear
vi.mock("../lib/audio/resolve-energy.js", async (real) => ({ ...(await real<object>()), resolveProjectEnergy: async () => new Map(), resolveTrackEnergyAsync: async () => [] }));

const app: TestApp = await fstApp(writeGeneratedFixture("small", FIXTURES.plain()), COMP);
const server = http.createServer((req, res) => void app.app.handle(req, res));
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
vi.stubEnv("FST_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
const { onProject } = await import("../cli/fst-client.js");
const { make } = await import("../cli/fst-ops.js");
const project = app.backend.projectId;
afterAll(() => { server.close(); app.close(); vi.unstubAllEnvs(); });

const state = async () => (await (await app.get("/edit-state?settled=1")).json()) as { avail: { undo: boolean; redo: boolean; undoPlan?: unknown }; last: { ok: boolean; did?: boolean } | null; head: { hash: string } };
const post = async (path: string, data: object = {}) => {
  const r = await app.post(path, { data });
  expect(r.ok(), await r.text()).toBe(true);
  return state();
};
const cut = (s0: number, more: object = {}) => post("/edit/cut", { comp: COMP, tauId: "cut-1", refId: SEQ, s0, s1: s0 + 0.4, ...more });
/** What `descript mute` posts. */
const command = (s0: number) => make("redact", { track: trackByName(asTrackName("Host")), s0, s1: s0 + 0.2, clock: "seq", comp: COMP }, "mute");
const log = () => readResolved(project), live = (e?: ActionEntry) => liveActions(log()).some((x) => x.id === e?.id);

beforeEach(async () => {
  await app.reset();
  await onProject("mute", { project, comp: COMP }, { comp: true });
});

describe("with a command's edit on top of the editor's", () => {
  it("⌘Z takes back the editor's, ⌘⇧Z makes it again, and the command's stays all the while", async () => {
    await cut(1);
    await command(12);
    const [mine, theirs] = log();
    expect([mine.maker, theirs.maker]).toEqual(["editor", { command: "mute" }]);
    expect((await state()).avail).toMatchObject({ undo: true, redo: false, undoPlan: expect.any(Array) });

    expect((await post("/undo")).avail).toMatchObject({ undo: false, redo: true });
    expect([live(mine), live(theirs)]).toEqual([false, true]);
    expect((await post("/undo")).last, "nothing of the editor's is left").toMatchObject({ ok: true, did: false });
    expect([live(mine), live(theirs)]).toEqual([false, true]);

    expect((await post("/redo")).avail).toMatchObject({ undo: true, redo: false });
    expect([live(mine), live(theirs)]).toEqual([true, true]);
  });

  it("the page's undo of its own edit by name, sent late, is of that edit", async () => {
    const { hash } = (await state()).head;
    const r = await app.post("/edit/cut", { data: { comp: COMP, tauId: "cut-1", refId: SEQ, s0: 1, s1: 1.4, id: "page:1", base: hash, projectId: project } });
    const left = ((await r.json()) as { hash: string }).hash;
    await command(12);
    const [mine, theirs] = log();
    await post("/undo", { id: "page:2", base: left, undoes: "page:1", projectId: project });
    expect([live(mine), live(theirs)]).toEqual([false, true]);
    expect(log().at(-1)).toMatchObject({ reverts: mine.id, maker: "editor" });
  });
});

it("a command's edits alone: neither key does anything, and the buttons are off", async () => {
  await command(1);
  const { avail, head } = await state();
  expect(avail).toMatchObject({ undo: false, redo: false });
  for (const key of ["/undo", "/redo"]) expect((await post(key)).last).toMatchObject({ ok: true, did: false });
  expect((await state()).head.hash).toBe(head.hash);
});

it("an edit from another page, and from before the project was loaded again, is the editor's too", async () => {
  await cut(1, { id: "one-page:1" });
  await cut(2, { id: "another-page:1" });
  await app.post("/reload");
  expect((await state()).avail).toMatchObject({ undo: true });
  await post("/undo");
  await post("/undo");
  expect(log().slice(0, 2).map(live)).toEqual([false, false]);
});

it("a row that does not say who made it is nobody's", async () => {
  await cut(1, { maker: undefined });
  expect(log()[0].maker).toBeUndefined();
  expect((await state()).avail).toMatchObject({ undo: false });
});

it("↩ on a command's row is the editor's edit: ⌘Z puts the command's back", async () => {
  await command(1);
  const [theirs] = log();
  await post("/edit/revert", { id: theirs.id });
  expect(live(theirs)).toBe(false);
  await post("/undo");
  expect(live(theirs)).toBe(true);
});

it("all that one command writes is one run", async () => {
  await command(1);
  await command(2);
  await onProject("mute", { project, comp: COMP }, { comp: true }); // the next one
  await command(3);
  const runs = log().map((e) => e.runStamp?.id);
  expect(runs[0]).toBe(runs[1]);
  expect(runs[2]).not.toBe(runs[0]);
});

describe("a command's run", () => {
  type Row = { op: string; entryId?: string; batch?: { id: string; by: string; of: number }; revert?: { ok: boolean } };
  const history = async () => ((await (await app.get(`/history?comp=${COMP}`)).json()) as { entries: Row[] }).entries;
  const threeMutes = async () => {
    for (const s0 of [1, 3, 6]) await command(s0);
    const rows = log().slice(-3);
    return { rows, run: rows[0].runStamp?.id ?? "" };
  };

  it("is taken back as one write, which History shows as a run and takes back; ⌘Z takes back all of that undo", async () => {
    await cut(1);
    const { hash } = (await state()).head, { rows, run } = await threeMutes(), full = (await state()).head.hash;
    expect((await history()).map((e) => e.batch)).toEqual([...rows.map(() => ({ id: run, by: "mute", of: 3 })), undefined]);

    const undone = await post("/edit/revert", { run });
    expect([undone.head.hash, undone.last?.ok]).toEqual([hash, true]);
    expect(rows.map(live)).toEqual([false, false, false]);
    const back = (await history())[0].batch;
    expect(back).toMatchObject({ by: "↩ mute", of: 3 });

    expect((await post("/undo")).head.hash, "⌘Z: the whole run is there again").toBe(full);
    expect((await post("/redo")).head.hash, "⌘⇧Z: and gone").toBe(hash);
    expect((await post("/undo")).head.hash).toBe(full);
    // the next ⌘Z is of the editor's own cut, under the run
    await post("/undo");
    expect([live(log()[0]), ...rows.map(live)]).toEqual([false, true, true, true]);
  });

  it("the undo is taken back from History too, by its own run", async () => {
    const { rows, run } = await threeMutes(), full = (await state()).head.hash;
    await post("/edit/revert", { run });
    expect((await post("/edit/revert", { run: (await history())[0].batch?.id })).head.hash).toBe(full);
    expect(rows.map(live)).toEqual([true, true, true]);
    expect((await history())[0].batch).toMatchObject({ by: "↪ mute", of: 3 });
  });

  it("one row of it goes by itself, and the rest with the run; a run that is gone, or never was, is refused", async () => {
    const { rows, run } = await threeMutes();
    await post("/edit/revert", { id: rows[1].id });
    expect(rows.map(live)).toEqual([true, false, true]);
    await post("/edit/revert", { run });
    expect(rows.map(live)).toEqual([false, false, false]);
    expect((await post("/edit/revert", { run })).last).toMatchObject({ ok: false, error: expect.stringMatching(/already undone/) as string });
    expect((await post("/edit/revert", { run: "nobody" })).last).toMatchObject({ ok: false, error: expect.stringMatching(/no such run/) as string });
  });
});
