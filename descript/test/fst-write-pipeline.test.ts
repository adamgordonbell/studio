/**
 * What happens to an edit from the moment it is taken in (cli/fst/write-pipeline.ts): its turn, its save, and
 * what becomes of it and of the others when that save fails. The saver is a gated one: each save waits here
 * until the test says how it ends.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SaveFailed, type Cursor, type Saved, type Saver, type ToSave } from "../cli/fst/saver.js";
import { labels as labelsOf } from "../cli/fst/labels.js";
import { lintPlane } from "../cli/fst/lint-plane.js";
import { headNumbers, Session } from "../cli/fst/session.js";
import { WritePipeline, type Findings, type Outcome, type WriteOrder } from "../cli/fst/write-pipeline.js";
import { readIgnores } from "../lib/fst/ignores.js";
import { readResolved } from "../lib/fst/resolved.js";
import type { WriteRequest } from "../lib/fst/write-request.js";
import type { Issue } from "../lib/lint/types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { asTrackName, trackByName } from "../lib/id-types.js";
import { asRef, asSeq, type RefT } from "../lib/clock-types.js";
import { tilingTo } from "./tiling-fixture.js";
import { CUT as COMP, FIXTURES } from "./edit-table-fixtures.js";

vi.mock("../lib/audio/resolve-energy.js", async (real) => ({ ...(await real<object>()), resolveProjectEnergy: async () => new Map(), resolveTrackEnergyAsync: async () => [] })); // the fixtures have no audio

const start = FIXTURES.plain();
const numbers = headNumbers();
const newSession = (projectId = "p", doc = start) =>
  new Session(doc, numbers(projectId), {
    projectId, name: projectId, compNames: [COMP], srcNames: [], pcmByTrack: new Map(), warnings: [],
    opening: { name: COMP, project: resolveProject(doc) },
  });
const opened = (session: Session) => ({ session, headRef: `${session.projectId}-0`, serverIndex: 0 });
const mute = (s0: number): WriteRequest => ({ kind: "edit", edit: { op: "redact", clock: "seq", track: trackByName(asTrackName("host")), s0: asSeq(s0), s1: asSeq(s0 + 0.4) } });
const soon = () => new Promise((r) => setTimeout(r, 5));

interface Save {
  projectId: string;
  from: Cursor;
  batch: readonly ToSave[];
  /** saved, all of it or the first `n`; the next one is then refused */
  ok: (n?: number) => void;
  fail: (staleBase?: boolean) => void;
  /** the first `n` saved, and the first one refused */
  refuse: (n: number) => void;
}

function setup(o: { findings?: Partial<Findings>; doc?: typeof start } = {}) {
  const saves: Save[] = [];
  const told: { event: string; data: Record<string, unknown> }[] = [];
  let stale = 0;
  const saver: Saver = {
    prepare: (doc) => doc,
    save: (projectId, from, batch) =>
      new Promise<Saved>((done, failed) => {
        saves.push({
          projectId, from, batch,
          ok: (n = batch.length) =>
            done({
              cursor: n > 0 ? { doc: batch[n - 1].doc, headRef: `${projectId}-${batch[n - 1].seq}`, serverIndex: from.serverIndex + 1 } : from,
              saved: n,
              ...(n < batch.length ? { refused: { edit: batch[n], text: (undone: number) => ({ error: `refused, ${undone} undone` }) } } : {}),
            }),
          refuse: (n) => done({ cursor: { ...from, doc: batch[n - 1].doc }, saved: n, refused: { edit: batch[0], text: () => ({ error: "refused" }) } }),
          fail: (staleBase) => failed(new SaveFailed({ error: "no network" }, staleBase)),
        });
      }),
  };
  const session = newSession("p", o.doc);
  const p = new WritePipeline(opened(session), {
    saver,
    findings: { found: async () => ({ issues: [], notRun: [] }), cached: () => null, mix: async () => new Map() as never, tracks: async () => [], tiles: async () => ({}), ...o.findings },
    labelsFor: () => () => null,
    tell: (event, data) => void told.push({ event, data: data as Record<string, unknown> }),
    watched: () => true,
    diverged: () => false,
    onStaleBase: () => void stale++,
  });
  const write = (request: WriteRequest, more: Partial<WriteOrder> = {}) => {
    const t = p.submit({ request, place: p.session.shown, comp: COMP, maker: "editor", ...more });
    if ("refused" in t) throw new Error(t.refused.body.error);
    return t;
  };
  /** the next save asked for */
  const save = async (n: number): Promise<Save> => {
    while (saves.length <= n) await soon();
    return saves[n];
  };
  return { p, session, saves, save, told, write, stale: () => stale, rows: (id = "p") => readResolved(id).length };
}

