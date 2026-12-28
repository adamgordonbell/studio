/**
 * parse-action-log.test.ts — what is read of a project's action log, and what is set apart
 * (lib/fst/parse-action-log.ts). Rows become edits when undone, so one that is not a row must not load.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asSeq, asTrack } from "../lib/clock-types.js";
import { recordClip, type AppliedLane, type CompCutLane, type TrackBand } from "../lib/fst/action-log.js";
import { LOG_VERSION, parseActionLog } from "../lib/fst/parse-action-log.js";
import { addResolved, newestUndoable, readResolved, type ActionEntry } from "../lib/fst/resolved.js";
import { asTrackName } from "../lib/id-types.js";
import type { Tau } from "../lib/types.js";

const AT = "2026-07-18T00:00:00.000Z";
/** Rows as each build wrote them, oldest first: the shapes the undo tests hold (revert.test.ts, resolved.test.ts,
 *  finding-time.test.ts, undo-comp-cut-exact.test.ts), with no version on the file. */
const OLD = [
  // before the log kept what an edit did
  { rule: "tau-tight-seam", s0: 344.2, s1: 344.9, message: "05:44.200 adam→don: 0.31 s", op: "spread:adam→don", at: AT },
  { rule: "tau-cut-sound", speaker: "adam", s0: 40, s1: 41.5, raw: { adam: [40, 41.5] }, message: "adam bleeds over the cut", op: "redact", at: AT, id: "e-1", applied: [{ refId: "A", track: "adam", kind: "silence", bands: [[40, 41.5]] }] },
  { rule: "tau-filler", speaker: "adam", s0: 10, s1: 12, message: "free filler", op: "cut", at: AT, id: "c-1", applied: [{ refId: "seq-1", comp: "main", kind: "cut", bands: [[10, 12]], beforeEdge: 10 }] },
  { manual: true, op: "cut", at: AT, id: "neither", applied: [{ refId: "r", kind: "cut", bands: [[0, 1]] }] },
  { manual: true, op: "spread:adam→don", at: AT, id: "s-1", spread: { first: "adam", second: "don", pFirst: 20, pSecond: 10, d: 0.4 } },
  { manual: true, op: "revert:cut", at: AT, id: "u-1", reverts: "c-1", via: "undo", applied: [{ refId: "seq-1", comp: "main", kind: "restore", bands: [[10, 12]] }] },
  { manual: true, op: "apply-effects", at: AT, id: "f-1", inverse: [{ type: "setSceneEffects", sceneId: "s", effects: [] }] },
];
const row = (over: object) => ({ manual: true, op: "x", at: AT, id: "x", ...over });
const lane = (over: object) => row({ applied: [{ refId: "A", track: "adam", kind: "silence", bands: [[1, 2]], ...over }] });

const CLIP = { id: "t-1", audioSegment: { mediaRefId: "A", offset: 0, duration: 5 } };

