/**
 * state-write.test.ts — a write of FST's review state that dies half way leaves the file as it
 * was (lib/fst/state-dir.ts updateStateFile), and a file that is corrupt all the same is set aside,
 * not overwritten by the next write (readStateFile). Two processes that write at once each keep what the
 * other wrote (updateStateFile).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { asRef } from "../lib/clock-types.js";
import { addIgnore, readIgnores, removeIgnore, type IgnoreEntry } from "../lib/fst/ignores.js";
import { addMergeAcks, readMergeAcks } from "../lib/fst/merge-acks.js";
import { addResolved, readResolved, type ManualEntry } from "../lib/fst/resolved.js";
import { updateStateFile } from "../lib/fst/state-dir.js";
import { ourCommands } from "./our-files.js";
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

describe("a corrupt state file", () => {
  const row = (id: string): ManualEntry => ({ manual: true, id, op: "trim", at: "2026-01-01T00:00:00.000Z" });
  const STORES = [
    { kind: "ignores", add: (n: number) => addIgnore("p", ignore(n)), count: () => readIgnores("p").length, wrongShape: '{"ignores":{}}', says: /ignored/ },
    { kind: "acks", add: (n: number) => addMergeAcks("p", [`m${n}`]), count: () => readMergeAcks("p").size, wrongShape: '{"acked":[1]}', says: /warn again/ },
    { kind: "resolved", add: (n: number) => addResolved("p", [row(`r${n}`)]), count: () => readResolved("p").length, wrongShape: "null", says: /undo history from before this point is unavailable/ },
  ];
  const at = (kind: string, name = "p.json") => path.join(dir, kind, name);

  it.each(STORES)("$kind: is kept beside the new one, with one warning naming both", ({ kind, add, count, wrongShape, says }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    add(1);
    const cut = fs.readFileSync(at(kind), "utf8").slice(0, 20);
    fs.writeFileSync(at(kind), cut);
    expect(count()).toBe(0);
    add(2);
    expect(count()).toBe(1);
    expect(fs.readFileSync(at(kind, "p.json.corrupt"), "utf8")).toBe(cut);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(`${at(kind)} `);
    expect(warn.mock.calls[0][0]).toContain(at(kind, "p.json.corrupt"));
    expect(warn.mock.calls[0][0]).toMatch(says);

    // it parses but is not one of ours; the first copy stays
    fs.writeFileSync(at(kind), wrongShape);
    add(3);
    expect(count()).toBe(1);
    expect(fs.readFileSync(at(kind, "p.json.corrupt"), "utf8")).toBe(cut);
    expect(fs.readFileSync(at(kind, "p.json.corrupt-2"), "utf8")).toBe(wrongShape);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it.each(STORES)("$kind: a missing file is empty, and nothing is said", ({ kind, count }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(count()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    expect(fs.existsSync(at(kind))).toBe(false);
  });
});

describe("two processes at once", () => {
  it("the editor's server and a command each keep what the other wrote", async () => {
    const writer = ourCommands("test/state-writer.ts");
    const TIMES = 100;
    const done = await Promise.all(["server", "command"].map((who) => writer.start("state-writer", [who, String(TIMES)], { ...process.env, FST_STATE_DIR: dir })));
    expect(done.map((d) => d.stderr)).toEqual(["", ""]);
    expect([readIgnores("p").length, readMergeAcks("p").size, readResolved("p").length]).toEqual([2 * TIMES, 2 * TIMES, 2 * TIMES]);
    expect(filesIn("ignores")).toEqual(["p.json"]); // no lock left behind
  }, 30_000);

  const lock = () => {
    fs.mkdirSync(path.join(dir, "acks"), { recursive: true });
    return path.join(dir, "acks", "p.json.lock");
  };
  it("a lock whose process is gone is taken over", () => {
    fs.writeFileSync(lock(), "999999999");
    addMergeAcks("p", ["a"]);
    expect(filesIn("acks")).toEqual(["p.json"]);
  });
  it("so is one older than any change takes, whoever has its number now", () => {
    fs.writeFileSync(lock(), String(process.ppid));
    fs.utimesSync(lock(), 1, 1);
    addMergeAcks("p", ["a"]);
    expect([...readMergeAcks("p")]).toEqual(["a"]);
  });
  it("a change that fails lets go of the lock, and one inside another is refused, not waited for", () => {
    const target = path.join(dir, "acks", "p.json"), how = { read: () => 0, text: String };
    expect(() => updateStateFile(target, how, () => updateStateFile(target, how, () => 1).now)).toThrow(/cannot start another/);
    expect(updateStateFile(target, how, () => 1).now).toBe(1);
  });
});
