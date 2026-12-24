/**
 * An edit in the editor that leaves damage the save gate refuses (cli/fst/write-pipeline.ts), asked of the
 * server in this process: where the rule's repair clears it, the edit is saved with it as one write, says so,
 * and one undo gives the document back to the byte; where it does not, nothing is saved and the command line
 * says that nothing was done.
 *
 * No edit of ours is known to make such damage, so the damage is put into what one edit made.
 */
import { asTrackName, trackByName } from "../lib/id-types.js";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fstApp, type TestApp } from "./fst-app.js";
import { CUT as COMP, clipsOf } from "./edit-table-fixtures.js";
import { DAMAGE, whole } from "./gate-damage.js";
import { writeGeneratedFixture } from "./ui-edit-bleed.js";
import type { BannerNote, EditStateResponse } from "../lib/fst/routes.js";
import type { SwapPart } from "../lib/store/swap-parts.js";

/** What is put into the next write, and the edits of that write. */
const spoil = vi.hoisted(() => ({ parts: null as unknown, edits: null as unknown }));
vi.mock("../lib/audio/resolve-energy.js", async (real) => ({ ...(await real<object>()), resolveProjectEnergy: async () => new Map(), resolveTrackEnergyAsync: async () => [] })); // the fixture has no audio
vi.mock("../lib/fst/write-plan.js", async (real) => {
  const m = await real<typeof import("../lib/fst/write-plan.js")>();
  return { ...m, planWrite: (...a: Parameters<typeof m.planWrite>) => {
    const p = m.planWrite(...a);
    if (spoil.parts && !("snapshot" in p)) spoil.edits = p.edits;
    return p;
  } };
});
vi.mock("../lib/store/apply-edits.js", async (real) => {
  const m = await real<typeof import("../lib/store/apply-edits.js")>();
  const { swapPartsIn } = await import("../lib/store/swap-parts.js");
  const { resolveProject } = await import("../lib/resolve-project.js");
  return { ...m, applyEdits: (...a: Parameters<typeof m.applyEdits>) => {
    const made = m.applyEdits(...a);
    if (!spoil.parts || a[1] !== spoil.edits) return made;
    const doc = structuredClone(made.doc);
    swapPartsIn(doc, spoil.parts as SwapPart[]);
    spoil.parts = null;
    return resolveProject(doc);
  } };
});

const app: TestApp = await fstApp(writeGeneratedFixture("whole", whole()), COMP);
const server = http.createServer((req, res) => void app.app.handle(req, res));
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
process.env.FST_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const { partsBetween } = await import("../lib/store/swap-parts.js");
const { onProject } = await import("../cli/fst-client.js");
const { acting } = await import("../cli/acting.js");
const { make } = await import("../cli/fst-ops.js");
await onProject("mute", { project: app.backend.projectId, comp: COMP }, { comp: true });
afterAll(() => {
  server.close();
  app.close();
});
beforeEach(() => app.reset());

const bytes = () => JSON.stringify(app.app.pipeline.session.doc);
const settled = async () => (await (await app.get("/edit-state?settled=1")).json()) as EditStateResponse;
const damageNext = (name: string) => { spoil.parts = partsBetween(whole(), DAMAGE[name].make()); };
const trim = async (more = {}) => {
  const res = await app.post("/edit/trim", { data: { comp: COMP, tauId: clipsOf(whole())[2].id, edge: "end", toCompTime: 13.5, ...more } });
  expect(res.ok(), await res.text()).toBe(true);
  return (await res.json()) as { mended?: string[]; hash?: string };
};
const names = (mends: boolean) => Object.keys(DAMAGE).filter((n) => DAMAGE[n].mends === mends);

describe("damage that the rule's repair clears", () => {
  it.each(names(true))("%s: saved with the edit, and taken back with it", async (name) => {
    const before = bytes();
    damageNext(name);
    await trim();
    const { last } = await settled();
    expect(last).toMatchObject({ ok: true, did: true, mended: [expect.any(String)] });
    expect(last!.receipt).toMatchObject({ left: [], did: { also: expect.arrayContaining(last!.mended!) as unknown } });
    expect(last!.receipt!.noUndo).toBeUndefined();
    const after = bytes();
    expect(JSON.stringify(app.app.pipeline.saved.doc), "the backend has it").toBe(after);
    const { entries } = (await (await app.get(`/history?comp=${COMP}`)).json()) as { entries: { message: string }[] };
    expect(entries[0].message).toContain(` · also: ${last!.mended![0]}`);

    await app.post("/undo");
    expect((await settled()).last).toMatchObject({ ok: true, did: true });
    expect(bytes()).toBe(before);
    await app.post("/redo");
    expect((await settled()).last).toMatchObject({ ok: true, did: true });
    expect(bytes()).toBe(after);
    await app.post("/undo");
    await settled();
    expect(bytes()).toBe(before);
  });

  it("tells the page that made the edit itself what was mended", async () => {
    damageNext("cards the wrong way round");
    expect(await trim({ baseSeq: app.app.pipeline.session.seq })).toMatchObject({ mended: ["1 list of cards or headings put in order"] });
    expect(await trim({ baseSeq: app.app.pipeline.session.seq, toCompTime: 13 })).not.toHaveProperty("mended");
    await settled();
  });
});

