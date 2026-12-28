/**
 * The shadow of the edits (cli/fst/shadow.ts): each is made again as a command on a copy, and a line says what
 * came of it. What is held here above all is that the edit does not notice: the document, History and the
 * answers are the same with it and without, and when it fails, is slow or cannot write.
 *
 * With a real thread, over the server's own routes: test/shadow-server.test.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Start } from "../cli/fst/bundled-worker.js";
import { SaveFailed, type Saver } from "../cli/fst/saver.js";
import { hashDoc, headNumbers, Session } from "../cli/fst/session.js";
import { shadowAsks, type ShadowAsk, type ShadowReply } from "../cli/fst/shadow-asks.js";
import { watcher, type EditSeen, type Watcher } from "../cli/fst/shadow.js";
import { WritePipeline } from "../cli/fst/write-pipeline.js";
import { asRef, asSeq } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import type { FstEdit } from "../lib/fst/edits.js";
import { readResolved } from "../lib/fst/resolved.js";
import type { WriteRequest } from "../lib/fst/write-request.js";
import { asTrackRefId, trackById } from "../lib/id-types.js";
import type { DescriptDocument } from "../lib/types.js";
import { ask } from "./commands-harness.js";
import { CUT as COMP, FIXTURES, HOST, SEQ, clipsOf } from "./edit-table-fixtures.js";
import { mulberry32 } from "./seeded-rng.js";

const errors = vi.spyOn(console, "error").mockImplementation(() => {});
vi.spyOn(console, "log").mockImplementation(() => {});
beforeEach(() => {
  errors.mockClear();
  process.env.FST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fst-shadow-"));
});

/** The worker's code on this thread; what it is sent is copied, as a thread's messages are. */
const inline = (asks: () => (m: ShadowAsk) => ShadowReply | undefined = shadowAsks): Start<ShadowAsk, ShadowReply> => (on) => {
  const answer = asks();
  return Promise.resolve({
    post: (m) => {
      const r = answer(structuredClone(m));
      if (r) setTimeout(() => on.reply(r), 0);
    },
    stop: () => {},
  });
};

const start = FIXTURES.plain();
function editor(w: Watcher | null, doc: DescriptDocument = start) {
  const failing = { next: false };
  const saver: Saver = {
    prepare: (d) => d,
    save: (_id, from, batch) => {
      if (failing.next) {
        failing.next = false;
        return Promise.reject(new SaveFailed({ error: "no network" }));
      }
      return Promise.resolve({ cursor: { ...from, doc: batch[batch.length - 1].doc }, saved: batch.length });
    },
  };
  const session = new Session(doc, headNumbers()("p"), {
    projectId: "p", name: "p", compNames: [COMP], srcNames: [], pcmByTrack: new Map(), warnings: [],
    opening: { name: COMP, project: resolveProject(doc) },
  });
  const pipeline = new WritePipeline({ session, headRef: "h", serverIndex: 0 }, {
    saver,
    findings: { found: async () => ({ issues: [], notRun: [] }), cached: () => null, mix: async () => new Map() as never, tracks: async () => [], tiles: async () => ({}) },
    labelsFor: () => () => null,
    tell: () => {},
    watched: () => false,
    diverged: () => false,
    onStaleBase: () => {},
    watcher: w,
  });
  w?.opened(session.doc);
  /** an edit, and all that follows it but the shadow */
  const edit = async (request: WriteRequest) => {
    const t = pipeline.submit({ request, place: pipeline.session.shown, comp: COMP, maker: "editor" });
    if ("refused" in t) throw new Error(t.refused.body.error);
    const outcome = await t.applied;
    await pipeline.settled();
    return outcome;
  };
  return { pipeline, failing, edit, project: () => pipeline.session.shown.view.project, hash: () => hashDoc(pipeline.session.doc) };
}

interface Line { op: string; is: string; why?: string; where?: string; request?: WriteRequest; ms?: number }
const lines = (): Line[] => {
  const file = path.join(process.env.FST_STATE_DIR ?? "", "shadow", "p.jsonl");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Line) : [];
};
const said = () => lines().map(({ op, is }) => `${op}: ${is}`);

const edited = (e: object): WriteRequest => ({ kind: "edit", edit: e as FstEdit });
const cut = (s0: number, s1 = s0 + 0.4, tauId = clipsOf(start)[0].id): WriteRequest => edited({ op: "cut", comp: COMP, tauId, refId: SEQ, s0: asRef(s0), s1: asRef(s1) });
const mute = (s0: number, s1 = s0 + 0.4): WriteRequest => edited({ op: "redact", clock: "seq", track: trackById(asTrackRefId(HOST)), s0: asSeq(s0), s1: asSeq(s1) });

