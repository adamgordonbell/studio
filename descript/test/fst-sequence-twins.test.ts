/**
 * fst-sequence-twins.test.ts — the editor over two sequences that play the same recordings.
 *
 * The fixture gets a twin (test/ui-edit-twins.ts): a second sequence over the same two
 * recordings, with the same track names, and a composition that plays it. The server works
 * within the sequence the open composition plays (lib/sequence-twins.ts). Through the server's
 * routes, in this process (test/fst-app.ts): opening a composition on each twin, its problems list, its track audio, and an edit
 * with its undo all stay within that twin.
 */

import { fstApp, type TestApp } from "./fst-app.js";
import { afterAll, beforeAll, beforeEach, describe, expect, test as vitest } from "vitest";
import { COMP, SETTLE, editState, type Api, type LintIssue } from "./fst-e2e-helpers.js";
import { writeGeneratedFixture } from "./ui-edit-bleed.js";
import { tierDoc } from "./ui-edit-slice.js";
import { TWIN, withTwin } from "./ui-edit-twins.js";
import type { DescriptDocument, SequenceScope } from "../lib/types.js";

let app: TestApp;
beforeAll(async () => {
  app = await fstApp(writeGeneratedFixture("slice-twins", withTwin(tierDoc())), COMP);
}, 60_000);
afterAll(() => app?.close());
beforeEach(() => app.reset(), 60_000);
const test = (name: string, run: (o: { request: Api }) => Promise<void>) => vitest(name, () => run({ request: app }), 120_000);

type Doc = { seq: number; doc: DescriptDocument; scope?: SequenceScope; scopeProblem?: string };
type Row = LintIssue & { compName?: string; srcStart?: number; srcEnd?: number };

const q = (comp: string) => encodeURIComponent(comp);
const open = async (request: Api, comp: string): Promise<Doc> => (await request.get(`/doc?comp=${q(comp)}`, { timeout: SETTLE })).json();
const lint = async (request: Api, comp: string): Promise<Row[]> =>
  ((await (await request.get(`/lint?comp=${q(comp)}`, { timeout: SETTLE })).json()).issues as Row[]).filter((i) => !i.resolved);
const peaks = async (request: Api, query: string): Promise<number[][]> => (await request.get(`/peaks?s0=5700&s1=5800&n=400&${query}`)).json();

/** Each sequence's combined ref, by the composition that plays it. */
function sequenceOf(doc: DescriptDocument, comp: string): string {
  const c = doc.compositions.find((x) => x.name === comp)!;
  const refs = new Set(c.timeline.superTau.taus.map((t) => t.audioSegment?.mediaRefId));
  return doc.mediaLibrary.mediaRefs.find((r) => (r.audio?.trackSceneIds?.length ?? 0) > 0 && refs.has(r.id))!.id;
}
/** One sequence's track scenes, as JSON. */
function scenesOf(doc: DescriptDocument, seqRef: string): string {
  const ids = new Set(doc.mediaLibrary.mediaRefs.find((r) => r.id === seqRef)!.audio!.trackSceneIds!);
  return JSON.stringify((doc.sequenceScenes ?? []).filter((s) => ids.has(s.id)));
}

