/**
 * receipt.test.ts — what an edit command says it did (lib/receipt.ts, cli/acting.ts), against the
 * editor's real server in this process: the receipt is read off the saved document, and the undo it
 * prints takes back that write and nothing else.
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fstApp, type TestApp } from "./fst-app.js";
import { COMP } from "./fst-e2e-helpers.js";
import { tierDoc } from "./ui-edit-slice.js";
import { writeGeneratedFixture } from "./ui-edit-bleed.js";
import { ourCommands } from "./our-files.js";
import { wordsChanged, type PlaceChange } from "../lib/fst/did.js";
import { carrySteps, receiptLines, receiptOf, type Receipt } from "../lib/receipt.js";
import { EXIT, exitFor, exitOf } from "../cli/exit.js";
import { Refused } from "../lib/refused.js";
import { readResolved } from "../lib/fst/resolved.js";
import { runsOf } from "../cli/revert.js";

const app: TestApp = await fstApp(writeGeneratedFixture("slice", tierDoc()), COMP);
let lintDown = false;
const server = http.createServer((req, res) => {
  if (!lintDown || !req.url?.startsWith("/lint")) return void app.app.handle(req, res);
  res.statusCode = 500;
  res.end("no audio");
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
process.env.FST_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
// the commands remember the rows they listed under ~/.cache
const home = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-"));
vi.stubEnv("HOME", home);
const COMMANDS = ourCommands("cli/fst-ops.ts", "cli/problems.ts", "cli/revert.ts");
const { exitOf: codeOf } = await import("../cli/exit.js");
const { compClips, forgetClips } = await import("../cli/fst-client.js");
beforeEach(() => app.reset(), 60_000);
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
  server.close();
  app.close();
});

interface Ran { code: number; out: string[]; err: string[]; stdout: string[] }
/** Run a command in this process: what it printed on each stream, and its exit code. */
async function run(name: "fst-ops" | "problems" | "revert", args: string[]): Promise<Ran> {
  const out: string[] = [], err: string[] = [], stdout: string[] = [];
  const { argv, exitCode } = process;
  const spies = [
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" "))),
    vi.spyOn(process.stdout, "write").mockImplementation((s) => (stdout.push(String(s)), true)),
    vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" "))),
  ];
  process.argv = ["node", "", ...args];
  process.exitCode = undefined;
  try {
    const { main } = (await COMMANDS.load(name)) as { main: () => Promise<void> };
    const code = await main().then(() => Number(process.exitCode ?? 0), (e: Error) => (err.push(e.message), codeOf(e)));
    return { code, out, err, stdout };
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    for (const s of spies) s.mockRestore();
  }
}
/** What --json left on stdout: the receipt and nothing else. (The server, in this process, logs through
 *  console, which `run` reads apart.) */
function receiptIn({ stdout }: Ran): Receipt {
  expect(stdout).toHaveLength(1);
  return JSON.parse(stdout[0]) as Receipt;
}
/** Each clip of the composition: where it plays, what of, and its words. */
const clips = async () => {
  forgetClips();
  return (await compClips(COMP)).clips;
};
const hash = async (): Promise<string> => ((await (await app.get("/edit-state?settled=1")).json()) as { head: { hash: string } }).head.hash;
const cut = (...more: string[]) => run("fst-ops", ["cut", "--comp", COMP, "--from", "1", "--to", "1.4", ...more]);