describe("damage that it does not", () => {
  it.each(names(false))("%s: the edit is undone, says why, and leaves no row", async (name) => {
    const before = bytes();
    damageNext(name);
    await trim();
    const { last } = await settled();
    expect(last).toMatchObject({ ok: false });
    expect(last!.error).toMatch(/^⚠ edit undone: Descript would refuse the project · /);
    expect(bytes()).toBe(before);
    expect(await (await app.get(`/history?comp=${COMP}`)).json()).toMatchObject({ entries: [] });
  });

  it("on the command line: the refusal, and that nothing was done", async () => {
    damageNext("two clips of one id");
    const mute = acting(COMP, {}, async () => void (await make("redact", { track: trackByName(asTrackName("Host")), s0: 1, s1: 1.2, clock: "seq", comp: COMP }, "mute")));
    await expect(mute).rejects.toThrow(/^mute refused: ⚠ edit undone: Descript would refuse the project · .*two things have one id\n[^]*\nNothing was done\.$/);
  });
});

describe("damage the project had when it was opened", () => {
  const open = async (name: string) => {
    const fixture = await fstApp(writeGeneratedFixture("damaged", DAMAGE[name].make()), COMP);
    onTestFinished(() => fixture.close());
    const json = async <T>(r: Promise<{ json(): Promise<unknown> }>) => (await (await r).json()) as T;
    return {
      ...fixture,
      damage: async () => (await json<{ damage: BannerNote | null }>(fixture.get(`/doc?comp=${COMP}`))).damage,
      last: async () => (await json<EditStateResponse>(fixture.get("/edit-state?settled=1"))).last,
      bytes: () => JSON.stringify(fixture.app.pipeline.session.doc),
      cut: () => fixture.post("/edit/trim", { data: { comp: COMP, tauId: clipsOf(whole())[2].id, edge: "end", toCompTime: 13.5 } }),
    };
  };
  const repairable = Object.keys(DAMAGE).filter((n) => DAMAGE[n].mends || DAMAGE[n].repairs);

  it.each(repairable)("%s: said on opening, repaired by one write, and brought back by its undo", async (name) => {
    const a = await open(name), stops = DAMAGE[name].old === "refused";
    const said = await a.damage();
    expect(said).toMatchObject({ repair: true, why: expect.stringMatching(/^Repair: 1 .*\.\nIt is one write: undo takes it back\.$/) as string });
    expect(said!.message).toMatch(stops ? /^\d problems? that stops? saving$/ : /saving works$/);
    expect(await (await a.get("/")).text(), "in the page as it opens").toContain(said!.message);
    if (stops && name !== "cards the wrong way round") { // an edit puts the cards of its composition in order itself
      const before = a.bytes();
      await a.cut();
      const lost = await a.last();
      expect(lost).toMatchObject({ ok: false, error: expect.stringMatching(/^⚠ edit undone: \d problems? the project already had stops? every save$/) as string });
      expect(lost!.why).toMatch(/\nRepair it: press Repair in the notice at the top, or run descript lint \S+ --fix --save-gate/);
      expect(a.bytes()).toBe(before);
    }
    const damaged = a.bytes();
    await a.post("/edit/repair", { data: {} });
    expect(await a.last()).toMatchObject({ ok: true, op: "repair", did: true, mended: [expect.any(String)] });
    expect(await a.damage()).toBeNull();
    const { avail } = (await (await a.get("/edit-state")).json()) as EditStateResponse;
    expect(avail).toMatchObject({ undo: true });
    expect(avail).not.toHaveProperty("undoPlan");
    await a.post("/undo");
    expect(await a.last()).toMatchObject({ ok: true });
    expect(a.bytes()).toBe(damaged);
    expect(await a.damage()).toEqual(said);
    await a.post("/redo");
    expect(await a.last()).toMatchObject({ ok: true });
    await a.cut();
    expect(await a.last(), "the next edit is saved").toMatchObject({ ok: true, did: true });
  });

  it("with nothing to repair, a repair is refused and there is no notice", async () => {
    expect(((await (await app.get(`/doc?comp=${COMP}`)).json()) as { damage: unknown }).damage).toBeNull();
    await app.post("/edit/repair", { data: {} });
    expect((await settled()).last).toMatchObject({ ok: false, error: "repair: there is nothing here that a repair mends" });
  });
});