describe("FST over sequence twins", () => {
  test("each composition opens its own sequence, and the problems list is that sequence's", async ({ request }) => {
    const a = await open(request, COMP);
    const oldRef = sequenceOf(a.doc, COMP);
    const newRef = sequenceOf(a.doc, TWIN);
    expect(oldRef).not.toBe(newRef);
    expect(a.scope).toEqual({ sequenceRefIds: [oldRef] });
    expect(a.scopeProblem).toBeUndefined();

    const rowsA = await lint(request, COMP);
    // the fixture's own list: its two cuts through a sound, once each, and nothing of the twin's composition
    expect(rowsA.filter((i) => i.rule === "tau-cut-sound")).toHaveLength(2);
    expect(new Set(rowsA.map((i) => JSON.stringify(i))).size, "no row twice").toBe(rowsA.length);
    expect(rowsA.some((i) => i.compName === TWIN)).toBe(false);

    const b = await open(request, TWIN);
    expect(b.scope).toEqual({ sequenceRefIds: [newRef] });
    const rowsB = await lint(request, TWIN);
    // the twin plays its recordings whole: none of the old sequence's cuts
    expect(rowsB.filter((i) => i.rule === "tau-cut-sound")).toHaveLength(0);
    expect(rowsB.some((i) => i.compName === COMP || i.compName === `${COMP}-orig`)).toBe(false);

    // back again: the same list as the first time
    await open(request, COMP);
    expect(await lint(request, COMP)).toEqual(rowsA);
  });

  test("track audio: the open sequence's tracks, on its own clock", async ({ request }) => {
    const a = await open(request, COMP);
    const newRef = sequenceOf(a.doc, TWIN);
    // the old sequence's first track is edited in this window: its sequence clock is not the file's
    const editedA = await peaks(request, "track=0");
    expect(editedA).not.toEqual(await peaks(request, "track=0&raw=1"));

    await open(request, TWIN);
    // the twin plays each recording whole, so its sequence clock IS the file's — through its ref,
    // and through the default lanes (no ref), which are the open sequence's now
    for (const k of [0, 1]) {
      const raw = await peaks(request, `track=${k}&raw=1`);
      expect(await peaks(request, `ref=${newRef}&track=${k}`)).toEqual(raw);
      expect(await peaks(request, `track=${k}`)).toEqual(raw);
    }

    await open(request, COMP);
    expect(await peaks(request, "track=0")).toEqual(editedA);
  });

  test("an edit in the twin, and its undo, touch only the twin", async ({ request }) => {
    const d0 = await open(request, TWIN);
    const oldRef = sequenceOf(d0.doc, COMP);
    const newRef = sequenceOf(d0.doc, TWIN);
    const old0 = scenesOf(d0.doc, oldRef);
    const new0 = scenesOf(d0.doc, newRef);
    const raw0 = await peaks(request, `ref=${newRef}&track=0&raw=1`);

    // silence adam's "Yeah" (the fixture's first cut-sound row) on the twin's track
    const r = await request.post("/edit/redact", { data: { clock: "track", track: { by: "name", name: "adam" }, s0: 5725.294, s1: 5725.393, comp: TWIN } });
    expect(r.ok(), await r.text()).toBeTruthy();
    expect((await editState(request)).avail?.undo).toBe(true);

    const d1 = await open(request, TWIN);
    expect(scenesOf(d1.doc, oldRef), "the old sequence is untouched").toBe(old0);
    expect(scenesOf(d1.doc, newRef), "the twin is edited").not.toBe(new0);
    expect(await peaks(request, `ref=${newRef}&track=0`), "the twin's lane draws the silence").not.toEqual(raw0);
    const hist = async (comp: string) => (await (await request.get(`/history?comp=${q(comp)}`)).json()).entries as unknown[];
    expect((await hist(TWIN)).length).toBeGreaterThan(0);

    // in the old sequence there is nothing to undo: the twin's row is not its row
    expect(await hist(COMP)).toHaveLength(0);
    await open(request, COMP);
    expect((await editState(request)).avail?.undo).toBe(false);
    expect((await request.post("/undo", { data: { comp: COMP } })).ok()).toBeTruthy();
    await editState(request);
    const d2 = await open(request, TWIN);
    expect(scenesOf(d2.doc, newRef), "an undo in the old sequence leaves the twin's edit").toBe(scenesOf(d1.doc, newRef));

    // the undo in the twin puts it back exactly, and the old sequence never moved
    expect((await request.post("/undo", { data: { comp: TWIN } })).ok()).toBeTruthy();
    await editState(request);
    const d3 = await open(request, TWIN);
    expect(scenesOf(d3.doc, newRef)).toBe(new0);
    expect(scenesOf(d3.doc, oldRef)).toBe(old0);
    expect(await peaks(request, `ref=${newRef}&track=0`)).toEqual(raw0);
  });
});
