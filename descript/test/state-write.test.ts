/**
 * state-write.test.ts — a write of FST's review state that dies half way leaves the file as it
 * was (lib/fst/state-dir.ts writeStateFile).
 *
 * The readers of the ignores and the merge acks take an unreadable file as "none yet", so a
 * half-written one read as empty and the next write replaced the whole list with one entry.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { asRef } from "../lib/clock-types.js";
import { addIgnore, readIgnores, removeIgnore, type IgnoreEntry } from "../lib/fst/ignores.js";
import { addMergeAcks, readMergeAcks } from "../lib/fst/merge-acks.js";
import { readFeedback, readMarkSet, setFeedback, writeMarkSet, type MarkSet } from "../lib/fst/marks.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "fst-state-write-"));
  vi.stubEnv("FST_STATE_DIR", dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Run `write` with the disk giving out half way through the file. */
function dieHalfWay(write: () => unknown): void {
  const real = fs.writeFileSync;
  const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data) => {
    const text = String(data);
    real(file, text.slice(0, Math.floor(text.length / 2)));
    throw new Error("disk full");
  });
  expect(write).toThrow("disk full");
  spy.mockRestore();
}
const filesIn = (kind: string) => (fs.readdirSync(path.join(dir, kind), { recursive: true }) as string[]).sort();
const ignore = (s0: number): IgnoreEntry => ({ rule: "tau-filler", speaker: "adam", s0: asRef(s0), s1: asRef(s0 + 0.4), at: "2026-01-01T00:00:00.000Z" });

describe("a state write that dies half way", () => {
  it("ignores: loses only the entry being added", () => {
    addIgnore("p", ignore(1));
    addIgnore("p", ignore(2));
    dieHalfWay(() => addIgnore("p", ignore(3)));
    addIgnore("p", ignore(4));
    expect(readIgnores("p").map((e) => e.s0)).toEqual([1, 2, 4]);
    dieHalfWay(() => removeIgnore("p", ignore(1)));
    expect(readIgnores("p").map((e) => e.s0)).toEqual([1, 2, 4]);
    expect(filesIn("ignores")).toEqual(["p.json"]); // no temp file left behind
  });

  it("merge acks: loses only the ones being added", () => {
    addMergeAcks("p", ["merge-a", "merge-b"]);
    dieHalfWay(() => addMergeAcks("p", ["merge-c"]));
    addMergeAcks("p", ["merge-d"]);
    expect([...readMergeAcks("p")]).toEqual(["merge-a", "merge-b", "merge-d"]);
    expect(filesIn("acks")).toEqual(["p.json"]);
  });

  it("question sets and their answers stay readable", () => {
    const set = { set: "s", title: "t", verdicts: ["keep", "cut"], marks: [{ id: "a", text: "x", finding: { rule: "tau-filler", s0: 1, s1: 2 } }] } as MarkSet;
    writeMarkSet("p", set);
    setFeedback("p", "s", "a", { verdict: "keep" });
    dieHalfWay(() => writeMarkSet("p", { ...set, title: "other" }));
    expect(readMarkSet("p", "s")?.title).toBe("t");
    dieHalfWay(() => setFeedback("p", "s", "a", { verdict: "cut" }));
    expect(readFeedback("p", "s").a.choices).toEqual(["keep"]);
  });
});

describe("what a state write puts in the file", () => {
  it("is the same text as before the writes went through a temp file", () => {
    addIgnore("p", ignore(1));
    addMergeAcks("p", ["b", "a"]);
    expect(fs.readFileSync(path.join(dir, "ignores", "p.json"), "utf8")).toBe(JSON.stringify({ ignores: [ignore(1)] }, null, 2) + "\n");
    expect(fs.readFileSync(path.join(dir, "acks", "p.json"), "utf8")).toBe(JSON.stringify({ acked: ["a", "b"] }, null, 1));
  });
});
