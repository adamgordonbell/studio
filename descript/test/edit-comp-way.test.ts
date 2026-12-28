/**
 * edit-comp-way.test.ts — `edit-comp --apply` through the editor that has the project open, and straight to
 * Descript when none has it: the same document either way, one write there, and never a save behind a server that is
 * there and will not take it. The editor's real server; Descript is in memory (test/memory-descript.ts).
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = await vi.hoisted(async () => (await import("./walk-stand-ins.js")).ownState());
vi.mock("../lib/transport/transport.js", async (orig) => ({ ...(await orig<object>()), getDescriptJWT: (await import("./walk-stand-ins.js")).jwt }));
// the small document has no recordings to hear
vi.mock("../lib/audio/resolve-energy.js", async (real) => ({ ...(await real<object>()), resolveProjectEnergy: async () => new Map(), resolveTrackEnergyAsync: async () => [] }));

import { fstApp, type TestApp } from "./fst-app.js";
import { rememberOpen } from "../cli/fst/last-open.js";
import { editorHolding } from "../cli/editor-or-direct.js";
import { EXIT, exitOf } from "../cli/exit.js";
import { audioTaus, findComp } from "../lib/comp-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { liveActions, readResolved, type ActionEntry } from "../lib/fst/resolved.js";
import type { StatusResponse } from "../lib/fst/routes.js";
import type { Receipt } from "../lib/receipt.js";
import type { DescriptDocument } from "../lib/types.js";
import { CUT, FIXTURES } from "./edit-table-fixtures.js";
import { MemoryDescript } from "./memory-descript.js";
import { ourCommands } from "./our-files.js";
import { writeGeneratedFixture } from "./ui-edit-bleed.js";

/** The small document as a project of Descript's: each recording is an asset. */
const small = (): DescriptDocument => {
  const d = FIXTURES.plain();
  for (const r of d.mediaLibrary.mediaRefs) if (!r.audio?.trackSceneIds?.length) Object.assign(r, { assetGuid: `asset-${r.id}`, assetJson: {} });
  return d;
};
const LIVE = "11111111-2222-4333-8444-555555555555"; // in Descript, and in no editor
const NOBODY = process.env.FST_URL!;
const COMMANDS = ourCommands("cli/edit-comp.ts");
const app: TestApp = await fstApp(writeGeneratedFixture("small", small()), CUT);
const OPEN = app.backend.projectId;
/** what the server says in place of its answer, by route */
let instead: Record<string, (res: http.ServerResponse) => void> = {};
const server = http.createServer((req, res) => {
  const route = (req.url ?? "").split("?")[0], other = Object.hasOwn(instead, route) ? instead[route] : undefined;
  if (other) return other(res);
  void app.app.handle(req, res);
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
const EDITOR = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const descript = new MemoryDescript(() => "");
vi.stubGlobal("fetch", vi.fn(descript.fetch));
afterAll(() => { server.close(); app.close(); vi.unstubAllGlobals(); fs.rmSync(state, { recursive: true, force: true }); });

beforeEach(async () => {
  instead = {};
  process.env.FST_URL = EDITOR;
  await app.reset();
  for (const id of [LIVE, OPEN]) descript.put(id, "small", small());
});

interface Ran { code: number; out: string; receipt?: Receipt }
async function editComp(project: string, edits: object[], ...more: string[]): Promise<Ran> {
  const file = path.join(state, "edits.json"), out: string[] = [], stdout: string[] = [], { argv, exitCode } = process;
  fs.writeFileSync(file, JSON.stringify(edits));
  const spies = [
    ...(["log", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a) => void out.push(a.join(" ")))),
    vi.spyOn(process.stdout, "write").mockImplementation((s) => (stdout.push(String(s)), true)),
    vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw Object.assign(new Error("ended"), { code }); }) as never),
  ];
  process.argv = ["node", "", project, file, "--comp", CUT, "--json", ...more];
  process.exitCode = undefined;
  try {
    const { main } = (await COMMANDS.load("edit-comp")) as { main: () => Promise<void> };
    const code = await main().then(() => Number(process.exitCode ?? 0), (e: Error & { code?: number }) => { out.push(e.message); return e.message === "ended" ? e.code! : exitOf(e); });
    const line = stdout.find((l) => l.startsWith("{"));
    return { code, out: out.join("\n"), ...(line ? { receipt: JSON.parse(line) as Receipt } : {}) };
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    for (const s of spies) s.mockRestore();
  }
}