const rowsLess = () => readResolved("p").map(({ id: _id, at: _at, ...r }) => JSON.stringify(r, (k, v: unknown) => (["id", "reversalOf", "reverts", "runStamp", "stamp"].includes(k) ? undefined : v)));

describe("the edits", () => {
  it("come out the same with it and without: the document, History and the answers", async () => {
    let same = 0, others = 0;
    for (const [name, make] of Object.entries({ plain: FIXTURES.plain, struck: FIXTURES.struck })) {
      for (let seed = 1; seed <= 4; seed++) {
        const run = async (w: Watcher | null) => {
          process.env.FST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fst-shadow-"));
          const e = editor(w, make()), rnd = mulberry32(seed), out: unknown[] = [];
          for (let i = 0; i < 14; i++) {
            const at = rnd();
            const request = at < 0.2 ? { kind: "undo" } as const : at < 0.3 ? { kind: "redo" } as const : ask(e.project(), rnd)?.write;
            if (request) out.push(request, await e.edit(request), e.hash());
          }
          await w?.settled();
          w?.close();
          return { out, rows: rowsLess(), lines: lines() };
        };
        const without = await run(null), withIt = await run(watcher(inline()));
        expect(withIt.out, `${name} ${seed}`).toEqual(without.out);
        expect(withIt.rows, `${name} ${seed}`).toEqual(without.rows);
        expect(without.lines).toEqual([]);
        expect(withIt.lines.filter((l) => l.is !== "same" && l.is !== "no command"), `${name} ${seed}`).toEqual([]);
        same += withIt.lines.filter((l) => l.is === "same").length;
        others += withIt.lines.length;
      }
    }
    if (process.env.COMMANDS_SAY) console.info(same, others);
    expect(same / others, `${same} of ${others}`).toBeGreaterThan(0.8);
  });

  it("are answered, saved and followed by others while it has not answered", async () => {
    const w = watcher(inline(() => () => undefined));
    const e = editor(w);
    for (const s of [0.5, 1.5, 2.5]) expect(await e.edit(mute(s))).toMatchObject({ did: true });
    expect([e.pipeline.pending, readResolved("p").length, lines()]).toEqual([0, 3, []]);
    w.close();
  });

  const broken: [string, () => Watcher | Pick<Watcher, "saw" | "opened">][] = [
    ["it throws", () => ({ opened: () => {}, saw: () => { throw new Error("broken"); } })],
    ["its worker does not start", () => watcher(() => Promise.reject(new Error("no thread")))],
    ["its worker takes no message", () => watcher(() => Promise.resolve({ post: () => { throw new Error("cannot be cloned"); }, stop: () => {} }))],
    ["its worker ends", () => watcher((on) => Promise.resolve({ post: () => on.gone("out of memory"), stop: () => {} }))],
    ["the replay throws", () => watcher(inline(() => shadowAsks({ lost: () => {}, see: () => { throw new Error("broken"); } })))],
  ];
  it.each(broken)("are made, recorded and saved when %s", async (_, make) => {
    const w = make() as Watcher, e = editor(w), plain = editor(null);
    for (const r of [mute(0.5), cut(1)]) {
      expect(await e.edit(r)).toMatchObject({ did: true });
      await w.settled?.();
      await plain.edit(r);
    }
    expect([e.hash(), e.pipeline.pending, e.pipeline.saveFailures]).toEqual([plain.hash(), 0, 0]);
    expect(errors.mock.calls.flat().join(" ")).toMatch(/shadow/);
  });

  it("are made when its log cannot be written", async () => {
    fs.writeFileSync(path.join(process.env.FST_STATE_DIR ?? "", "shadow"), "a file where its folder goes");
    const w = watcher(inline()), e = editor(w);
    expect(await e.edit(cut(1))).toMatchObject({ did: true });
    await w.settled();
    expect(errors.mock.calls.flat().join(" ")).toContain("its log could not be written");
  });
});

