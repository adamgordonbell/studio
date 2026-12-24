/**
 * problems-command.test.ts — `descript problems` and the edit commands from the shell: what they
 * refuse to read, and the exit code when nothing was done. Run in this process against a stand-in server.
 */
import { describe, it, expect } from "vitest";
import { opFromArgs } from "../cli/fst-ops.js";
import { clipsOf, compOf, FIXTURES } from "./edit-table-fixtures.js";
import { standIn } from "./fst-stand-in.js";
import { ourCommands } from "./our-files.js";

const COMMANDS = ourCommands("cli/problems.ts");
const fst = standIn(COMMANDS);
const ON = ["--project", "p1", "--comp", "c"];

const silence = (srcStart: number) => ({ rule: "tau-silence", message: "pause", speaker: "adam", compTime: srcStart, srcStart, srcEnd: srcStart + 1, savedS: 0.5, spanClock: "seq", tauId: "t" });
/** Two pauses, and a server that says `mine` of the command's own writes; the last write it had was someone else's, refused. */
const replies = (mine: object | null = { ok: true, op: "trim-silence" }) => ({
  "/lint": { comp: "c", issues: [silence(1), silence(5)], notRun: [] },
  "/doc": { doc: { compositions: [{ name: "c" }] } },
  "/edit/trim-silence": { ok: true, queued: true, ticket: "w1" },
  "/edit-state": { last: { ok: false, op: "trim-silence", error: "theirs" } },
  "/edit-state?write=w1": { last: mine },
});
async function problems(args: string[], mine?: object | null): Promise<{ sent: string[]; code: number; out: string }> {
  const r = await fst.run("problems", args, replies(mine));
  return { ...r, sent: r.sent.map((x) => x.route) };
}
const ids = (out: string): string[] => [...out.matchAll(/\b[0-9a-f]{5}\b/g)].map((m) => m[0]);

describe("descript problems", () => {
  it("an unknown --rule or --tier is an error that lists them, not an empty list", async () => {
    expect(await problems(["list", "--tier", "urgent"])).toMatchObject({ code: 2, out: expect.stringMatching(/--tier is one of fix, check, info/) as string });
    expect(await problems(["list", "--rule", "fillers"])).toMatchObject({ code: 2, out: expect.stringMatching(/no rule "fillers".*filler, silence/) as string });
  });
  it("--rule silence lists the gaps with it, --rule gap those alone, and either says what was not looked at", async () => {
    const gap = { ...silence(9), rule: "tau-suspect-gap", message: "2.00s gap" };
    const listed = async (rule: string) => {
      const { out } = await fst.run("problems", ["list", "--rule", rule, "--comp", "c"], { ...replies(), "/lint": { comp: "c", issues: [silence(1), gap], notRun: ["not run: tau-suspect-gap: no mix audio", "not run: tau-filler: x"] } });
      return [ids(out).length, /tau-suspect-gap: no mix/.test(out), /tau-filler/.test(out)];
    };
    expect([await listed("silence"), await listed("gap"), await listed("filler")]).toEqual([[2, true, false], [1, true, false], [0, false, true]]);
  });
  it("the same as a program: exit 2, and the reason on stderr", async () => {
    fst.answer(replies());
    expect(await COMMANDS.start("problems", ["list", "--tier", "urgent"], fst.env())).toMatchObject({ code: 2, stderr: expect.stringMatching(/--tier is one of/) as string });
  }, 60_000);

  it("several rows: 1 when none was done, 3 when only some were or nobody can say, 0 when all were; another client's refusal is not theirs; a server that has forgotten says so", async () => {
    const [a, b] = ids((await problems(["list", "--comp", "c"])).out);
    expect([a, b].every(Boolean)).toBe(true);
    const trim = ["resolve", a, b, "--trim", ...ON];
    expect(await problems(trim, { ok: false, op: "trim-silence", error: "head moved" })).toMatchObject({ code: 1, sent: ["/edit/trim-silence", "/edit/trim-silence"], out: expect.stringMatching(/NOT done: trim-silence refused: head moved/) as string });
    expect((await problems(trim)).code).toBe(0);
    expect((await problems(["resolve", a, "zzzzz", "--trim", ...ON])).code).toBe(3);
    expect(await problems(trim, null)).toMatchObject({ code: 3, out: expect.stringMatching(/no longer says how it went/) as string });
    expect((await problems(["resolve", "zzzzz", "yyyyy", "--trim", ...ON])).code).toBe(1);
  });
});

describe("a stretch of tape the composition plays more than once", () => {
  /** the same cut sound in three clips, and a server that drops the row once its clip's edge has moved */
  it("each row asked for is the one resolved, whatever went before it", async () => {
    const doc = FIXTURES.plain();
    const [t1, t2, t3] = clipsOf(doc).map((t) => t.id);
    const comp = compOf(doc).name ?? "";
    const at = (tauId: string, compTime: number) => ({ ...silence(1), rule: "tau-cut-sound", tauId, compTime, raw: { adam: [1, 2] }, moveEdge: { tauId, edge: "end", toSrcTime: 9, by: 0.1, why: "out" } });
    const list = (...rows: object[]) => ({ ...replies(), "/doc": { doc }, "/edit/trim": { ok: true, queued: true, ticket: "w1" }, "/lint": { comp, issues: rows, notRun: [] } });
    const printed = (out: string) => [...out.matchAll(/^ {2}(\S+) /gm)].map((m) => m[1]);
    const [a, b, c] = printed((await fst.run("problems", ["list", "--comp", comp], list(at(t1, 1), at(t2, 6), at(t3, 11)))).out);
    expect(new Set([a, b, c]).size).toBe(3);
    const r = await fst.run("problems", ["resolve", b, "--move-edge", "--project", "p1", "--comp", comp], list(at(t2, 6), at(t3, 11))); // `a` was resolved in between
    expect(r.sent.map((s) => s.body)).toEqual([expect.objectContaining({ comp, tauId: t2 })]);
    expect((await fst.run("problems", ["resolve", a, "--move-edge", "--project", "p1", "--comp", comp], list(at(t2, 6), at(t3, 11)))).sent).toEqual([]);
  });
});

describe("flags", () => {
  it("a span that is not a number is refused, not sent as one", () => {
    expect(() => opFromArgs("mute", { at: "12", span: "abc", speaker: "adam" })).toThrow('--span is a number of seconds, not "abc"');
    expect(() => opFromArgs("spread", { at: "12", first: "adam", span: "" })).toThrow(/--span/);
    expect(opFromArgs("spread", { at: "12", first: "adam", span: "1.5" })).toMatchObject({ args: { span: 1.5 } });
  });
});