beforeEach(() => {
  process.env.FST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fst-pipeline-"));
});

describe("an edit and its save", () => {
  it("answers a write whose turn finds the head moved, though its outcome was dropped while it waited", async () => {
    const { session, write } = setup();
    const quiet = vi.spyOn(console, "log").mockImplementation(() => {}); // a line each
    const waiting = Array.from({ length: 502 }, () => write(mute(1), { baseSeq: session.seq })); // 500 are kept
    const second = await Promise.race([waiting[1].applied, new Promise((r) => setTimeout(r, 1000, "no answer"))]);
    expect(second).toMatchObject({ did: false, conflict: true, error: "head moved" });
    await Promise.all(waiting.map((w) => w.applied));
    quiet.mockRestore();
  });

  it("is applied and answered before it is saved, and saved from where the backend was left", async () => {
    const { p, session, save, write } = setup();
    const { doc } = session;
    const t = write(mute(1));
    expect(await t.applied).toMatchObject({ did: true, op: "redact", undo: 1 });
    expect([p.pending, session.doc === doc]).toEqual([1, false]);
    const s = await save(0);
    expect([s.from.doc === doc, s.batch.map((b) => b.op)]).toEqual([true, ["redact"]]);
    s.ok();
    await p.settled();
    expect([p.pending, p.saved.doc === session.doc, p.saved.headRef]).toEqual([0, true, `p-${session.seq}`]);
  });

  it("has its History row and undo plan out before a page that asked after it has the new findings", async () => {
    // The page undoes at once only with the plan in hand; the real lint, as who waits on what is the question.
    const lint = lintPlane({ backend: { audio: () => Promise.reject(new Error("no audio")) }, labels: labelsOf(undefined), diskCache: null, onReady: () => {} });
    const { p, session, save, told, write } = setup({ findings: lint });
    await lint.found(p.session.shown.view);
    await write(mute(1)).applied;
    await lint.found(p.session.shown.view); // as /lint does
    expect(told.map((t) => t.event)).toEqual(["applied", "avail"]);
    expect(told[1].data).toMatchObject({ undo: true, planSeq: session.seq, undoPlan: expect.any(Array) });
    (await save(0)).ok();
    await p.settled();
  });

  it("edits made during a save go out together in the next one", async () => {
    const { p, save, saves, write } = setup();
    write(mute(1));
    (await save(0)); // on its way
    await write(mute(2)).applied;
    await write(mute(3)).applied;
    (await save(0)).ok();
    const second = await save(1);
    expect(second.batch).toHaveLength(2);
    expect(second.from.headRef).toBe(`p-${second.batch[0].seq - 1}`);
    second.ok();
    await p.settled();
    expect(saves).toHaveLength(2);
  });

  it("a failed save undoes every edit not saved, with their rows, and says so once", async () => {
    const { p, session, save, write, told, rows } = setup();
    const { doc } = session;
    const [a, b] = [write(mute(1)), write(mute(2))];
    await b.applied;
    await p.applied();
    await soon();
    const first = await save(0);
    first.fail();
    await p.settled();
    expect(session.doc).toBe(doc);
    expect([rows(), p.undoDepth, p.saveFailures]).toEqual([0, 0, 1]);
    expect(told.filter((e) => e.event === "persist-failed")).toEqual([{ event: "persist-failed", data: expect.objectContaining({ error: "no network", seq: session.seq, avail: expect.objectContaining({ undo: false, redo: false }) }) }]);
    // each of the two is told of its own loss, though one of them was not in the batch that failed
    for (const t of [a, b]) expect(p.outcomeOf(t.ticket)?.last).toMatchObject({ ok: false });
  });

  it("a refused check saves the edits before it and undoes the rest", async () => {
    const { p, session, save, write, rows } = setup();
    write(mute(1));
    const first = await save(0);
    const good = write(mute(2));
    await good.applied;
    const kept = session.doc;
    const bad = write(mute(3));
    await bad.applied;
    first.ok();
    (await save(1)).ok(1);
    await p.settled();
    expect(session.doc).toBe(kept);
    expect(p.saved.doc).toBe(kept);
    expect(rows()).toBe(2);
    expect(p.outcomeOf(good.ticket)?.last).toMatchObject({ ok: true });
    expect(p.outcomeOf(bad.ticket)?.last).toMatchObject({ ok: false, error: "refused, 1 undone" });
    expect(p.last).toMatchObject({ ok: false, error: "refused, 1 undone" });
  });

  it("a refusal that comes with the whole batch saved, or with nothing to undo on disk, still ends the save", async () => {
    const { p, save, write } = setup();
    write(mute(1));
    const first = await save(0);
    const { FST_STATE_DIR } = process.env;
    process.env.FST_STATE_DIR = "/dev/null/no-such-folder";
    first.refuse(1);
    await p.settled();
    process.env.FST_STATE_DIR = FST_STATE_DIR;
    expect(p.last).toMatchObject({ ok: false, op: "redact", error: "refused" });
    expect(await write(mute(2)).applied).toMatchObject({ did: true });
    (await save(1)).ok();
    await p.settled();
  });

  it("a write waiting behind one that is undone is not made on the timeline without it", async () => {
    let relint!: () => void;
    const { p, session, save, write } = setup({ findings: { found: () => new Promise((r) => (relint = () => r({ issues: [], notRun: [] }))) } });
    const { doc } = session;
    await write(mute(1)).applied; // applied; its relint holds the turn
    const behind = write(mute(2));
    (await save(0)).fail();
    await soon();
    relint();
    expect(await behind.applied).toMatchObject({ did: false, error: expect.stringMatching(/an edit before this one was undone/) });
    expect(session.doc).toBe(doc);
    // and the next one, made on the timeline as it is, goes through
    expect(await write(mute(2)).applied).toMatchObject({ did: true });
    relint();
    (await save(1)).ok();
    await p.settled();
  });

  it("a stale base is passed on: someone else moved the project", async () => {
    const { p, save, write, stale } = setup();
    write(mute(1));
    (await save(0)).fail(true);
    await p.settled();
    expect(stale()).toBe(1);
  });
});

