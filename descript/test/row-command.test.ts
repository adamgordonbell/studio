/**
 * row-command.test.ts — each action on a Problems row as the write it makes (lib/fst/row-command.ts):
 * the body, the words, what to look at afterwards, and every refusal.
 */
import { describe, it, expect } from "vitest";
import { clearedWith, ignoreBody, rowCommand, type RowCommand } from "../lib/fst/row-command.js";
import type { FindingRow } from "../lib/fst/routes.js";
import type { RowActionSpec } from "../lib/fst/row-offer.js";
import { CLI, PANEL, type RowPolicy } from "../lib/fst/row-policy.js";
import type { ClipLike } from "../lib/fst/sped-clips.js";
import { asComp, asRef, asSeq, asTrack, plus } from "../lib/clock-types.js";
import { seqSpan, trackSpan } from "../lib/lint/finding-span.js";
import type { RuleName } from "../lib/lint/rule-names.js";
import { asTrackName } from "../lib/id-types.js";

/** Three clips of one recording, 0.3 s removed at each seam: comp 0–10, 10–20, 20–30. */
const clip = (tauId: string, src: number, out: number, more: Partial<ClipLike> = {}): ClipLike =>
  ({ type: "kept", tauId, sourceId: "seq", sourceStart: asRef(src), sourceEnd: asRef(src + 10), outStart: asComp(out), outEnd: asComp(out + 10), speed: 1, ...more });
const CLIPS = [clip("a", 0, 0), clip("b", 10.3, 10), clip("c", 20.6, 20)];
const COMP = "draft";

const row = (rule: RuleName, more: Partial<FindingRow> = {}): FindingRow =>
  ({ rule, message: "m", speaker: "adam", tauId: "b", compTime: asComp(12), compTimeEnd: asComp(13), ...seqSpan(asSeq(12.3), asSeq(13.3)), ...more }) as FindingRow;
const cmd = (r: FindingRow, a: RowActionSpec, clips = CLIPS, policy: RowPolicy = PANEL): RowCommand => {
  const c = rowCommand(r, a, clips, COMP, policy);
  if ("refused" in c) throw new Error(`refused: ${c.why}`);
  return c;
};
const refused = (r: FindingRow, a: RowActionSpec, clips = CLIPS, policy: RowPolicy = PANEL): string => {
  const c = rowCommand(r, a, clips, COMP, policy);
  return "refused" in c ? c.refused : `wrote ${c.write}`;
};

const [DON, ADAM] = [asTrackName("don"), asTrackName("adam")];
const mute = { speaker: DON, s0: asTrack(100), s1: asTrack(101) };
const spread = { first: "adam", second: "don", d: 0.4 };
const filler = row("tau-filler", { text: "um", ...trackSpan(asTrack(50), asTrack(50.4)), seqStart: asSeq(12.3), seqEnd: asSeq(12.7), refId: "seq" });
const seam = (edge: "start" | "end") => row("tau-cut-sound", { seamEdge: edge });

