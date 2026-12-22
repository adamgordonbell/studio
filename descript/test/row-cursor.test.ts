/** row-cursor.test.ts — the cursor after the list is rebuilt under it (lib/fst/row-cursor.ts). */
import { describe, it, expect } from "vitest";
import { reanchor, sameFinding, stepTarget } from "../lib/fst/row-cursor.js";
import { placeOf, probKey } from "../lib/fst/row-list.js";
import type { LintRow } from "../lib/fst/routes.js";

const words = new Set<string>(), NONE = new Set<string>();
const row = (src: number, compTime: number | undefined, more: object = {}): LintRow => ({ rule: "tau-filler", message: "m", speaker: "adam", srcStart: src, srcEnd: src + 1, compTime, ...more }) as unknown as LintRow;
const [a, b, c, d] = [row(1, 10), row(2, 20), row(3, 30), row(4, 40)];

describe("sameFinding", () => {
  it("finds the finding in a fresh list, and nothing once it is gone", () => {
    const fresh = [row(1, 9), row(2, 19)];
    expect(sameFinding(fresh, b)).toBe(fresh[1]);
    expect(sameFinding([a], b)).toBeNull();
  });
  it("a stretch that plays twice: the one nearest where it was", () => {
    const [first, second] = [row(1, 10), row(1, 200)];
    expect(sameFinding([first, second], row(1, 198))).toBe(second);
    expect(sameFinding([first, second], second)).toBe(second);
  });
});

describe("reanchor", () => {
  it("follows the row, holds the place of one just handled, waits for one filtered out", () => {
    expect(reanchor(b, [a, b], [a, b], NONE)).toEqual({ at: 1 });
    expect(reanchor(b, [a], [a], NONE)).toEqual({ gone: "resolved" });
    expect(reanchor(b, [a], [a, b], new Set([probKey(b)]))).toEqual({ gone: "resolved" });
    expect(reanchor(b, [a], [a, row(2, 20, { ignored: true })], NONE)).toEqual({ gone: "ignored" });
    expect(reanchor(b, [a], [a, b], NONE)).toEqual({ off: true });
  });
});

describe("stepTarget", () => {
  const time = { key: "time", dir: 1 as const };
  const step = (list: LintRow[], at: number, cur: LintRow | null, dir: 1 | -1, sort: { key: string; dir: 1 | -1 } = time) => stepTarget(list, at, cur, dir, sort, words);
  it("walks round the ends, and starts at either", () => {
    expect([step([a, b, c], 2, c, 1), step([a, b, c], 0, a, -1), step([a, b, c], -1, null, 1), step([a, b, c], -1, null, -1)]).toEqual([0, 2, 0, 2]);
  });
  it("goes on from where a handled row was", () => {
    expect([step([a, c, d], -1, b, 1), step([a, c, d], -1, b, -1)]).toEqual([1, 0]);
    expect([step([a, b], -1, d, 1), step([b, c], -1, a, -1)], "past an end, round").toEqual([0, 1]);
  });
  it("in the list's own order: latest first, or by kind", () => {
    const down = { key: "time", dir: -1 as const };
    expect([step([d, c, a], -1, b, 1, down), step([d, c, a], -1, b, -1, down)]).toEqual([2, 1]);
    // by kind: cut-sound rows first though they are later; the filler removed was between them and the seams
    const kinds = [row(5, 90, { rule: "tau-cut-sound" }), row(6, 95, { rule: "tau-cut-sound" }), row(7, 5, { rule: "tau-suspect-seam" })];
    expect([step(kinds, -1, b, 1, { key: "type", dir: 1 }), step(kinds, -1, b, -1, { key: "type", dir: 1 })]).toEqual([2, 1]);
    expect(placeOf(b, kinds, { key: "type", dir: 1 }, words), "the greyed row is held there too").toBe(2);
  });
});