describe("a finding a batch decides to leave as it is", () => {
  /** A quarter of a second of silence between two cuts, that no neighbour can take in. */
  const doc = structuredClone(start);
  const taus = doc.compositions.find((c) => c.name === COMP)!.timeline.superTau.taus;
  const like = taus[2];
  taus.splice(3, 0, { ...like, id: "sliver", text: { string: "", attributes: [] }, audioSegment: { ...like.audioSegment!, offset: asRef(13.2), duration: 0.25 } });
  const tiles = async () => ({ seq: tilingTo<RefT>(20, ["word", 0, 13.2], ["word", 13.45, 20]) });
  const sweep: WriteRequest = { kind: "resolve-slivers", comp: COMP };

  it("is on record at once when nothing waits to be saved", async () => {
    const { p, saves, write } = setup({ doc, findings: { tiles } });
    expect(await write(sweep).applied).toMatchObject({ did: false });
    expect([saves.length, p.ignores().length, readIgnores("p").length]).toEqual([0, 1, 1]);
  });

  it("is hidden while the edits it was judged with wait, and goes on record with their save", async () => {
    const { p, save, write } = setup({ doc, findings: { tiles } });
    write(mute(1));
    await write(sweep).applied;
    expect([p.ignores().length, readIgnores("p").length]).toEqual([1, 0]);
    (await save(0)).ok();
    await p.settled();
    expect([p.ignores().length, readIgnores("p").length]).toEqual([1, 1]);
  });

  it("is open again when that save fails", async () => {
    const { p, save, write } = setup({ doc, findings: { tiles } });
    write(mute(1));
    await write(sweep).applied;
    (await save(0)).fail();
    await p.settled();
    expect([p.ignores(), readIgnores("p")]).toEqual([[], []]);
  });
});

describe("what became of a write, by its ticket", () => {
  it("each of two writes reads its own outcome, whichever came last", async () => {
    const { p, save, write } = setup();
    const refused = write({ kind: "edit", edit: { op: "redact", clock: "seq", track: trackByName(asTrackName("nobody")), s0: asSeq(1), s1: asSeq(2) } });
    const made = write(mute(1));
    await made.applied;
    expect(p.outcomeOf(refused.ticket)?.last).toMatchObject({ ok: false });
    expect(p.outcomeOf(made.ticket)?.last).toMatchObject({ ok: true, did: true });
    expect(p.last).toMatchObject({ ok: true });
    expect(p.outcomeOf("w999")).toBeUndefined();
    (await save(0)).ok();
    await p.settled();
  });

  it("a write made on another head is refused at the door, and in its turn", async () => {
    const { p, session, save, write } = setup();
    const first = write(mute(1), { baseSeq: session.seq });
    const same = write(mute(2), { baseSeq: session.seq }); // the head has not moved yet
    expect(await first.applied).toMatchObject({ did: true, hash: session.hash() });
    expect(await same.applied).toMatchObject({ did: false, conflict: true });
    expect(p.submit({ request: mute(2), place: session.shown, baseSeq: session.seq - 1 })).toMatchObject({ refused: { status: 409, body: { error: "head moved" } } });
    (await save(0)).ok();
    await p.settled();
  });
});