const heldBy = () => app.app.pipeline.session.doc;
const clips = (d: DescriptDocument) => audioTaus(findComp(resolveProject(structuredClone(d)), CUT));
/** Two clips that meet, both long enough for what is done to them. */
const longPair = (all: ReturnType<typeof clips>) => {
  const i = all.findIndex((t, k) => [t, all[k + 1]].every((x) => x?.audioSegment.mediaRefId && x.audioSegment.duration > 3));
  return [all[i], all[i + 1]];
};
const START = clips(small()), [A, B] = longPair(START), a = A.audioSegment, b = B.audioSegment;
/** Four edits, each on what the one before it left. */
const LIST = [
  { op: "pause", before: B.id, seconds: 0.35 },
  { op: "trim", clip: B.id, edge: "start", to: b.offset + 0.4 },
  { op: "cut", s0: a.offset + 1, s1: a.offset + 1.4 },
  { op: "trim", clip: B.id, edge: "end", to: b.offset + b.duration - 0.3 },
];
/** With its keys in order: a save by delta can leave them in another. */
const same = (d: DescriptDocument): string => JSON.stringify(d, (_, v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))) : v));
/** Commits Descript has had, by either of them. */
const untouched = (id: string) => expect(same(descript.docOf(id)) === same(small()), "nothing was saved to Descript").toBe(true);
const rows = (log: (ActionEntry & { by?: unknown })[]) => log.map(({ op, comp, applied, by, runStamp, maker }) => ({ op, comp, applied, back: by, pre: runStamp?.pre, by: typeof maker === "object" ? maker.command : maker }));

describe("the same list, whichever way it goes", () => {
  it("leaves the same document and the same rows, one run of the command's; the editor makes one write of it", async () => {
    const saves = app.backend.commits.length;
    const there = await editComp(OPEN, LIST, "--apply");
    expect(there.code, there.out).toBe(EXIT.done);
    const log = readResolved(OPEN);
    expect(app.app.pipeline.undoDepth, "one write").toBe(1);
    expect(app.backend.commits.length - saves, "one save").toBe(1);
    untouched(OPEN);

    process.env.FST_URL = NOBODY;
    const alone = await editComp(LIVE, LIST, "--apply");
    expect(alone.code, alone.out).toBe(EXIT.done);

    expect(same(heldBy()) === same(descript.docOf(LIVE)), "the same document").toBe(true);
    expect(same(heldBy()) === same(small())).toBe(false);
    expect(rows(log)).toEqual(rows(readResolved(LIVE)));
    expect(new Set(log.map((r) => r.runStamp?.id)).size).toBe(1);
    expect([there.receipt?.way, alone.receipt?.way]).toEqual(["editor", "direct"]);
    expect(there.receipt).toMatchObject({ applied: true, saved: true, heard: alone.receipt?.heard, runs: [log[0].runStamp?.id], undo: expect.stringContaining("--open --run") as string });
    for (const { out } of [there, alone]) expect(out).toMatch(/pause {3}0\.35 s at [^]*taus \d+ → \d+; length/);
  }, 60_000);

  it("the run is undone whole from History, and the document is as it was", async () => {
    await editComp(OPEN, LIST, "--apply");
    const r = await app.post("/edit/revert", { data: { run: readResolved(OPEN)[0].runStamp?.id } });
    expect(r.ok(), await r.text()).toBe(true);
    await app.app.pipeline.settled();
    expect(liveActions(readResolved(OPEN)).filter((e) => e.op.startsWith("edit-comp"))).toEqual([]);
    expect(clips(heldBy()).map((t) => t.audioSegment)).toEqual(START.map((t) => t.audioSegment));
  });

  it("an edit that cannot be made refuses the list whole, and says which", async () => {
    const r = await editComp(OPEN, [...LIST, { op: "cut", s0: 9000, s1: 9001 }], "--apply");
    expect(r.code).toBe(EXIT.refused);
    expect(r.out).toMatch(/edit-comp refused: cut: no kept clip/);
    expect(app.app.pipeline.undoDepth).toBe(0);
    untouched(OPEN);
  });

  it("a dry run asks no server", async () => {
    vi.mocked(fetch).mockClear();
    const r = await editComp(LIVE, LIST);
    expect(r.code, r.out).toBe(EXIT.done);
    expect(vi.mocked(fetch).mock.calls.filter(([u]) => String(u).startsWith(EDITOR))).toEqual([]);
  });

  it("an editor with another project open is not in the way", async () => {
    const r = await editComp(LIVE, LIST, "--apply");
    expect(r.code, r.out).toBe(EXIT.done);
    expect(r.receipt?.way).toBe("direct");
    expect(app.app.pipeline.undoDepth).toBe(0);
  });
});