/** One row per action, and the write it makes; a new action does not compile until it has one. */
const WRITES: { [K in RowActionSpec["kind"]]: [FindingRow, Extract<RowActionSpec, { kind: K }> | { kind: K }, Partial<RowCommand>] } = {
  mute: [row("tau-crosstalk"), { kind: "mute", mute }, { write: "redact", body: { comp: COMP, clock: "track", track: { by: "name", name: DON }, s0: 100, s1: 101 }, ok: "redacted don 1:40.00–1:41.00", after: { kind: "listen", c0: 12, c1: 13 } }],
  spread: [row("tau-tight-seam", { overlap: 0.2, gap: 0.1 }), { kind: "spread", spread }, { write: "spread", body: { comp: COMP, first: "adam", second: "don", s0: 12.3, s1: 13.3, overlap: 0.2, gap: 0.1 }, after: { kind: "follow-spread", second: "don", d: 0.4, own: null, listen: { c0: 12, c1: 13.4 } } }],
  "spread-out": [
    row("tau-cut-sound", { cutEdge: "end", compTimeEnd: null, spreadOut: { ...spread, s0: asSeq(20), s1: asSeq(21), overlap: 0.3 } }),
    { kind: "spread-out" },
    { write: "spread", body: { comp: COMP, first: "adam", second: "don", s0: 20, s1: 21, overlap: 0.3 }, after: { kind: "follow-spread", second: "don", d: 0.4, own: { tauId: "b", edge: "end" }, listen: { c0: 10.5, c1: 14 } } },
  ],
  "close-seam": [seam("start"), { kind: "close-seam" }, { write: "trim", body: { comp: COMP, tauId: "b", edge: "start", toSrcTime: 10 }, ok: "extended clip start (+0.30s)" }],
  "move-edge": [
    row("tau-cut-sound", { moveEdge: { tauId: "b", edge: "end", toSrcTime: asRef(20.1), by: 0.2, why: "in to the quiet 0.20 s away" } }),
    { kind: "move-edge" },
    { write: "trim", body: { comp: COMP, tauId: "b", edge: "end", toSrcTime: 20.1 }, busy: "trimming end…", ok: "trimmed clip end" },
  ],
  merge: [row("tau-contiguous-split", { headTauId: "a" }), { kind: "merge" }, { write: "merge", body: { comp: COMP, headTauId: "a" }, after: { kind: "show", t: 12 } }],
  absorb: [
    row("tau-suspect-sliver", { absorb: { tauId: "a", edge: "end", toSrcTime: asRef(10.1), side: "prev", gainS: 0.1 } }),
    { kind: "absorb" },
    { write: "absorb", body: { comp: COMP, sliverTauId: "b", tauId: "a", edge: "end", toSrcTime: 10.1 }, ok: "absorbed into the previous clip — comp length unchanged" },
  ],
  "remove-sliver": [row("tau-suspect-sliver", { compTime: asComp(99) }), { kind: "remove-sliver" }, { write: "delete-range", body: { kind: "comp", comp: COMP, t0: 10, t1: 20 }, after: { kind: "reseat", t: 10 } }],
  "trim-silence": [row("tau-silence", { runStart: asSeq(12), runEnd: asSeq(14), savedS: 0.8 }), { kind: "trim-silence" }, { write: "trim-silence", body: { comp: COMP, scope: "span", s0: 12.3, s1: 13.3, run: [12, 14], raw: undefined }, ok: "silence trimmed (−0.80s)" }],
  "remove-filler": [filler, { kind: "remove-filler" }, { write: "cut", body: { comp: COMP, tauId: "b", refId: "seq", s0: 12.3, s1: 12.7 }, ok: "removed “um”", after: { kind: "splice", s0: 12.3, s1: 12.7, sourceId: "seq" } }],
  "silence-filler": [filler, { kind: "silence-filler" }, { write: "redact", body: { comp: COMP, clock: "track", track: { by: "name", name: ADAM }, s0: 50, s1: 50.4 }, ok: "silenced “um” (space kept)", after: { kind: "listen", c0: 12, c1: 13 } }],
};

