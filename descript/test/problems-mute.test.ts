/** problems-mute.test.ts — `descript problems resolve … --mute` on fillers: whose word, from where to where, and what a batch leaves out. Run in this process against a stand-in server. */
import { describe, it, expect } from "vitest";
import { compOf, FIXTURES } from "./edit-table-fixtures.js";
import { standIn } from "./fst-stand-in.js";
import { ourCommands } from "./our-files.js";

const fst = standIn(ourCommands("cli/problems.ts"));
const ON = ["--project", "p1", "--comp", "c"];
const silence = (srcStart: number) => ({ rule: "tau-silence", message: "pause", speaker: "adam", compTime: srcStart, srcStart, srcEnd: srcStart + 1, savedS: 0.5, spanClock: "seq", tauId: "t" });
const replies = () => ({
  "/lint": { comp: "c", issues: [], notRun: [] },
  "/doc": { doc: { compositions: [{ name: "c" }] } },
  "/edit-state": { last: null },
  "/edit-state?write=w1": { last: { ok: true, op: "redact" } },
});
const ids = (out: string): string[] => [...out.matchAll(/\b[0-9a-f]{5}\b/g)].map((m) => m[0]);

describe("a filler muted", () => {
  const row = (more: object) => ({ ...silence(1), rule: "tau-filler", text: "um", spanClock: "track", category: "free", ...more });
  const mute = async (more: object, ...who: string[]) => {
    const { out, sent } = await fst.run("problems", ["resolve", "next", "--mute", ...who, ...ON], { ...replies(), "/labels": { name: "adam", labels: [] }, "/lint": { comp: "c", issues: [row(more)], notRun: [] }, "/edit/redact": { ok: true, queued: true, ticket: "w1" } });
    return sent.length ? sent[0].body : out;
  };
  it("is its own speaker's word on their track, from quiet to quiet, also under someone else's; not another's, and with a warning where there is no quiet", async () => {
    const word = expect.objectContaining({ clock: "track", s0: 1, s1: 2 }) as object;
    expect([await mute({}), await mute({}, "adam"), await mute({ otherTalking: true })]).toEqual([word, word, word]);
    expect(await mute({}, "don")).toMatch(/this filler is adam's, not don's/);
    expect(await mute({ category: "embedded", quiet: { t0: 0.9, t1: 2.1 } })).toEqual(expect.objectContaining({ s0: 0.9, s1: 2.1 }));
    const { out, sent } = await batch([row({ noQuiet: "after" })]);
    expect([sent.length, /⚠ no quiet after it/.test(out)]).toEqual([1, true]);
  });
  // the host says "bravo" from 1.2 to 1.8, "charlie" from 2.2 to 2.8
  const batch = async (issues: object[], name = "adam") => {
    const doc = FIXTURES.plain(), comp = compOf(doc).name ?? "", server = { ...replies(), "/doc": { doc }, "/labels": { name, labels: [] }, "/lint": { comp, issues, notRun: [] }, "/edit/redact": { ok: true, queued: true, ticket: "w1" } };
    const { out } = await fst.run("problems", ["list", "--comp", comp], server);
    return fst.run("problems", ["resolve", ...ids(out), "--mute", "--project", "p1", "--comp", comp], server);
  };
  it("of several, one that would take another word is left out and named, and so is one with no quiet beside it", async () => {
    const at = (srcStart: number, srcEnd: number, more: object) => row({ speaker: "host", srcStart, srcEnd, compTime: srcStart, text: "bravo", quiet: { t0: srcStart, t1: srcEnd }, ...more });
    const { out, sent } = await batch([at(1.1, 1.9, {}), at(1.15, 2.7, {}), at(3.1, 3.9, { text: "delta", quiet: undefined, noQuiet: "before" })], "host");
    expect(sent.map((s) => (s.body as { s1: number }).s1)).toEqual([1.9]);
    expect(out).toMatch(/NOT done: a mute here would also take “charlie”/);
    expect(out).toMatch(/NOT done: no quiet before it/);
  });
  it("on a row of another kind, --mute alone asks whom", async () => {
    expect(await mute({ rule: "tau-cut-sound", mutes: [{ speaker: "don", s0: 1, s1: 2 }] })).toMatch(/--mute whom\? This row has a mute for don/);
  });
});