describe("an edit through the editor", () => {
  it("resolving a row says whether it is fixed, and one id that is no row makes it partly done", async () => {
    const { issues } = (await (await app.get(`/lint?comp=${COMP}`)).json()) as { issues: { rule: string }[] };
    expect(issues.some((i) => i.rule === "tau-filler")).toBe(true);
    const listed = await run("problems", ["list", "--comp", COMP, "--rule", "tau-filler"]);
    const id = /\b[0-9a-f]{5}\b/.exec(listed.out.join("\n"))?.[0] ?? "";
    const did = await run("problems", ["resolve", id, "zzzzz", "--cut", "--comp", COMP, "--json"]);
    const r = receiptIn(did);
    expect(r.rows?.asked).toEqual([{ id, state: "fixed" }]);
    expect(did.code).toBe(EXIT.partial);
  }, 60_000);

  it("a recheck that fails is said, and the receipt of what was written still comes", async () => {
    lintDown = true;
    const did = await cut("--json");
    lintDown = false;
    const r = receiptIn(did);
    expect(r.rows).toBeUndefined();
    expect(r).toMatchObject({ rowsUnread: expect.stringMatching(/no audio/) as string, saved: true, undo: expect.stringMatching(/--run/) as string });
  }, 60_000);

  it("--json prints the receipt alone on stdout, and the undo it names takes back both rows of the write", async () => {
    const before = await clips();
    // the clip whose end is a cut through a sound: the edge move is one write, on the row and beside it
    const did = await run("fst-ops", ["edge", "--comp", COMP, "--clip", "838b7c13", "--edge", "end", "--to", "-0.4", "--json"]);
    expect(did.code, did.err.join("\n")).toBe(EXIT.done);
    const r = receiptIn(did);
    expect(r.head.before).not.toBe(r.head.after);
    expect(r).toMatchObject({ applied: true, saved: true, runs: [expect.any(String)], heard: [{ composition: COMP, clips: [{ clip: "838b7c13", what: "changed", lost: [{ words: expect.any(String) as string }] }] }] });
    expect(r.rows?.asked).toEqual([expect.objectContaining({ state: "not fixed", now: expect.objectContaining({ rule: "tau-cut-sound" }) as object })]);
    const { rows } = runsOf(readResolved(r.project.id)).find((x) => x.id === r.runs[0])!;
    expect(rows.length).toBeGreaterThan(1);
    const undo = await run("revert", (r.undo ?? "").split(" ").slice(2));
    expect(undo.code, undo.err.join("\n")).toBe(EXIT.done);
    expect(undo.out.join("\n")).toMatch(/undo {5}none: an undo is taken back in the editor/);
    expect(await clips()).toEqual(before);
  }, 60_000);

  it("--if-head of a project that has moved writes nothing, and is refused", async () => {
    const before = await hash();
    const did = await cut("--if-head", "0000000000");
    expect(did.code).toBe(EXIT.refused);
    expect(did.out.join("\n")).not.toMatch(/receipt/);
    expect(did.err.join("\n")).toMatch(/Nothing was written/);
    expect(await hash()).toBe(before);
  }, 60_000);

  it("--open refuses a project the editor does not have open", async () => {
    const did = await run("revert", ["another-project", "--open", "--run", "abcdef12", "--apply"]);
    expect(did.code).toBe(EXIT.refused);
    expect(did.err.join("\n")).toMatch(/not another-project/);
  }, 60_000);
});

describe("what a receipt says", () => {
  it("words: each stretch that differs, a repeated word told apart by its place", () => {
    expect(wordsChanged("so the cat and the dog", "so the cat and a dog")).toEqual([{ lost: "the", gained: "a" }]);
    expect(wordsChanged("a b c", "a b c")).toEqual([]);
  });
  it("what is owed: a sync when the sequence's words changed, a pull for a draft that no longer says what plays, then a check", () => {
    const words = [{ lost: "um" }];
    const heard: PlaceChange[] = [{ sequence: "s", length: [1, 1], words }, { composition: "a", length: [1, 1], clips: [{ clip: "c", what: "changed", lost: [{ at: [0, 1], source: [0, 1], words: "um" }] }] }, { composition: "no-draft", length: [1, 1], words }];
    const runs = carrySteps(heard, { dataToml: "e/data.toml", compositions: ["a"] }).map((s) => s.run);
    expect(runs).toEqual(["descript sync e/data.toml", 'descript pull e/data.toml --composition "a"', "descript check e/data.toml"]);
    expect(carrySteps([{ composition: "a", length: [1, 2], clips: [] }])).toEqual([]);
  });
  it("a write that is not known to be saved says so beside the head", () => {
    const r = receiptOf({ project: { id: "p" }, head: { before: "1", after: "2" }, saved: false, runs: ["abcdefghij"], did: { heard: [], also: [] }, noUndo: "why" });
    expect(receiptLines(r).join("\n")).toMatch(/1 → 2 {2}NOT known to be saved[\s\S]*none: why/);
  });
  it("names an undo only when it is the undo of all of it, and else always the reason", () => {
    const of = { project: { id: "p" }, head: { before: "1", after: "2" }, saved: true, did: { heard: [], also: [] } };
    expect(receiptOf({ ...of, runs: ["abcdefghij"], open: true }).undo).toBe("descript revert p --open --run abcdefgh --apply");
    expect(receiptOf({ ...of, runs: ["abcdefghij"], left: ["moveTaus"] })).toMatchObject({ noUndo: expect.stringMatching(/only part of it \(not moveTaus\)/) as string });
    expect(receiptOf({ ...of, runs: [] }).noUndo).toMatch(/nothing was recorded/);
  });
});

it("exit codes: done, refused, failed, partly done", () => {
  expect([exitFor({ done: 2, not: 0 }), exitFor({ done: 0, not: 1 }), exitFor({ done: 1, not: 1 })]).toEqual([0, 1, 3]);
  expect([exitOf(new Refused("no")), exitOf(new Error("broke"))]).toEqual([1, 2]);
});
