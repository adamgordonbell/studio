/**
 * What a write request must say (lib/fst/routes.ts, write-request.ts, edits.ts). Each `@ts-expect-error` line
 * is a request whose missing or doubled field once picked an edit by itself: `npx tsc --noEmit` fails if one
 * starts compiling. The runtime assertion only keeps vitest from reporting an empty file.
 */
import { describe, it, expect } from "vitest";
import type { RedactSpec } from "../lib/fst/edits.js";
import type { WriteBody } from "../lib/fst/write-path.js";
import type { FindingRow, HistoryRow } from "../lib/fst/routes.js";
import { rowOfDismissal, setIgnored } from "../lib/fst/row-state.js";
import type { WriteRequest } from "../lib/fst/write-request.js";
import { asSeq, asTrack } from "../lib/clock-types.js";
import { asTrackName, trackByName, type TrackRefId, type TrackTarget } from "../lib/id-types.js";

function illegal(): void {
  const comp = "draft1", track = trackByName(asTrackName("don")), label = "don_cleaned.wav" as string;
  // @ts-expect-error a trim says which edge
  const a: WriteBody<"trim"> = { comp, tauId: "t", toSrcTime: 1 };
  // @ts-expect-error a trim says where to
  const b: WriteBody<"trim"> = { comp, tauId: "t", edge: "end" };
  // @ts-expect-error a trim goes to one place, on one clock
  const c: WriteBody<"trim"> = { comp, tauId: "t", edge: "end", toSrcTime: 1, toCompTime: 1 };
  // @ts-expect-error a silence trim says whether it is one gap or every gap
  const d: WriteBody<"trim-silence"> = { comp };
  // @ts-expect-error a silence trim of one gap says which
  const e: WriteBody<"trim-silence"> = { comp, scope: "span", s0: 1 };
  // @ts-expect-error a silence trim names its composition
  const f: WriteBody<"trim-silence"> = { scope: "all" };
  // @ts-expect-error a batch removal names its composition
  const g: WriteBody<"remove-taus"> = { tauIds: ["t"] };
  // @ts-expect-error a sliver batch names its composition
  const h: WriteBody<"resolve-slivers"> = {};
  // @ts-expect-error a pool batch says which bands
  const i: WriteBody<"remove-pool"> = { comp, pool: "auto" };
  // @ts-expect-error there is no such band
  const j: WriteBody<"remove-pool"> = { comp, pool: "auto", conf: "odd" };
  // @ts-expect-error there is no such pool
  const k: WriteBody<"remove-pool"> = { comp, pool: "atuo", conf: "pool" };
  // @ts-expect-error a composition's range is not a track's
  const l: WriteBody<"delete-range"> = { kind: "track", comp, s0: 1, s1: 2 };
  // @ts-expect-error a range says whether it is a composition's or a track's
  const m: WriteBody<"delete-range"> = { comp, t0: 1, t1: 2 };
  // @ts-expect-error a silence says which clock its times are on
  const n: RedactSpec = { op: "redact", track, s0: asTrack(1), s1: asTrack(2) };
  // @ts-expect-error a silence in sequence time does not take track times
  const o: RedactSpec = { op: "redact", clock: "seq", track, s0: asTrack(1), s1: asTrack(2) };
  // @ts-expect-error nor one time on each clock
  const p: RedactSpec = { op: "redact", clock: "track", track, s0: asTrack(1), s1: asSeq(2) };
  // @ts-expect-error the request the server plans says it too
  const q: WriteRequest = { kind: "trim-silence", comp };
  // @ts-expect-error a silence says which track
  const r: WriteBody<"redact"> = { clock: "track", s0: 1, s1: 2 };
  // @ts-expect-error a lane's label is not a track's name
  const s: TrackTarget = { by: "name", name: label };
  // @ts-expect-error nor its id
  const t: TrackTarget = { by: "mediaRef", id: label };
  // @ts-expect-error a track is named one way, not by a name with an id in case it misses
  const u: TrackTarget = { by: "name", name: asTrackName("don"), id: "m" as TrackRefId };
  const ok: WriteBody<"trim">[] = [{ comp, tauId: "t", edge: "end", toSrcTime: 1 }, { comp, tauId: "t", edge: "end", toCompTime: 1 }];
  void [a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p, q, r, s, t, u, ok];
}

function illegalRows(): void {
  const row = { rule: "tau-filler", message: "m" } as const, done = { resolved: true, resolvedOp: "cut", resolvedAt: "t", entryId: "e", revert: { ok: true } } as const;
  // @ts-expect-error a span names its clock
  const a: FindingRow = { ...row, srcStart: asTrack(1), srcEnd: asTrack(2) };
  // @ts-expect-error a span has both ends
  const b: FindingRow = { ...row, spanClock: "track", srcStart: asTrack(1) };
  // @ts-expect-error a span is on the clock it names
  const c: FindingRow = { ...row, spanClock: "track", srcStart: asSeq(1), srcEnd: asSeq(2) };
  // @ts-expect-error an edit's row has the log entry that takes it back
  const d: FindingRow = { ...row, resolved: true };
  // @ts-expect-error a row an edit cleared is not dismissed as well
  const e: FindingRow = { ...row, ...done, ignored: true };
  // @ts-expect-error an open row has no time it was dismissed
  const f: FindingRow = { ...row, ignoredAt: "t" };
  // @ts-expect-error there is no such rule
  const g: FindingRow = { rule: "filler", message: "m" };
  // @ts-expect-error a dismissal in History says which finding
  const h: HistoryRow = { at: "t", op: "ignore", kind: "ignore", message: "m", compTime: null };
  // @ts-expect-error only a dismissal is a finding to un-ignore
  const i = (e: HistoryRow): FindingRow => rowOfDismissal(e);
  const ok: FindingRow[] = [row, { ...row, ...done }, { ...row, ignored: true }, { ...row, spanClock: "seq", srcStart: asSeq(1), srcEnd: asSeq(2) }];
  void [a, b, c, d, e, f, g, h, i, ok];
}

describe("a row's state", () => {
  it("a row brought back is open: it keeps no time of dismissal", () => {
    const r: FindingRow = { rule: "tau-filler", message: "m", ignored: true, ignoredAt: "t" };
    setIgnored(r, false);
    expect(r).toEqual({ rule: "tau-filler", message: "m", ignored: false });
  });
  it("a dismissal in History is a row with its span on its rule's clock", () => {
    const e = { at: "t", op: "ignore", kind: "ignore", message: "m", compTime: null, s0: 1, s1: 2, run: [1, 3] as [number, number] } as const;
    expect(rowOfDismissal({ ...e, rule: "tau-filler", speaker: "don" })).toMatchObject({ spanClock: "track", srcStart: 1, srcEnd: 2, runStart: 1, runEnd: 3, ignored: true });
    expect(rowOfDismissal({ ...e, rule: "tau-silence" })).toMatchObject({ spanClock: "seq" });
  });
  it("cannot be two at once (checked by tsc)", () => expect(typeof illegalRows).toBe("function"));
});

describe("write requests", () => {
  it("cannot leave out what they edit (checked by tsc, see the @ts-expect-error lines)", () => {
    expect(typeof illegal).toBe("function");
  });
});