describe("what it says", () => {
  it("an undo of an edit that others came after, and its redo, are the same", async () => {
    const w = watcher(inline()), e = editor(w);
    await e.edit(cut(1));
    const [first] = readResolved("p");
    await e.edit(mute(0.2));
    await e.edit({ kind: "revert", id: first.id ?? "" });
    await e.edit({ kind: "undo" });
    await w.settled();
    expect(said()).toEqual(["cut: same", "redact: same", "revert:cut: same", "revert:revert:cut: same"]);
  });

  it("an edit that cleared two findings has two rows: the undo of either is its own, unless the row holds a part", async () => {
    const seen: EditSeen[] = [];
    const e = editor({ opened: () => {}, saw: (x) => void seen.push(x), settled: async () => {}, close: () => {} });
    await e.edit(mute(1));
    await e.edit({ kind: "undo" });
    const [made, undo] = seen, [row] = made.rows;
    const part = { ...row, applied: row.applied?.map((l) => ({ ...l, bands: l.bands.map(([a, b]) => [a, (a + b) / 2]) })) } as typeof row;
    for (const [its, is] of [[row, "same"], [part, "no command"]] as const) {
      const w = watcher(inline());
      w.opened(start);
      w.saw({ ...made, rows: [{ ...row, id: "the other finding's" }, its] });
      w.saw(undo);
      await w.settled();
      expect(said().slice(-2)).toEqual(["redact: same", `revert:redact: ${is}`]);
    }
  });

  it("an edit with no command is said to have none, and the edits before it can still be taken back", async () => {
    const w = watcher(inline()), e = editor(w);
    await e.edit(cut(1));
    const [first] = readResolved("p");
    await e.edit(edited({ op: "remove-taus", comp: COMP, tauIds: [clipsOf(e.pipeline.session.doc).at(-1)?.id] }));
    await e.edit({ kind: "revert", id: first.id ?? "" });
    await e.edit({ kind: "undo" });
    await w.settled();
    expect(said()).toEqual(["cut: same", "remove-taus: no command", "revert:cut: same", "revert:revert:cut: same"]);
  });

  it("an edit that did something else than its command is logged with what was asked, and the next is looked at from there", async () => {
    const seen: EditSeen[] = [];
    const e = editor({ opened: () => {}, saw: (x) => void seen.push(x), settled: async () => {}, close: () => {} });
    await e.edit(cut(1));
    await e.edit(mute(3));
    const [asked, next] = seen;
    // the document after is that of a cut elsewhere
    const wrong = editor({ opened: () => {}, saw: (x) => void seen.push(x), settled: async () => {}, close: () => {} });
    await wrong.edit(cut(2));
    await wrong.edit(mute(3));
    const [, , other, after] = seen;
    const w = watcher(inline());
    w.opened(start);
    w.saw({ ...asked, after: other.after });
    w.saw({ ...next, pre: after.pre, after: after.after });
    await w.settled();
    expect(lines()).toMatchObject([{ op: "cut", is: "different", where: expect.stringContaining("comp"), request: cut(1) }, { op: "redact", is: "same" }]);
    expect(errors.mock.calls.flat().join(" ")).toContain("[shadow] cut");
  });

  it("starts again from the document when a save failed and its edits were undone", async () => {
    const w = watcher(inline()), e = editor(w);
    await e.edit(cut(1));
    e.failing.next = true;
    await e.edit(mute(0.2));
    expect(e.pipeline.saveFailures).toBe(1);
    await e.edit(mute(0.4));
    await e.edit({ kind: "undo" });
    await w.settled();
    expect(said().filter((s) => !s.endsWith(": same"))).toEqual([]);
    expect(said().at(-1)).toBe("revert:redact: same");
  });

  it("leaves edits out when too many wait, and goes on after", async () => {
    let on: Parameters<Start<ShadowAsk, ShadowReply>>[0] | undefined;
    const answer = shadowAsks(), held: ShadowReply[] = [];
    let slow = true;
    const w = watcher((o) => {
      on = o;
      return Promise.resolve({ post: (m) => { const r = answer(structuredClone(m)); if (r && slow) held.push(r); else if (r) o.reply(r); }, stop: () => {} });
    });
    const e = editor(w);
    for (let i = 0; i < 22; i++) await e.edit(mute(0.1 + i * 0.2, 0.2 + i * 0.2));
    await expect.poll(() => held.length).toBe(20);
    slow = false;
    for (const r of held) on?.reply(r);
    await e.edit(cut(1));
    await w.settled();
    const all = lines();
    expect(all.filter((l) => l.is === "left out")).toHaveLength(2);
    expect(all.at(-1)).toMatchObject({ op: "cut", is: "same" });
  });

  it("is off after its worker failed, until a project is opened", async () => {
    let starts = 0;
    const w = watcher((on) => (starts++ === 0 ? Promise.reject(new Error("no thread")) : inline()(on)));
    const e = editor(w);
    await e.edit(cut(1));
    await e.edit(mute(0.2));
    await w.settled();
    expect(lines()).toEqual([]);
    w.opened(e.pipeline.session.doc);
    await e.edit(mute(3));
    await w.settled();
    expect(said()).toEqual(["redact: same"]);
  });
});