describe("parseActionLog", () => {
  it("rows of every age load as they are, from a file with no version", () => {
    expect(parseActionLog({ resolved: OLD })).toEqual({ rows: OLD, skipped: [] });
  });

  it("a clip recorded before its blank was, and one with it, load as they are", () => {
    const rows = [lane({ host: { offset: 0, duration: 5 }, clip: CLIP }), lane({ host: { offset: 0, duration: 5 }, clip: { ...CLIP, blank: " " } })];
    expect(parseActionLog({ version: 1, resolved: rows })).toEqual({ rows, skipped: [] });
  });

  it.each<[string, object, RegExp]>([
    ["a clip's blank that is no text", lane({ clip: { ...CLIP, blank: 1 } }), /clip cannot be read/],
    ["a clip's blank with words in it", lane({ clip: { ...CLIP, blank: "um" } }), /clip cannot be read/],
    ["a composition's anchor on a track's silence", lane({ src: { track: "adam", bands: [[1, 2]] } }), /track's silence has no src/],
    ["a clip to join on a composition's unmute", lane({ track: undefined, comp: "main", kind: "unmute", host: { offset: 0, duration: 1 } }), /composition's unmute has no host/],
    ["a lane of both", lane({ comp: "main" }), /track's silence has no comp/],
    ["a kind there is not", lane({ kind: "splice" }), /no such kind/],
    ["a band with no end", lane({ bands: [[1, null]] }), /bands cannot be read/],
    ["no bands", lane({ bands: [] }), /bands cannot be read/],
    ["no recording", lane({ refId: undefined }), /no refId/],
    ["a spread with no size", row({ spread: { first: "a", second: "b", pFirst: 1, pSecond: 2 } }), /its spread/],
    ["a maker that is none", row({ maker: "someone" }), /its maker/],
    ["edits that are not", row({ inverse: ["x"] }), /its inverse/],
    ["a rule there is not", { ...row({}), manual: undefined, rule: "nope", s0: 1, s1: 2, message: "m" }, /no such rule/],
    ["no finding", { ...row({}), manual: undefined, rule: "tau-filler" }, /which finding/],
  ])("%s: set apart with the reason, and the rest load", (_what, bad, why) => {
    const log = parseActionLog({ version: 1, resolved: [OLD[1], bad, OLD[2]] })!;
    expect(log.rows).toEqual([OLD[1], OLD[2]]);
    expect(log.skipped).toEqual([{ why: expect.stringMatching(why) as string, row: bad }]);
  });

  it("no log is none; a later version's is not this one's to touch", () => {
    for (const json of [null, [], {}, { resolved: {} }]) expect(parseActionLog(json)).toBeUndefined();
    expect(() => parseActionLog({ version: LOG_VERSION + 1, resolved: [] })).toThrow(/newer build/);
  });
});

describe("the file", () => {
  let dir = "";
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "fst-log-")); });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
  const file = () => path.join(dir, "p.json");
  const write = (json: object) => fs.writeFileSync(file(), JSON.stringify(json));
  const next = row({ id: "next", applied: undefined }) as unknown as ActionEntry;

  it("an old one is ⌘Z's no more, since it does not say who made it, and gets its version with the next row", () => {
    write({ resolved: OLD });
    expect(newestUndoable(readResolved("p", dir))).toBeUndefined();
    addResolved("p", [next], dir);
    expect(JSON.parse(fs.readFileSync(file(), "utf8"))).toMatchObject({ version: LOG_VERSION, resolved: [...OLD, { id: "next" }] });
  });

  it("a wordless clip's blank is there after a write and a read", () => {
    const text = { string: " ", attributes: [] };
    const clip = recordClip({ ...CLIP, text } as unknown as Tau);
    expect(clip.blank).toBe(" ");
    const made = lane({ host: { offset: 0, duration: 5 }, clip }) as unknown as ActionEntry;
    write({ resolved: OLD });
    addResolved("p", [made], dir);
    expect(readResolved("p", dir).at(-1)).toEqual(made);
  });

  it("a row that could not be read is said, and still in the file after a write", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bad = lane({ kind: "splice" });
    write({ resolved: [OLD[1], bad] });
    expect(readResolved("p", dir)).toHaveLength(1);
    addResolved("p", [next], dir);
    addResolved("p", [{ ...next, id: "after" }], dir);
    expect(warn).toHaveBeenCalledTimes(1);
    expect((JSON.parse(fs.readFileSync(file(), "utf8")) as { skipped: unknown }).skipped).toEqual([{ why: "no such kind of lane: splice", row: bad }]);
  });

  it("a newer build's file stays where it is", () => {
    write({ version: LOG_VERSION + 1, resolved: OLD });
    expect(() => addResolved("p", [next], dir)).toThrow(/newer build/);
    expect(fs.readdirSync(dir)).toEqual(["p.json"]);
  });
});

function illegal(): void {
  const track = asTrackName("adam"), bands: TrackBand[] = [[asTrack(1), asTrack(2)]], src = { track, bands: [[asTrack(1), asTrack(2)]] as TrackBand[] };
  const host = { offset: asTrack(0), duration: 1 }, on = { refId: "A", bands };
  // @ts-expect-error a lane is a composition's or a track's
  const a: AppliedLane = { ...on, comp: "main", track, kind: "restore" };
  // @ts-expect-error only a composition's cut has an anchor
  const b: AppliedLane = { ...on, track, kind: "silence", src };
  // @ts-expect-error a silence given back on a track split no clip
  const c: AppliedLane = { ...on, track, kind: "restore", host };
  // @ts-expect-error only a track's silence has words to put back
  const d: AppliedLane = { ...on, comp: "main", kind: "cut", text: ["um"] };
  // @ts-expect-error a track's clip is not trimmed with fades
  const e: AppliedLane = { ...on, track, kind: "restore", trim: true };
  // @ts-expect-error a track's cut is no composition's
  const f: CompCutLane = { ...on, track, kind: "cut" };
  // @ts-expect-error nor has a track's lane an anchor to read
  const g = (l: Extract<AppliedLane, { track: string }>) => l.src.bands;
  // @ts-expect-error a track's bands are on its own clock
  const h: AppliedLane = { refId: "A", bands: [[asSeq(1), asSeq(2)]], track, kind: "restore" };
  const ok: AppliedLane[] = [{ ...on, comp: "main", kind: "cut", src, host }, { ...on, track, kind: "silence", text: ["um"], host }];
  void [a, b, c, d, e, f, g, h, ok];
}
it("a lane holds what its kind holds (checked by tsc, see the @ts-expect-error lines)", () => expect(typeof illegal).toBe("function"));