describe("a server that is there and will not take it: the command stops, and saves nothing behind it", () => {
  const say = (status: number, body: object) => (res: http.ServerResponse) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const status = (more: Partial<StatusResponse>) => say(200, { projectId: OPEN, project: "small", compositions: [CUT], ...more });
  it.each<[string, typeof instead, RegExp]>([
    ["takes no edits", { "/status": status({ allowWrite: false }) }, /without --allow-write/],
    ["fails", { "/status": say(500, { error: "out of order" }) }, /answers 500: out of order/],
    ["drops the line", { "/status": (res) => void res.destroy() }, /does not answer/],
    ["cannot save", { "/edit/comp": say(503, { error: "the session has run out" }) }, /takes no edits now \(the session has run out\)/],
    ["is older than the route", { "/edit/comp": say(404, { error: "no route /edit/comp" }) }, /no route/],
  ])("%s", async (_, how, why) => {
    instead = how;
    const r = await editComp(OPEN, LIST, "--apply");
    expect(r.code, r.out).not.toBe(EXIT.done);
    expect(r.out).toMatch(why);
    expect(r.receipt).toBeUndefined();
    untouched(OPEN);
  });

  it("one whose save Descript refuses: the edits are undone there, and said to be", async () => {
    await app.inject({ rejectPersists: 1 });
    const r = await editComp(OPEN, LIST, "--apply");
    expect(r.code, r.out).toBe(EXIT.refused);
    expect(r.out).toMatch(/Nothing was done/);
    expect(same(heldBy()) === same(small())).toBe(true);
    expect(readResolved(OPEN)).toEqual([]);
    untouched(OPEN);
  });

  it("one that opens the project while the edits are worked out", async () => {
    let asked = 0;
    instead = { "/status": (res) => status(++asked < 3 ? { projectId: "another" } : { projectId: LIVE })(res) };
    const r = await editComp(LIVE, LIST, "--apply");
    expect(r.code).toBe(EXIT.refused);
    expect(r.out).toMatch(/has opened this project while/);
    untouched(LIVE);
  });
});

describe("is there an editor?", () => {
  it("one that is slow, or for ever about to start again, is one", async () => {
    instead = { "/status": () => undefined };
    await expect(editorHolding(OPEN, { answer: 50, away: 0 })).rejects.toThrow(/does not answer/);
    instead = { "/status": (res) => res.end(JSON.stringify({ projectId: OPEN, restarting: true })) };
    await expect(editorHolding(OPEN, { answer: 1000, away: 0 })).rejects.toThrow(/about to start again/);
  });
  it("one that had this project last is waited for; one that never comes back is none", async () => {
    process.env.FST_URL = NOBODY;
    rememberOpen(LIVE, CUT);
    setTimeout(() => { process.env.FST_URL = EDITOR; }, 100);
    expect(await editorHolding(OPEN, { answer: 1000, away: 5000 }), "it had another").toBeNull();
    process.env.FST_URL = NOBODY;
    instead = { "/status": (res) => res.end(JSON.stringify({ projectId: LIVE })) };
    setTimeout(() => { process.env.FST_URL = EDITOR; }, 100);
    expect(await editorHolding(LIVE, { answer: 1000, away: 5000 })).toMatchObject({ projectId: LIVE });
    process.env.FST_URL = NOBODY;
    expect(await editorHolding(LIVE, { answer: 1000, away: 0 })).toBeNull();
  });
  it("one that has nothing loaded is one only for the project it is trying to load", async () => {
    instead = { "/status": (res) => { res.statusCode = 503; res.end(JSON.stringify({ error: "no project loaded", reason: "gone" })); } };
    rememberOpen(OPEN, CUT);
    await expect(editorHolding(OPEN)).rejects.toThrow(/trying to load this project/);
    expect(await editorHolding(LIVE)).toBeNull();
  });
});
