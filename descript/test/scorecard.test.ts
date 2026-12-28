/** How a composition sounds beside good shows (lib/scorecard.ts): each figure under, in or over its range, in words. */
import { describe, expect, it } from "vitest";
import reference from "../sound-reference.json";
import type { Baseline } from "../lib/filler-baseline.js";
import { markOf, scorecard } from "../lib/scorecard.js";
import type { CompRoom } from "../lib/lint/room.js";
import type { Heard } from "../lib/plays.js";

/** Ten minutes of ann and bob in turn, 20 s each, a word every half second; every tenth word of ann's is "um". */
function talk(): Heard {
  const words = Array.from({ length: 1200 }, (_, i) => {
    const start = i / 2, speaker = Math.floor(start / 20) % 2 ? "Bob" : "Ann";
    return { text: speaker === "Ann" && i % 10 === 5 ? "um" : "word", key: `${i}`, speaker, clip: "c", start, end: start + 0.4 };
  });
  return { words, clips: [{ tau: { id: "c", audioSegment: { mediaRefId: "rec" } }, start: 0, end: 600, source: "rec" }] } as unknown as Heard;
}
/** `n` pauses of `s` as heard (a level hears each 0.08 s longer), one every 20 s, in the middle of a turn. */
const pauses = (n: number, s: number) => Array.from({ length: n }, (_, i) => ({ start: 10 + i * 20, end: 10 + i * 20 + s + 0.08, duration: s + 0.08 }));
const spots = (n: number, gap: boolean) => Array.from({ length: n }, () => ({ gap })) as unknown as CompRoom["holes"];
const room = (o: Partial<CompRoom>): CompRoom => ({ holes: [], noise: [], level: -42, minutes: 10, ...o });
const baseline = { episodes: [2, 4].map((per100) => ({ cast: "ann, bob", counted: "um uh like right", speakers: { ann: { per100 } } })) } as unknown as Baseline;
const card = (o: Partial<Parameters<typeof scorecard>[0]> = {}) => scorecard({ heard: talk(), pauses: pauses(20, 0.3), room: room({}), baseline, ...o });
const said = (lines: string[], what: RegExp) => lines.filter((l) => what.test(l)).map((l) => l.replace(/\s+/g, " ").trim());

describe("the scorecard", () => {
  it("says under, in and over in words and by shape", () =>
    expect([0.9, 1, 2, 2.1].map((x) => markOf(x, [1, 2]).trim())).toEqual(["▼ under", "● in", "● in", "▲ over"]));
  it("holds each speaker's fillers against their own episodes, and says so where there are none", () => {
    const [ann, bob] = said(card(), /fillers/);
    expect(ann).toBe("fillers in 100 words, ann 10.0 ▲ over 2.0 to 4.0 in 2 of their own episodes");
    expect(bob).toMatch(/bob 0.0 nothing to compare with/);
    expect(said(card({ baseline: null }), /ann/)[0]).toMatch(/nothing to compare with/);
  });
  it("counts the pauses a minute, and the usual one", () => {
    expect(said(card(), /typical pause/)[0]).toMatch(/0.28 ● in/);
    expect(said(card(), /inside a turn, a minute/)[0]).toMatch(/0.00 ● in/);
    expect(said(card({ pauses: pauses(28, 1.2) }), /a minute/).slice(0, 2)).toEqual([expect.stringMatching(/2.80 ● in/), expect.stringMatching(/2.80 ▲ over/)]);
  });
  it("gives the holes without the pauses that were put in, then with them", () => {
    const lines = said(card({ room: room({ holes: [...spots(2, false), ...spots(9, true)] }) }), /hole|put in/);
    expect(lines).toEqual([expect.stringMatching(/minute 0.20 ● in/), expect.stringMatching(/with 9 pause\(s\) put in 1.10 ▲ over/), expect.stringMatching(/filled at export/)]);
    expect(said(card(), /put in/)).toEqual([]);
  });
  it("a room below what any show has is under, and one that could not be measured is not a clean one", () => {
    expect(said(card({ room: room({ level: -75 }) }), /room, dB/)[0]).toMatch(/-75 ▼ under -46 to -34/);
    expect(card({ room: null }).at(-1)).toMatch(/not measured/);
  });
  it("the ranges are least, middle, most, of shows with a name", () => {
    for (const { show, kind, episodes, paceEpisodes, ...measures } of reference.shows) {
      expect([show, kind].every(Boolean) && episodes > 0 && paceEpisodes !== 0).toBe(true);
      for (const r of Object.values(measures)) if (Array.isArray(r)) expect([...r].sort((a, b) => a - b)).toEqual(r);
    }
  });
});
