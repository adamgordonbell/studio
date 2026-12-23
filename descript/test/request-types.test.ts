/**
 * What a write request must say (lib/fst/routes.ts, write-request.ts, edits.ts). Each `@ts-expect-error` line
 * is a request whose missing or doubled field once picked an edit by itself: `npx tsc --noEmit` fails if one
 * starts compiling. The runtime assertion only keeps vitest from reporting an empty file.
 */
import { describe, it, expect } from "vitest";
import type { RedactSpec } from "../lib/fst/edits.js";
import type { WriteBody } from "../lib/fst/write-path.js";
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

describe("write requests", () => {
  it("cannot leave out what they edit (checked by tsc, see the @ts-expect-error lines)", () => {
    expect(typeof illegal).toBe("function");
  });
});
