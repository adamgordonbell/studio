/**
 * resolved-read-once.test.ts — the action log is read from disk once, however often a write asks for
 * it (lib/fst/resolved.ts). One real project's log is 7.7 MB, and a write asked three or four times.
 * LOG_BENCH=1 prints what one write's asking costs on a log of that size.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addResolved, buildActionRow, readResolved, removeActions, type ActionEntry } from "../lib/fst/resolved.js";

let dir = "";
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "fst-log-")); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

const row = (n: number): ActionEntry =>
  buildActionRow({ op: "redact", at: `2026-01-01T00:00:${n}`, comp: "c", by: { by: "edits", edits: [{ type: "deleteComposition", compositionName: `x${n}` }] } }, null);
const file = () => path.join(dir, "p.json");
/** What a write asks of the log: undo's target, the row, what can be undone next, then the two lists. */
const oneWrite = (n: number): void => {
  readResolved("p", dir);
  addResolved("p", [row(n)], dir);
  for (let i = 0; i < 3; i++) readResolved("p", dir);
};

describe("reading the action log", () => {
  it("a write reads the file at most once, and the next one not at all", () => {
    addResolved("p", [row(1), row(2)], dir);
    fs.writeFileSync(file(), fs.readFileSync(file())); // as another process left it
    const reads = vi.spyOn(fs, "readFileSync");
    oneWrite(3);
    expect(reads.mock.calls.length).toBe(1);
    oneWrite(4);
    expect(reads.mock.calls.length).toBe(1);
  });

  it("what is kept is what the file says, and a caller's own array is its own", () => {
    const r = { ...row(1), speaker: undefined, applied: [{ kind: "silence", refId: "r", track: "adam", bands: [[1, 2]] }] } as unknown as ActionEntry;
    const added = addResolved("p", [r], dir);
    const onDisk = () => (JSON.parse(fs.readFileSync(file(), "utf8")) as { resolved: unknown }).resolved;
    expect(added).toStrictEqual(onDisk());
    added.reverse().push(row(9));
    expect(readResolved("p", dir)).toStrictEqual(onDisk());
    readResolved("p", dir).pop();
    addResolved("p", [row(2)], dir);
    removeActions("p", [r.id!], dir);
    expect(readResolved("p", dir)).toStrictEqual(onDisk());
    expect(readResolved("p", dir)).toHaveLength(1);
  });

  it("another process's rows are seen, and so is a log that is gone", () => {
    addResolved("p", [row(1)], dir);
    const theirs = [row(1), row(2)];
    fs.writeFileSync(file(), JSON.stringify({ resolved: theirs }));
    expect(readResolved("p", dir).map((e) => e.id)).toEqual(theirs.map((e) => e.id));
    fs.rmSync(file());
    expect(readResolved("p", dir)).toEqual([]);
  });

  it.runIf(process.env.LOG_BENCH)("cost of one write's asking on a 7.7 MB log [needs LOG_BENCH]", () => {
    const lanes = Array.from({ length: 4 }, (_, i) => ({ kind: "silence", refId: `ref-${i}`, track: "adam", bands: [[i, i + 0.5], [i + 1, i + 1.25]] }));
    const rows = Array.from({ length: 9000 }, (_, n) => ({ ...row(n), applied: lanes, message: "a finding's line, about as long as they are in the log" }) as unknown as ActionEntry);
    while (JSON.stringify({ resolved: rows }, null, 2).length > 7.7e6) rows.length -= 100;
    addResolved("p", rows, dir);
    const ms = [1, 2, 3, 4, 5].map((n) => { const t = performance.now(); oneWrite(n); return performance.now() - t; });
    const t = performance.now(); JSON.parse(fs.readFileSync(file(), "utf8")); const parse = performance.now() - t;
    console.log(`log ${(fs.statSync(file()).size / 1e6).toFixed(1)} MB, ${rows.length} rows: one write asks for ${ms.map((x) => x.toFixed(0)).join(" / ")} ms; one parse ${parse.toFixed(0)} ms`);
  });
});