describe("rowCommand", () => {
  it.each(Object.entries(WRITES))("%s", (_kind, [r, action, want]) => {
    expect(cmd(r, action as RowActionSpec)).toMatchObject(want);
  });

  it("a filler with no quiet beside it is muted to its own end: the pause after it may hold a word silent already", () => {
    const run = { runStart: asRef(50), runEnd: asRef(50.1) };
    expect(cmd({ ...filler, ...run }, { kind: "silence-filler" }).body).toMatchObject({ s0: 50, s1: 50.1 });
    expect(cmd({ ...filler, ...run, quiet: { t0: asTrack(49.9), t1: asTrack(50.3) } }, { kind: "silence-filler" }).body).toMatchObject({ s0: 49.9, s1: 50.3 });
  });

  it("the same row and action make the same write for the panel and the command line", () => {
    for (const [r, action] of Object.values(WRITES)) {
      const [p, c] = [PANEL, CLI].map((policy) => cmd(r, action as RowActionSpec, CLIPS, policy));
      expect([c.write, c.body]).toEqual([p.write, p.body]);
    }
  });

  it("places come from the clips as they are now, never from the row's own times", () => {
    const later = CLIPS.map((c) => ({ ...c, outStart: plus(c.outStart!, -5), outEnd: plus(c.outEnd!, -5) }));
    expect(cmd(row("tau-suspect-sliver"), { kind: "remove-sliver" }, later).body).toMatchObject({ t0: 5, t1: 15 });
  });

  it("a clip that is gone refuses rather than guessing a span", () => {
    const gone = CLIPS.filter((c) => c.tauId !== "b");
    for (const k of ["spread-out", "close-seam", "move-edge", "absorb", "remove-sliver"] as const) expect(refused(WRITES[k][0], { kind: k }, gone), k).toBe("clip-gone");
    expect(refused(WRITES.absorb[0], { kind: "absorb" }, CLIPS.slice(1))).toBe("neighbour-gone");
  });

  it("a row without what the action needs refuses", () => {
    const bare: FindingRow = { rule: "tau-filler", message: "m" };
    const why: Partial<Record<RowActionSpec["kind"], string>> = {
      "spread-out": "no-offer", "close-seam": "no-offer", "move-edge": "no-offer", merge: "no-clip-id", absorb: "no-offer",
      "remove-sliver": "no-clip-id", "trim-silence": "no-span", "remove-filler": "no-span", "silence-filler": "no-span",
    };
    for (const [kind, want] of Object.entries(why)) expect(refused(bare, { kind } as RowActionSpec), kind).toBe(want);
    expect(refused(bare, { kind: "spread", spread })).toBe("no-span");
    // a filler with only its track span: that time is not the clip's
    expect(refused({ ...filler, seqStart: undefined, seqEnd: undefined }, { kind: "remove-filler" })).toBe("no-span");
  });

  it("a seam already closed is done, one grown past a close is refused, one with no neighbour too", () => {
    const met = [clip("a", 0, 0), clip("b", 10, 10)];
    expect(rowCommand(seam("start"), { kind: "close-seam" }, met, COMP, PANEL)).toMatchObject({ refused: "already-closed", done: true });
    expect(refused(seam("start"), { kind: "close-seam" }, [clip("a", 0, 0), clip("b", 10.6, 10)])).toBe("too-wide");
    expect(refused(seam("end"), { kind: "close-seam" }, met)).toBe("no-neighbour");
  });
});

describe("clearedWith", () => {
  it("closing a seam clears its other face too, and nothing else does", () => {
    const face = (seamFrom: number, seamTo: number, rule = "tau-cut-sound") => ({ rule, seamFrom, seamTo });
    const me = face(10, 10.3), other = face(10.3, 10);
    const rows = [me, other, face(20.3, 20), face(10.3, 10, "tau-suspect-seam")];
    expect(clearedWith(me, { kind: "close-seam" }, rows)).toEqual([other]);
    expect(clearedWith(me, { kind: "move-edge" }, rows)).toEqual([]);
  });
});

describe("ignoreBody", () => {
  it("sends the row's own span and word run; a row with no span has nothing to be known by", () => {
    expect(ignoreBody({ ...filler, rule: "tau-filler", runStart: asTrack(49.9), runEnd: asTrack(50.3) }, PANEL)).toEqual({ rule: "tau-filler", speaker: "adam", s0: 50, s1: 50.4, run: [49.9, 50.3], text: "um" });
    expect(ignoreBody({ rule: "track-sync", message: "m" }, PANEL)).toMatchObject({ refused: "no-span" });
  });
});
