/**
 * fst-server-api.test.ts — what an edit does on the server, asked through its routes in this process
 * (test/fst-app.ts): the row clears on relint, undo, redo and revert come back, History is in order, and
 * what happens to an edit that cannot be saved.
 *
 * The requests are the ones the buttons send (client/edits-controller.ts); that the buttons send them is
 * the browser suite's (fst-edit-ui.spec.ts), and that they arrive over a port fst-server-http.spec.ts's.
 */
import type { Place } from "../lib/place.js";
import { fstApp, type TestApp } from "./fst-app.js";
import { afterAll, beforeAll, beforeEach, describe, expect, test as vitest } from "vitest";
import { writeGeneratedFixture } from "./ui-edit-bleed.js";
import { tierDoc } from "./ui-edit-slice.js";
import * as INV from "./fst-edit-invariants.js";
import { formatTime } from "../lib/utils.js";
import { readResolved } from "../lib/fst/resolved.js";
import { runsOf } from "../lib/fst/runs.js";
import { isWriteOf, type WriteName } from "../lib/fst/write-request.js";
import type { EditStateResponse, FindingRow, LastWrite, LevelResponse, LintResponse } from "../lib/fst/routes.js";
import { COMP, PROJECT, SETTLE, getLintRows, editState, redactOthers, freeFillers, type Api, type LintIssue, type HistEntry } from "./fst-e2e-helpers.js";

let app: TestApp;
beforeAll(async () => {
  app = await fstApp(writeGeneratedFixture("slice", tierDoc()), COMP);
}, 60_000);
afterAll(() => app?.close());
beforeEach(() => app.reset(), 60_000);
const test = (name: string, run: (o: { request: Api }) => Promise<void>) => vitest(name, () => run({ request: app }), 120_000);
const inject = (_: Api, i: Parameters<TestApp["inject"]>[0]) => app.inject(i);

/** A raw /lint row with the fields the edit requests need. */
type Raw = LintIssue & { raw?: Place; srcEnd?: number; seqStart?: number; seqEnd?: number; tauId?: string; refId?: string };

async function openRows(request: Api): Promise<Raw[]> {
  const d = await (await request.get(`/lint?comp=${COMP}`, { timeout: SETTLE })).json();
  return (d.issues as Raw[]).filter((i) => !i.resolved);
}
async function resolvedRow(request: Api, op: string): Promise<LintIssue | undefined> {
  const d = await (await request.get(`/lint?comp=${COMP}`, { timeout: SETTLE })).json();
  return (d.issues as LintIssue[]).find((i) => i.resolved && i.resolvedOp === op && i.entryId);
}

/** The redact request (what a mute row's Redact button sends): silence one track over a span, in
 *  source time. The fixture's two tau-cut-sound rows are cuts through the other speaker's "Yeah"
 *  (on adam's and on don's track); neither offers a mute (the sequence carries both words, and a
 *  spread is offered instead), so the request is made over the first row's own span directly.
 *  Silencing the sound at the cut takes it away, and its row clears. */
async function redactFirstLoudCut(request: Api): Promise<void> {
  const r = (await openRows(request)).find((i) => i.rule === "tau-cut-sound");
  expect(r, "a cut-sound row").toBeTruthy();
  const res = await request.post("/edit/redact", { data: { clock: "track", track: { by: "name", name: r!.speaker }, s0: r!.srcStart, s1: r!.srcEnd } });
  expect(res.ok(), await res.text()).toBeTruthy();
}

/** A free filler's Remove button: excise its span from its clip (the clip is a hint; the server
 *  re-resolves by span on the row's ref). */