describe("the findings an edit is compared with", () => {
  // The silences to trim take a while to work out. A lint of the head can land meanwhile, and the diff has to
  // start from the findings of the document the edit is applied to.
  it("are read once everything slow has been waited for", async () => {
    const order: string[] = [];
    const { write } = setup({
      findings: {
        mix: async () => {
          await soon();
          order.push("mix");
          return new Map() as never;
        },
        cached: () => {
          order.push("before");
          return [] as Issue[];
        },
      },
    });
    await write({ kind: "trim-silence", comp: COMP, gaps: { scope: "all" } }).applied;
    expect(order).toEqual(["mix", "before"]);
  });

  it("a save that fails while they are worked out ends the write", async () => {
    let mixed!: () => void;
    const { session, save, write } = setup({ findings: { mix: () => new Promise((r) => (mixed = () => r(new Map() as never))) } });
    const { doc } = session;
    await write(mute(1)).applied;
    await soon();
    // taken in after the first edit was applied, and before its save failed
    const sweep = write({ kind: "trim-silence", comp: COMP, gaps: { scope: "all" } });
    while (!mixed) await soon();
    (await save(0)).fail();
    await soon();
    mixed();
    expect(await sweep.applied).toMatchObject({ did: false, error: expect.stringMatching(/an edit before this one was undone/) });
    expect(session.doc).toBe(doc);
  });
});

describe("opening another document", () => {
  it("waits for the saves, and an edit that comes in meanwhile is made on the document as it is afterwards", async () => {
    const { p, session, save, write } = setup();
    await write(mute(1)).applied;
    const reloaded = p.swap(async (now) => opened(newSession("p", now.doc)));
    const during = write(mute(2));
    await soon();
    expect(p.session, "still the old one: its edit is not saved").toBe(session);
    (await save(0)).ok();
    const now = await reloaded;
    expect(await during.applied).toMatchObject({ did: true });
    expect(p.session).toBe(now);
    const second = await save(1);
    expect([second.from.doc === session.doc, second.batch[0].doc === now.doc]).toEqual([true, true]);
    second.ok();
    await p.settled();
  });

  it("an edit made on one project is not made on another", async () => {
    const { p, save, write } = setup();
    await write(mute(1)).applied;
    const loaded = p.swap(async () => opened(newSession("q")));
    const late = write(mute(2)); // on p, still on the screen
    (await save(0)).ok();
    const q = await loaded;
    const { doc } = q;
    expect(await late.applied).toMatchObject({ did: false, error: expect.stringMatching(/not the document the edit was made on/) });
    expect(q.doc).toBe(doc);
  });

  it("a save lost in one project leaves the rows and the snapshots of the next alone", async () => {
    const { p, save, write, rows } = setup();
    await write(mute(1)).applied;
    (await save(0)).ok();
    await p.settled();
    await p.swap(async () => opened(newSession("q")));
    expect(p.undoDepth, "undone snapshots belong to one opening").toBe(0);
    await write(mute(2)).applied;
    await soon();
    (await save(1)).fail();
    await p.settled();
    expect([rows("p"), rows("q")]).toEqual([1, 0]);
  });

  it("a load that fails lets the writes behind it through, on the document still open", async () => {
    const { p, session, save, write } = setup();
    const load = p.swap(() => Promise.reject(new Error("no network")));
    const behind = write(mute(1));
    await expect(load).rejects.toThrow("no network");
    expect(await behind.applied).toMatchObject({ did: true });
    expect(p.session).toBe(session);
    (await save(0)).ok();
    await p.settled();
  });
});

describe("who may stop the server", () => {
  it("nobody while a write is applying, unsaved, or unanswered", async () => {
    const { p, save, write } = setup();
    const answered = p.hold();
    let quiet = false;
    const t: Promise<Outcome> = write(mute(1)).applied;
    void p.quiet().then(() => (quiet = true));
    await t;
    await soon();
    expect([quiet, p.inflight]).toEqual([false, 1]);
    (await save(0)).ok();
    await p.settled();
    expect(quiet).toBe(false);
    answered();
    answered(); // closing twice counts once
    await p.quiet();
    expect(p.inflight).toBe(0);
  });
});
