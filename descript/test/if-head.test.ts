/**
 * if-head.test.ts — `--if-head`: a command's first write is made on the head it names, each later one on
 * the head the one before it left, and nothing on any other. And an ignore, which moves no head, is taken
 * back by the command its receipt names. Against the editor's real server (test/editor-commands.ts).
 */
import { describe, expect, it } from "vitest";
import { COMP } from "./fst-e2e-helpers.js";
import { editorCommands, receiptIn } from "./editor-commands.js";
import { EXIT } from "../cli/exit.js";

const { app, run, down, ON } = await editorCommands();
const cut = (from: number, ...more: string[]) => run("fst-ops", ["cut", ...ON, "--from", String(from), "--to", String(from + 0.2), "--json", ...more]);
/** Somebody else's write, just before the command's `nth`. */
const elsewhere = (nth: number) => {
  let n = 0;
  down.beforeEdit = async () => {
    if (++n !== nth) return;
    const r = await app.post("/edit/delete-range", { data: { kind: "comp", comp: COMP, t0: 6, t1: 6.1, projectId: app.backend.projectId } });
    expect(r.status(), await r.text()).toBeLessThan(300);
  };
};
describe("--if-head", () => {
  it("an undo of several runs: each write is made on the head the one before it left, and on no other", async () => {
    const first = receiptIn(await cut(1));
    for (const from of [2, 3]) expect((await cut(from)).code).toBe(EXIT.done);
    const undo = async (...more: string[]) => {
      const did = await run("revert", [first.project.id, "--open", "--since", first.runs[0], "--json", ...more]);
      down.beforeEdit = undefined;
      return did;
    };
    const head = async () => ((await (await app.get("/edit-state?settled=1")).json()) as { saved: string }).saved;
    expect(receiptIn(await undo())).toMatchObject({ applied: false, then: [{ run: `descript revert --project ${first.project.id} --since ${first.runs[0]} --open --apply` }] });

    const from = await head();
    elsewhere(1);
    const none = await undo("--apply", "--if-head", from);
    expect(none.code).toBe(EXIT.refused);
    expect(none.stdout.join() + none.err.join()).toMatch(/head moved/);

    const now = await head();
    elsewhere(2);
    const some = await undo("--apply", "--if-head", now);
    expect(some.code).toBe(EXIT.partial);
    const { notDone = [], heard } = receiptIn(some);
    expect(heard).toHaveLength(1);
    expect(notDone.length).toBeGreaterThan(1);
    expect(notDone.filter((l) => !l.includes("head moved"))).toEqual([]);

    const rest = await undo("--apply", "--if-head", await head());
    expect(rest.code, rest.err.join("\n")).toBe(EXIT.done);
    expect(receiptIn(rest).notDone).toBeUndefined();
  }, 60_000);
  it("is refused where nothing is written", async () => {
    for (const [name, args] of [["problems", ["list"]], ["revert", ["p", "--open"]]] as const) {
      const did = await run(name, [...args, "--if-head", "0000000000"]);
      expect(did.code).toBe(EXIT.error);
      expect(did.err.join()).toMatch(/only reads/);
    }
  }, 60_000);
});

it("an ignore is taken back by the command its receipt names, and neither is made on another head", async () => {
  const listed = await run("problems", ["list", "--comp", COMP, "--rule", "tau-filler"]);
  const id = /\b[0-9a-f]{5}\b/.exec(listed.out.join("\n"))?.[0] ?? "";
  const ignore = (flag: string, ...more: string[]) => run("problems", ["resolve", id, flag, ...ON, "--json", ...more]);
  expect((await ignore("--ignore", "--if-head", "0000000000")).code).toBe(EXIT.refused);
  const did = await ignore("--ignore");
  expect(did.code, did.err.join("\n")).toBe(EXIT.done);
  const r = receiptIn(did);
  expect(r).toMatchObject({ rows: { asked: [{ id, state: "ignored" }] }, undo: `descript problems resolve ${id} --project ${app.backend.projectId} --unignore --comp "${COMP}"` });
  expect((await ignore("--ignore")).code).not.toBe(EXIT.done);
  const back = await ignore("--unignore");
  expect(back.code, back.err.join("\n")).toBe(EXIT.done);
  expect(receiptIn(back).rows?.asked).toEqual([expect.objectContaining({ id, state: "open again" })]);
  expect((await ignore("--unignore")).code).toBe(EXIT.refused);
}, 60_000);

it("a plan read as JSON: what `fix --list` would run", async () => {
  const fix = receiptIn(await run("problems", ["fix", "--list", "--comp", COMP, "--json"]));
  expect(fix).toMatchObject({ applied: false, saved: false, runs: [] });
  expect(fix.then[0].run).toMatch(/^descript problems resolve [0-9a-f]{5} --/);
}, 60_000);
