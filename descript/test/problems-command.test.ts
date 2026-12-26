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
  it("list --json is one value: the open rows, or with --all each with its state; a verb that prints a page refuses it", async () => {
    const done = { ...silence(5), resolved: true, resolvedOp: "trim", message: "resolved by trim: 0:05: pause", said: "pause" };
    const answers = { ...replies(), "/lint": { comp: "c", issues: [silence(1), done], notRun: ["not run: tau-silence: x"] } };
    const listed = async (...more: string[]) => JSON.parse((await fst.run("problems", ["list", "--json", "--comp", "c", ...more], answers)).out.replace(/^project .*\n/, "")) as { rows: { id: string; state: string; srcStart: number; kind: string }[]; notRun: string[]; comp: string };
    expect(await listed()).toMatchObject({ comp: "c", notRun: ["not run: tau-silence: x"], rows: [{ id: expect.stringMatching(/^[0-9a-f]{5}$/) as string, state: "open", kind: "silence", srcStart: 1 }] });
    expect((await listed("--all")).rows.map((r) => r.state)).toEqual(["open", "resolved"]);
    expect(await problems(["next", "--json", "--comp", "c"])).toMatchObject({ code: 2, out: expect.stringMatching(/--json goes with list, resolve and fix/) as string });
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

describe("several rows and one option", () => {
  const filler = (srcStart: number, text: string) => ({ ...silence(srcStart), rule: "tau-filler", text, seqStart: srcStart, seqEnd: srcStart + 0.4, message: text });
  const own = (srcStart: number, text: string) => ({ ...filler(srcStart, text), spanClock: "track", category: "free" });
  it.each([["--cut", [filler(1, "um"), filler(5, "uh")], "/edit/cut"], ["--mute", [own(1, "um"), own(5, "uh")], "/edit/redact"], ["--trim", [silence(1), silence(5)], "/edit/trim-silence"]] as const)("%s: each row its own write, once, all in one batch; what was refused is named", async (flag, issues, route) => {
    const { doc } = { doc: FIXTURES.plain() }, comp = compOf(doc).name ?? "";
    const server = { ...replies(), "/doc": { doc }, "/lint": { comp, issues, notRun: [] }, "/labels": { name: "adam", labels: [] }, [route]: { ok: true, queued: true, ticket: "w1" } };
    const [a, b] = ids((await fst.run("problems", ["list", "--comp", comp], server)).out);
    const r = await fst.run("problems", ["resolve", a, b, a, "zzzzz", flag, "--project", "p1", "--comp", comp], server);
    expect(r.sent.map((s) => [s.route, (s.body as { defer?: boolean }).defer])).toEqual([[route, true], [route, true]]);
    expect(r).toMatchObject({ code: 3, out: expect.stringMatching(/zzzzz: NOT done: no row zzzzz/) as string });
  });
});

describe("list --rule filler --dense", () => {
  const doc = FIXTURES.plain(), comp = compOf(doc).name ?? "";
  const server = { ...replies(), "/doc": { doc }, "/lint": { comp, issues: [], notRun: [] } };
  it("only reads, and says when nothing stands out; it goes with a list of fillers alone", async () => {
    const r = await fst.run("problems", ["list", "--rule", "filler", "--dense", "--comp", comp], server);
    expect(r).toMatchObject({ code: 0, sent: [], out: expect.stringMatching(/speaker by speaker[^]*no published episodes[^]*no stretch stands out/) as string });
    expect(await fst.run("problems", ["list", "--dense", "--comp", comp], server)).toMatchObject({ code: 2, out: expect.stringMatching(/--dense goes with/) as string });
  });
});

describe("a filler muted", () => {
  const row = (more: object) => ({ ...silence(1), rule: "tau-filler", text: "um", spanClock: "track", category: "free", ...more });
  const mute = async (more: object, ...who: string[]) => {
    const { out, sent } = await fst.run("problems", ["resolve", "next", "--mute", ...who, ...ON], { ...replies(), "/labels": { name: "adam", labels: [] }, "/lint": { comp: "c", issues: [row(more)], notRun: [] }, "/edit/redact": { ok: true, queued: true, ticket: "w1" } });
    return sent.length ? sent[0].body : out;
  };
  it("is its own speaker's word on their track, also under someone else's; not another's, nor one run into the word beside it", async () => {
    const word = expect.objectContaining({ clock: "track", s0: 1, s1: 2 }) as object;
    expect([await mute({}), await mute({}, "adam"), await mute({ otherTalking: true })]).toEqual([word, word, word]);
    expect(await mute({}, "don")).toMatch(/this filler is adam's, not don's/);
    expect(await mute({ category: "embedded" })).toMatch(/runs into the word beside it/);
  });
  it("on a row of another kind, --mute alone asks whom", async () => {
    expect(await mute({ rule: "tau-cut-sound", mutes: [{ speaker: "don", s0: 1, s1: 2 }] })).toMatch(/--mute whom\? This row has a mute for don/);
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

describe("a cut listed for two reasons", () => {
  const doc = FIXTURES.plain();
  const [t1, t2] = clipsOf(doc).map((t) => t.id);
  const comp = compOf(doc).name ?? "";
  const on = ["--project", "p1", "--comp", comp];
  const find = (rule: string, tauId: string, by: number) => ({ ...silence(1), srcEnd: 1 + by, rule, message: rule, compTime: 6, tauId, moveEdge: { tauId, edge: tauId === t1 ? "end" : "start", toSrcTime: 9 + by, by, why: `by ${by}` } });
  const run = (...args: string[]) => fst.run("problems", args, { ...replies(), "/doc": { doc }, "/edit/trim": { ok: true, queued: true, ticket: "w1" }, "/ignore": { ok: true, ignored: 1 }, "/lint": { comp, issues: [find("tau-suspect-seam", t2, 0.1), find("tau-cut-sound", t1, 0.2)], notRun: [] } });

  it("is one row with both ids, under either rule; each id makes its own finding's move, fix makes neither, an ignore covers both", async () => {
    const { out } = await run("list", "--comp", comp);
    expect(out).toMatch(/^1 row\(s\)/m);
    const [cut, seam] = ids(out);
    for (const rule of ["cut-sound", "seam"]) expect(ids((await run("list", "--rule", rule, "--comp", comp)).out)).toEqual([cut, seam]);
    const moved = async (id: string) => (await run("resolve", id, "--move-edge", ...on)).sent.map((s) => (s.body as { tauId: string }).tauId);
    expect([await moved(cut), await moved(seam)]).toEqual([[t1], [t2]]);
    expect((await run("fix", "--list", ...on)).out).toMatch(/0 with a one-step fix.*[^]*two different moves/);
    expect((await run("resolve", seam, "--ignore", ...on)).sent.map((s) => (s.body as { rule: string }).rule).sort()).toEqual(["tau-cut-sound", "tau-suspect-seam"]);
  });
});

describe("flags", () => {
  it("a span that is not a number is refused, not sent as one", () => {
    expect(() => opFromArgs("mute", { at: "12", span: "abc", speaker: "adam" })).toThrow('--span is a number of seconds, not "abc"');
    expect(() => opFromArgs("spread", { at: "12", first: "adam", span: "" })).toThrow(/--span/);
    expect(opFromArgs("spread", { at: "12", first: "adam", span: "1.5" })).toMatchObject({ args: { span: 1.5 } });
  });
});