async function cutFirstFreeFiller(request: Api): Promise<void> {
  const r = (await openRows(request)).find((i) => i.rule === "tau-filler" && i.category === "free");
  expect(r, "a free filler row").toBeTruthy();
  const res = await request.post("/edit/cut", {
    data: { comp: COMP, tauId: r!.tauId, refId: r!.refId, s0: r!.seqStart ?? r!.srcStart, s1: r!.seqEnd ?? r!.srcEnd },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
}

const loudCuts = async (request: Api) => (await openRows(request)).filter((i) => i.rule === "tau-cut-sound").length;
const fillers = async (request: Api) => freeFillers(await getLintRows(request)).length;

describe("FST write path", () => {
  test("a relint that reused findings is checked by a full one when the server is quiet, and agrees", async ({ request }) => {
    const lintCheck = async () => (await (await request.get("/status")).json()).lintCheck as { checked: number; mismatches: number };
    const before = await lintCheck();
    // a composition edit: the sequence-reading rules' findings are kept (cli/fst/lint-plane.ts)
    await cutFirstFreeFiller(request);
    await expect.poll(() => fillers(request), { timeout: SETTLE }).toBe(2);
    await expect.poll(async () => (await lintCheck()).checked, { timeout: SETTLE }).toBeGreaterThan(before.checked);
    expect((await lintCheck()).mismatches).toBe(before.mismatches);
  });

  test("redact the sound at a cut: the row clears; revert re-opens it, no text-drift after either, and the revert is itself undoable", async ({ request }) => {
    expect(await loudCuts(request), "fixture has 2 cuts through a sound").toBe(2);
    expect(redactOthers(await getLintRows(request)), "neither offers a mute: the sequence carries both words").toHaveLength(0);
    await redactFirstLoudCut(request);
    await expect.poll(() => loudCuts(request), { timeout: SETTLE }).toBe(1);
    expect(INV.noTextDrift(await getLintRows(request)).ok, "no text-drift after redact").toBeTruthy();
    // the resolved entry surfaces on /lint with a live guard verdict + revert handle
    await expect.poll(async () => (await resolvedRow(request, "redact"))?.revert?.ok === true, { timeout: SETTLE }).toBe(true);
    const row = await resolvedRow(request, "redact");
    expect((await request.post("/edit/revert", { data: { id: row!.entryId } })).ok()).toBeTruthy();
    // relint re-detects the cut through the sound: the finding re-opens, no explicit unresolve state anywhere
    await expect.poll(() => loudCuts(request), { timeout: SETTLE }).toBe(2);
    expect(INV.noTextDrift(await getLintRows(request)).ok, "no text-drift after revert").toBeTruthy();
    // the revert is an ordinary forward edit: one undo re-applies the redact
    await request.post("/undo", { data: {} });
    await expect.poll(() => loudCuts(request), { timeout: SETTLE }).toBe(1);
  });

  test("cut a free filler: the row clears; revert re-opens it, no text-drift after either; tau-id-unique + track-sync stay at baseline", async ({ request }) => {
    // the fixture carries pre-existing structural findings; the revert must not add to them
    const structural = async (): Promise<number> =>
      (await openRows(request)).filter((i) => i.rule === "tau-id-unique" || i.rule === "track-sync").length;
    const baseline = await structural();
    expect(await fillers(request), "fixture has 3 free fillers").toBe(3);
    await cutFirstFreeFiller(request);
    await expect.poll(() => fillers(request), { timeout: SETTLE }).toBe(2);
    expect(INV.noTextDrift(await getLintRows(request)).ok, "no text-drift after filler removal").toBeTruthy();
    await expect.poll(async () => (await resolvedRow(request, "cut"))?.revert?.ok === true, { timeout: SETTLE }).toBe(true);
    const row = await resolvedRow(request, "cut");
    expect((await request.post("/edit/revert", { data: { id: row!.entryId } })).ok()).toBeTruthy();
    await expect.poll(() => fillers(request), { timeout: SETTLE }).toBe(3);
    expect(await structural(), "no NEW tau-id-unique / track-sync findings after cut revert").toBe(baseline);
    expect(INV.noTextDrift(await getLintRows(request)).ok, "no text-drift after cut revert").toBeTruthy();
    await request.post("/undo", { data: {} });
    await expect.poll(() => fillers(request), { timeout: SETTLE }).toBe(2);
  });

  test("history: the action log lists newest first, with provenance and a revert verdict", async ({ request }) => {
    await redactFirstLoudCut(request);
    const hist = async (): Promise<HistEntry[]> => (await (await request.get(`/history?comp=${COMP}`)).json()).entries;
    await expect.poll(async () => (await hist())[0]?.op, { timeout: SETTLE }).toBe("redact");
    await cutFirstFreeFiller(request);
    await expect.poll(async () => (await hist())[0]?.op, { timeout: SETTLE }).toBe("cut");
    const entries = await hist();
    expect(entries.map((e) => e.op).slice(0, 2), "newest first").toEqual(["cut", "redact"]);
    expect(entries[1].kind).toBe("resolve");
    expect(entries[1].revert?.ok).toBe(true);
    const stamps = entries.map((e) => e.at ?? "");
    expect([...stamps].sort().reverse(), "timestamps descend").toEqual(stamps);
  });

  // Redo means "reverse the newest live row that undo created" — so a fresh unrelated edit does
  // NOT discard the pending redo branch the way clearing a stack did (the snapshot redo stack and
  // /clear-redo were deleted in the item-6 consolidation). Pinned on `avail`, the log's answer.
  test("redo branch: an undo makes redo available, and a later edit does not discard it", async ({ request }) => {
    await redactFirstLoudCut(request);
    await expect.poll(() => loudCuts(request), { timeout: SETTLE }).toBe(1);
    await request.post("/undo", { data: {} });
    await expect.poll(async () => (await editState(request)).avail.redo, { timeout: SETTLE }).toBe(true);
    // a DIFFERENT edit leaves that redo target standing
    await cutFirstFreeFiller(request);
    await expect.poll(() => fillers(request), { timeout: SETTLE }).toBe(2);
    expect((await editState(request)).avail.redo, "a forward edit does not discard the redo branch").toBe(true);
    // undo the fresh edit, then redo: it re-applies exactly that edit (the newest live undo row)
    await request.post("/undo", { data: {} });
    await expect.poll(() => fillers(request), { timeout: SETTLE }).toBe(3);
    expect((await request.post("/redo", { data: {} })).ok(), "/redo re-applies the undone edit").toBeTruthy();
    await expect.poll(() => fillers(request), { timeout: SETTLE }).toBe(2);
  });

  // A queued write is answered before it is worked out, so a refusal reaches the client only as
  // /edit-state's `last`, which it matches to its own write (edits-controller roundTrip).
  test("a refused spread and a refused revert come back in `last` as that write's refusal", async ({ request }) => {
    const refusal = async (path: string, data: object, name: WriteName): Promise<void> => {
      const res = await request.post(path, { data });
      expect(await res.json(), "accepted at enqueue").toMatchObject({ ok: true, queued: true });
      const last = (await (await request.get("/edit-state", { timeout: SETTLE })).json()).last as LastWrite;
      expect(last.ok, `${path} refused`).toBe(false);
      expect(last.error).toBeTruthy();
      expect(isWriteOf(last.op, name), `"${last.op}" is a ${name}`).toBe(true);
    };
    await refusal("/edit/spread", { first: "adam", second: "nobody", s0: 1, s1: 2 }, "spread");
    await refusal("/edit/revert", { id: "no-such-row" }, "revert");
  });

  test("a track that is no number is refused, not answered with every track's sound", async ({ request }) => {
    for (const route of ["peaks", "audition"]) expect((await request.get(`/${route}?comp=${COMP}&track=abc&s0=0&s1=1`)).status(), route).toBe(400);
  });

  test("/level: a mute is silent as edited and still there as recorded; elsewhere it is what /peaks reads", async ({ request }) => {
    const r = (await openRows(request)).find((i) => i.rule === "tau-cut-sound")!;
    const get = async (url: string) => (await request.get(url)).json();
    const at = (await get(`/level?comp=${COMP}&s0=${r.srcStart}&s1=${r.srcEnd}&step=1&speaker=${r.speaker}`)) as LevelResponse;
    expect(at.speakers[0].silences).toEqual([]);
    await redactFirstLoudCut(request);
    await editState(request);
    const [s0, s1] = [r.srcStart! - 1, r.srcEnd! + 1];
    const got = (await get(`/level?comp=${COMP}&s0=${s0}&s1=${s1}&step=${(s1 - s0) / 20}`)) as LevelResponse;
    const k = got.speakers.findIndex((t) => t.speaker === r.speaker);
    expect(got.speakers[k].silences).toEqual([{ from: expect.closeTo(r.srcStart!, 2) as number, to: expect.closeTo(r.srcEnd!, 2) as number, kind: "muted", edited: 0, recorded: at.speakers[0].peak.edited }]);
    expect(at.speakers[0].peak.edited).toBeGreaterThan(0);
    const peaks = (await get(`/peaks?track=${k}&s0=${s0}&s1=${s1}&n=20&mode=rms`)) as [number, number][];
    for (const [i, [, rms]] of peaks.entries()) expect(got.speakers[k].edited[i]).toBeCloseTo(rms, 2);
  });

  test("an overdub's lane is not given the first speaker's labels", async ({ request }) => {
    const lane = async (ref: string) => ((await (await request.get(`/labels?comp=${COMP}&track=0${ref}`)).json()) as { labels: unknown[] }).labels.length;
    expect([(await lane("")) > 0, await lane("&ref=an-overdub")]).toEqual([true, 0]);
  });

  // What a browser sends for a time it worked out as NaN is null (lib/fst/read-body.ts).
  test("a redact with a null time is refused with the reason, and the document stays as it was", async ({ request }) => {
    const head = async () => ((await (await request.get(`/doc?comp=${COMP}`)).json()) as { hash: string }).hash;
    const before = await head();
    const res = await request.post("/edit/redact", { data: { comp: COMP, clock: "track", track: { by: "name", name: "adam" }, s0: null, s1: 600 } });
    expect(res.status()).toBe(400);
    expect(await res.json()).toEqual({ error: "redact needs {track, s0, s1}, its track by name or mediaRef" });
    await request.get("/edit-state?settled=1", { timeout: SETTLE });
    expect(await head()).toBe(before);
  });

  // The reload waits for the first edit's save; the second edit comes in during that wait
  // (lib/fst/write-chain.ts, test/write-chain.test.ts).
  test("an edit made while a reload waits is still in the document afterwards", async ({ request }) => {
    const hash = async () => ((await (await request.get(`/doc?comp=${COMP}`)).json()) as { hash: string }).hash;
    const mute = (s0: number) => request.post("/edit/redact", { data: { comp: COMP, track: { by: "name", name: "adam" }, s0, s1: s0 + 0.5, clock: "seq" } });
    await request.post("/test/inject", { data: { persistDelayMs: 1500 } });
    await mute(5665);
    await request.get("/edit-state", { timeout: SETTLE });
    const reload = request.post("/reload", { timeout: SETTLE });
    await new Promise((r) => setTimeout(r, 300));
    await mute(5668);
    expect((await reload).ok()).toBeTruthy();
    expect((await (await request.get("/edit-state?settled=1", { timeout: SETTLE })).json()).last).toMatchObject({ ok: true, did: true });
    const shown = await hash();
    await request.post("/reload", { timeout: SETTLE });
    expect(await hash(), "what the page shows is what was saved").toBe(shown);
  });

  // The save check (cli/fst-save-check.ts). `saved()` reloads, so it reads what the backend holds.
  const mute = (request: Api, s0: number) =>
    request.post("/edit/redact", { data: { comp: COMP, track: { by: "name", name: "adam" }, s0, s1: s0 + 0.4, clock: "seq" }, timeout: SETTLE });
  const hashOf = async (request: Api) => ((await (await request.get(`/doc?comp=${COMP}`)).json()) as { hash: string }).hash;
  const settled = async (request: Api) =>
    (await (await request.get("/edit-state?settled=1", { timeout: SETTLE })).json()) as { last: LastWrite; undo: number; health: { ok: boolean; reason?: string; why?: string } };
  const saved = async (request: Api) => {
    await request.post("/reload", { timeout: SETTLE });
    return hashOf(request);
  };

  test("an edit whose document the app would refuse is undone and never saved; the next one is saved", async ({ request }) => {
    const before = await hashOf(request);
    await inject(request, { breakSaves: 1 });
    expect((await mute(request, 5665)).ok(), "the edit is answered before the check").toBeTruthy();
    const st = await settled(request);
    expect(st.last).toMatchObject({ ok: false, op: "redact" });
    expect(st.last.error).toMatch(/^⚠ edit undone: Descript would refuse the project · clip at \d+:\d\d/);
    expect(st.last.why).toMatch(/corrupt text\/audio alignment data/);
    expect(st.undo).toBe(0);
    expect(st.health.ok, "no freeze").toBe(true);
    expect(await hashOf(request)).toBe(before);
    expect(await saved(request)).toBe(before);
    await mute(request, 5665);
    expect((await settled(request)).last).toMatchObject({ ok: true, did: true });
    const after = await hashOf(request);
    expect(after).not.toBe(before);
    expect(await saved(request)).toBe(after);
  });

  test("of edits that wait for one save, those before the refused one are saved", async ({ request }) => {
    await inject(request, { persistDelayMs: 45_000 }); // the first save is out while the other two edits come in
    const edit = async (s0: number) => {
      await mute(request, s0);
      await request.get("/edit-state", { timeout: SETTLE });
      return hashOf(request);
    };
    await edit(5665);
    const second = await edit(5668);
    await inject(request, { breakSaves: 1 });
    expect(await edit(5671)).not.toBe(second);
    await inject(request, { persistDelayMs: 0 });
    expect((await settled(request)).last.error).toMatch(/^⚠ edit undone/);
    expect(await hashOf(request)).toBe(second);
    expect((await editState(request)).avail.undo, "the saved edits can still be undone").toBe(true);
    expect(await saved(request)).toBe(second);
  });

  // The first edit's save is held, so the second's row is written before its document is refused.
  test("a refused edit leaves no History row, in a project loaded after another one too", async ({ request }) => {
    const history = async () => ((await (await request.get(`/history?comp=${COMP}`)).json()) as { entries: HistEntry[] }).entries.map((e) => e.op);
    const load = (id: string) => request.post(`/load?project=${id}`, { timeout: SETTLE });
    await mute(request, 5665); // saved at a higher seq than the second project's edits get
    expect((await settled(request)).last.ok).toBe(true);
    expect((await load("a-second-project")).ok()).toBeTruthy();
    try {
      await inject(request, { persistDelayMs: 45_000 });
      await mute(request, 5674);
      await request.get("/edit-state", { timeout: SETTLE });
      await inject(request, { breakSaves: 1 });
      await mute(request, 5677);
      await expect.poll(async () => (await history()).length, { timeout: SETTLE }).toBe(2);
      await inject(request, { persistDelayMs: 0 });
      expect((await settled(request)).last.ok).toBe(false);
      expect(await history(), "the saved edit's row alone").toHaveLength(1);
    } finally {
      await inject(request, { persistDelayMs: 0 });
      await load(PROJECT);
    }
  });

  test("an edit that waits behind one that is undone is not made on the timeline without it, and the lost save stays on record", async ({ request }) => {
    const before = await hashOf(request);
    const failures = async () => ((await (await request.get("/edit-state?settled=1", { timeout: SETTLE })).json()) as { saveFailures: number }).saveFailures;
    const had = await failures();
    await inject(request, { breakSaves: 1 });
    await mute(request, 5665); // answered at once, applied in its turn; the next waits for its relint
    await mute(request, 5668);
    const { last } = await settled(request);
    expect(last.error).toMatch(/an edit before this one was undone/);
    expect(await hashOf(request)).toBe(before);
    await mute(request, 5668);
    expect((await settled(request)).last.ok).toBe(true);
    expect(await failures(), "one save lost, though the last write is fine").toBe(had + 1);
  });

  test("a save check that dies once is started again and the edit is saved; twice, the edit is undone and edits wait for it", async ({ request }) => {
    const before = await hashOf(request);
    await inject(request, { failChecks: 1 });
    await mute(request, 5665);
    expect((await settled(request)).last).toMatchObject({ ok: true, did: true });
    const after = await hashOf(request);
    expect(after).not.toBe(before);

    await inject(request, { failChecks: 1_000 });
    await mute(request, 5668);
    const st = await settled(request);
    expect(st.last).toMatchObject({ ok: false, error: "⚠ edit undone: the save check is not running" });
    expect(st.health).toMatchObject({ ok: false, reason: "the save check is not running" });
    expect(await hashOf(request), "back at the last save").toBe(after);
    expect((await mute(request, 5668)).status(), "refused while there is no check").toBe(503);
    await inject(request, { failChecks: 0 });
    await mute(request, 5668); // asking tries it again
    await expect.poll(async () => (await settled(request)).health.ok, { timeout: SETTLE }).toBe(true);
    await mute(request, 5668);
    expect((await settled(request)).last).toMatchObject({ ok: true, did: true });
  });

  test("ignore a row listed before a spread upstream: its own finding is ignored, wherever it is now", async ({ request }) => {
    const rows = await openRows(request);
    const over = rows.find((i) => i.rule === "tau-crosstalk")!;
    const later = rows.find((i) => i.rule === "tau-silence" && i.srcStart! > over.srcEnd! + 1)!;
    expect(later, "a silence after the crosstalk").toBeTruthy();
    await request.post("/edit/spread", { data: { comp: COMP, first: "adam", second: "don", s0: over.srcStart, s1: over.srcEnd } });
    expect((await editState(request)).last).toMatchObject({ ok: true });
    const now = (await openRows(request)).find((i) => i.rule === "tau-silence" && i.srcStart! > later.srcStart! + 0.1)!;
    expect((await request.post("/ignore", { data: { rule: later.rule, s0: later.srcStart, s1: later.srcEnd, speaker: later.speaker, raw: later.raw, comp: COMP, projectId: PROJECT } })).ok()).toBeTruthy();
    const listed = (await (await request.get(`/lint?comp=${COMP}`, { timeout: SETTLE })).json()) as LintResponse;
    const ignored = listed.issues.filter((i) => i.rule === "tau-silence" && i.ignored);
    expect(ignored.map((i) => i.srcStart)).toEqual([now.srcStart]);
  });

  // A row about the sequence (seq-solo-word-dropped, track-sync, alignment-suspect-gap) is placed at
  // its composition time, and its message has to say that time, not the rule's sequence time
  // ("95:17" beside 0:37). A row outside the composition has only the sequence's, and says so.
  test("a row about the sequence names the same time in its message as in its time column", async ({ request }) => {
    const d = (await (await request.get(`/lint?comp=${COMP}`, { timeout: SETTLE })).json()) as LintResponse;
    const global = d.issues.filter((i) => i.scope === "global" && i.compTime != null && i.at);
    const outside = global.filter((i) => i.message!.includes("outside comp"));
    const placed = global.filter((i) => !outside.includes(i));
    expect(placed.length).toBeGreaterThan(0);
    expect(placed.map((i) => /^(seq )?\d+:\d\d/.exec(i.message!)?.[0])).toEqual(placed.map((i) => formatTime(i.compTime!)));
    for (const i of outside) expect(i.message).toMatch(/^seq \d+:\d\d/);
  });

  // /edit/trim-silence with a row's times plans the gaps again and cuts the row's. The times are the
  // ones the row's lint saw; `raw`, its place on the recordings, says which gap it is.
  test("trim one silence: a row whose times now belong to another gap is refused, a current one is cut", async ({ request }) => {
    const silences = async () => (await openRows(request)).filter((i) => i.rule === "tau-silence") as (Raw & Pick<FindingRow, "raw" | "runStart" | "runEnd">)[];
    const trim = async (r: Awaited<ReturnType<typeof silences>>[number], raw: FindingRow["raw"]): Promise<LastWrite> => {
      const run = r.runStart != null && r.runEnd != null ? [r.runStart, r.runEnd] : undefined;
      await request.post("/edit/trim-silence", { data: { comp: COMP, scope: "span", s0: r.srcStart, s1: r.srcEnd, run, raw } });
      return (await (await request.get("/edit-state?settled=1", { timeout: SETTLE })).json()).last as LastWrite;
    };
    const [row] = await silences();
    expect(row?.raw, "a silence row says where it is on the tracks").toBeTruthy();
    // the same times, from a lint before 100 s went in upstream: the recordings are 100 s away
    const elsewhere = Object.fromEntries(Object.entries(row.raw!).map(([t, [a, b]]) => [t, [a - 100, b - 100]])) as FindingRow["raw"];
    const stale = await trim(row, elsewhere);
    expect(stale.ok).toBe(false);
    expect(stale.error).toMatch(/from before an edit that moved or changed it/);
    expect((await trim(row, undefined)).error).toMatch(/does not say where its gap is/);
    const before = (await silences()).length;
    expect(await trim(row, row.raw)).toMatchObject({ ok: true, op: "trim-silence", silence: { applied: 1 } });
    await expect.poll(async () => (await silences()).length, { timeout: SETTLE }).toBe(before - 1);
  });

  // The browser doc cache's validation (client/doc-cache.ts): `have` = the hash of a copy the
  // tab already holds. Only the head's exact hash drops the doc; anything else gets the doc, and
  // after an edit the old hash no longer matches.
  test("/doc?have=: the head's hash leaves the doc out, any other hash gets it", async ({ request }) => {
    type Doc = { seq: number; hash: string; doc?: unknown; projectId?: string };
    const get = async (have?: string): Promise<Doc> =>
      (await (await request.get(`/doc?comp=${COMP}` + (have ? `&have=${have}` : ""))).json()) as Doc;
    const full = await get();
    expect(full.doc, "no have: the doc").toBeTruthy();
    expect(full.projectId).toBe(PROJECT);
    const same = await get(full.hash);
    expect(same.doc, "have = head: no doc").toBeUndefined();
    expect([same.seq, same.hash]).toEqual([full.seq, full.hash]);
    expect((await get("0".repeat(40))).doc, "have = something else: the doc").toBeTruthy();
    await cutFirstFreeFiller(request);
    await expect.poll(async () => (await get()).hash, { timeout: SETTLE }).not.toBe(full.hash);
    const moved = await get(full.hash);
    expect(moved.doc, "have = the pre-edit hash: the new doc").toBeTruthy();
    expect(moved.hash).not.toBe(full.hash);
  });

  // The page asks again only when told of new findings, and it is told of those of the head alone.
  test("a problems list that an edit overtakes is the edited document's", async ({ request }) => {
    const cut = (await openRows(request)).find((i) => i.rule === "tau-cut-sound")!;
    await request.post("/reload"); // drops the findings: the next list has to work them out
    const listed = request.get(`/lint?comp=${COMP}`);
    await request.post("/edit/redact", { data: { clock: "track", track: { by: "name", name: cut.speaker }, s0: cut.srcStart, s1: cut.srcEnd } });
    const { issues } = (await (await listed).json()) as LintResponse;
    expect(issues.filter((i) => i.rule === "tau-cut-sound" && !i.resolved)).toHaveLength(1);
  });

  test("an edit that names another project than the open one is refused, and nothing is changed", async ({ request }) => {
    const before = await hashOf(request);
    const data = { comp: COMP, track: { by: "name", name: "adam" }, s0: 5665, s1: 5665.4, clock: "seq" };
    const elsewhere = await request.post("/edit/redact", { data: { ...data, projectId: "a-second-project" } });
    expect(elsewhere.status()).toBe(409);
    expect(await elsewhere.json(), "and the number it gives is said to be the open project's").toMatchObject({ error: expect.stringMatching(/made on another project than the one now open/), projectId: PROJECT });
    expect((await request.post("/undo", { data: { projectId: "a-second-project" } })).status()).toBe(409);
    for (const [path, body] of [["/ignore", { rule: "tau-filler", s0: 1, s1: 2 }], ["/ack-merges", {}], ["/marks/clear", { set: "s" }]] as const) {
      expect((await request.post(path, { data: { ...body, projectId: "a-second-project" } })).status(), path).toBe(409);
      expect((await request.post(path, { data: body })).status(), path).toBe(400);
    }
    await settled(request);
    expect(await hashOf(request)).toBe(before);
    expect((await request.post("/edit/redact", { data: { ...data, projectId: PROJECT } })).ok()).toBeTruthy();
    expect((await settled(request)).last).toMatchObject({ ok: true, did: true });
  });

  test("each of two edits reads its own outcome by its ticket, though the other came after it", async ({ request }) => {
    const post = async (data: object) => ((await (await request.post("/edit/redact", { data: { comp: COMP, clock: "seq", ...data } })).json()) as { ticket: string }).ticket;
    const refused = await post({ track: { by: "name", name: "nobody" }, s0: 1, s1: 2 });
    const made = await post({ track: { by: "name", name: "adam" }, s0: 5665, s1: 5665.4 });
    const last = async (ticket: string) => ((await (await request.get(`/edit-state?settled=1&write=${ticket}`)).json()) as { last: LastWrite }).last;
    expect(await last(refused)).toMatchObject({ ok: false });
    expect(await last(made)).toMatchObject({ ok: true, did: true });
  });

  test("the notice of a load names the page that asked for it, and only that one", async ({ request }) => {
    const heard = app.listen();
    await request.post("/reload?by=mine");
    await request.post("/reload");
    expect(heard.filter((e) => e.event === "head-moved").map((e) => e.data.by)).toEqual(["mine", undefined]);
  });

  // An undo picks its row from the log, which has the other writer's; it must stay refused until a reload.
  test("a page that connects does not lift the refusal to undo a project that has moved in Descript", async ({ request }) => {
    await mute(request, 5665);
    await settled(request);
    const first = app.listen();
    await inject(request, { moveHead: true });
    const alarms = (heard: typeof first) => heard.filter((e) => e.event === "head-moved" && e.data.source === "external").length;
    await expect.poll(() => alarms(first)).toBe(1);
    const undo = async () => (await request.post("/undo", { data: {} })).status();
    expect(await undo()).toBe(409);
    const stop = app.connect();
    expect(await undo(), "with a page just opened").toBe(409);
    await expect.poll(() => alarms(first), { message: "the new page is told too" }).toBe(2);
    stop();
    await request.post("/reload");
    expect(await undo()).toBe(200);
    await settled(request);
  });
});

describe("an edit that names the head it was asked for on", () => {
  const stateOf = async (request: Api) => (await (await request.get("/edit-state?settled=1", { timeout: SETTLE })).json()) as EditStateResponse;
  const made = async (request: Api) => {
    const { head, avail } = await stateOf(request);
    const { entries } = (await (await request.get(`/history?comp=${COMP}`)).json()) as { entries: HistEntry[] };
    return { hash: head.hash, undo: avail.undoPlan, ops: entries.map((e) => e.op) };
  };
  const redact = (request: Api, more: object = {}) => request.post("/edit/redact", { data: { clock: "seq", track: { by: "name", name: "adam" }, s0: 5665, s1: 5665.5, comp: COMP, ...more } });
  test("is the same edit, with the same undo and rows: only the reply waits, and a head that has moved is refused", async ({ request }) => {
    expect(await (await redact(request)).json()).toMatchObject({ queued: true });
    const plain = await made(request);
    await app.reset();
    const { head } = await stateOf(request);
    const reply = (await (await redact(request, { baseSeq: head.seq })).json()) as { queued?: boolean };
    expect(reply).toMatchObject({ seq: head.seq + 1, hash: plain.hash, ticket: expect.any(String) as string });
    expect(reply.queued).toBeUndefined();
    expect(await made(request)).toEqual(plain);
    const late = await redact(request, { baseSeq: head.seq });
    expect([late.status(), await late.json()]).toMatchObject([409, { error: "head moved", seq: head.seq + 1 }]);
    expect((await made(request)).hash).toBe(plain.hash);
  });
});

test("two edits made one after the other are two runs in History, each named in its reply", async ({ request }) => {
  const run = async (s0: number) => {
    const { ticket } = (await (await request.post("/edit/redact", { data: { clock: "seq", track: { by: "name", name: "adam" }, s0, s1: s0 + 0.5, comp: COMP } })).json()) as { ticket: string };
    return ((await (await request.get(`/edit-state?settled=1&write=${ticket}`, { timeout: SETTLE })).json()) as EditStateResponse).last?.run;
  };
  const [a, b] = [await run(5665), await run(5670)];
  expect(runsOf(readResolved(PROJECT)).map((r) => r.id)).toEqual([a, b]);
  expect(a).toBeTruthy();
});
