/** problems-mute.test.ts — `descript problems resolve … --mute` on fillers: whose word, from where to where, and what a batch leaves out. Run in this process against a stand-in server. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
    const { out, sent } = await batch([row({ noQuiet: "before" })]);
    expect([sent.map((s) => s.route), /⚠ no quiet before it/.test(out)]).toEqual([["/edit/redact"], true]);
  });
  // the host says "bravo" from 1.2 to 1.8, "charlie" from 2.2 to 2.8
  const batch = async (issues: object[], name = "adam", o: { fillers?: object[]; ids?: (ids: string[]) => string[] } = {}) => {
    const doc = FIXTURES.plain(), comp = compOf(doc).name ?? "", server = { ...replies(), "/doc": { doc }, "/labels": { name, labels: [] }, "/lint": { comp, issues, notRun: [] }, "/edit/redact": { ok: true, queued: true, ticket: "w1" }, "/edit/silence-fillers": { ok: true, queued: true, ticket: "w2" }, "/edit-state?write=w2": { last: { ok: true, op: "silence-fillers", fillers: o.fillers ?? [] } } };
    const { out } = await fst.run("problems", ["list", "--comp", comp], server);
    return fst.run("problems", ["resolve", ...(o.ids ?? ((all) => all))(ids(out)), "--mute", "--project", "p1", "--comp", comp], server);
  };
  const at = (srcStart: number, srcEnd: number, more: object = {}) => row({ speaker: "host", srcStart, srcEnd, compTime: srcStart, text: "bravo", quiet: { t0: srcStart, t1: srcEnd }, ...more });
  it("of several, one that would take another word is left out and named, and so is one with no quiet beside it", async () => {
    const { out, sent } = await batch([at(1.1, 1.9, {}), at(1.15, 2.7, {}), at(3.1, 3.9, { text: "delta", quiet: undefined, noQuiet: "before" })], "host");
    expect(sent).toMatchObject([{ route: "/edit/silence-fillers", body: { spans: [{ s0: 1.1, s1: 1.9 }] } }]);
    expect(out).toMatch(/NOT done: a mute here would also take “charlie”/);
    expect(out).toMatch(/NOT done: no quiet before it/);
  });
  it("several are one write, those with quiet before them alone too; each is told by itself, what the server left with why", async () => {
    const { out, sent, code } = await batch([at(1.1, 1.9), at(3.1, 3.9, { text: "delta", noQuiet: "after" })], "host", { fillers: [{ row: "11112222-aaaa" }, { left: "it is silent already" }] });
    expect(sent).toMatchObject([{ route: "/edit/silence-fillers", body: { spans: [{ s0: 1.1, s1: 1.9 }, { s0: 3.1, s1: 3.9 }] } }]);
    expect(out).toMatch(/muted host for 0\.80 s/);
    expect(out).toMatch(/NOT done: it is silent already/);
    expect([code, /\(row 11112222\)/.test(out)]).toEqual([3, true]);
  });
  it("--ids takes them from a file, as a list of ids or of what --json gave; a file that is neither is an error", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ids-")), file = path.join(dir, "ids.json");
    const from = (say: (ids: string[]) => unknown) => batch([at(1.1, 1.9), at(3.1, 3.9, { text: "delta" })], "host", { ids: (all) => { fs.writeFileSync(file, JSON.stringify(say(all))); return ["--ids", file]; } });
    const spans = [{ body: { spans: [{ s0: 1.1 }, { s0: 3.1 }] } }];
    expect((await from((all) => all)).sent).toMatchObject(spans);
    expect((await from((all) => all.map((id) => ({ id, text: "um" })))).sent).toMatchObject(spans);
    expect(await from(() => ({ id: "a" }))).toMatchObject({ sent: [], out: expect.stringMatching(/not a JSON list of ids/) as string });
    expect(await from(() => [])).toMatchObject({ sent: [], out: expect.stringMatching(/nothing to do/) as string });
    fs.rmSync(dir, { recursive: true });
  });
  it("on a row of another kind, --mute alone asks whom", async () => {
    expect(await mute({ rule: "tau-cut-sound", mutes: [{ speaker: "don", s0: 1, s1: 2 }] })).toMatch(/--mute whom\? This row has a mute for don/);
  });
});
