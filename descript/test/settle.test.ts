/**
 * settle.test.ts — `descript settle`: what counts as a change of the words and of the sound (lib/episode/finish.ts), and the
 * command over a scratch git repository with a remote of its own: whose files it commits, what stops it, and a second run.
 * sync, pull and check are stood in for: each has its own tests.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ doc: undefined as unknown, head: "h1", fix: [] as object[], notRun: [] as string[], editor: null as object | null, steps: vi.fn(), look: vi.fn() }));
vi.mock("../lib/episode/step-command.js", () => ({ stepCommand: h.steps }));
vi.mock("../cli/shared.js", async (real) => ({ ...(await real<object>()), resolveProjectId: async (projectId: string) => ({ jwt: "", projectId }) }));
vi.mock("../lib/transport/fetch.js", async (real) => ({ ...(await real<object>()), createBackup: async () => ({ doc: h.doc, headRef: h.head, project: { name: "x" } }) }));
vi.mock("../cli/editor-or-direct.js", () => ({ editorHolding: async () => h.editor }));
vi.mock("../cli/tidy.js", () => ({ lookAt: async () => ({ rows: h.fix, notRun: h.notRun }) }));

import { exitOf } from "../cli/exit.js";
import { applyCompEditPlan, planCompEdits, type CompEditSpec } from "../lib/comp-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { changesSince, nextFinish, printsOf, readFinish, type Finish } from "../lib/episode/finish.js";
import type { DescriptDocument } from "../lib/types.js";
import { CUT, FIXTURES, compOf, marker } from "./edit-table-fixtures.js";
import { ourCommands } from "./our-files.js";

const COMMANDS = ourCommands("cli/settle.ts");
const clip = (d: DescriptDocument, i = 0) => compOf(d).timeline.superTau.taus.filter((t) => t.audioSegment?.mediaRefId)[i];
const edited = (d: DescriptDocument, ...specs: CompEditSpec[]): DescriptDocument => {
  const p = resolveProject(structuredClone(d));
  return applyCompEditPlan(p, planCompEdits(p, CUT, specs)).project.doc;
};
const heading = (d: DescriptDocument, text: string, on = 0): DescriptDocument => {
  const to = structuredClone(d);
  compOf(to).timeline.noAudioTrack!.components.push(marker(`m-${text}-${on}`, clip(to, on).id, text, 0.5));
  return to;
};
const prints = (d: DescriptDocument) => printsOf(resolveProject(structuredClone(d)), CUT);
/** the small document with no heading */
const plain = (): DescriptDocument => {
  const d = FIXTURES.plain();
  compOf(d).timeline.noAudioTrack!.components = [];
  return d;
};

describe("fingerprints", () => {
  it("are the same for the same document, and for one saved and loaded", () => {
    expect(prints(plain())).toEqual(prints(JSON.parse(JSON.stringify(plain())) as DescriptDocument));
  });
  it("a pause changes the sound and not the words", () => {
    const a = prints(plain()), b = prints(edited(plain(), { op: "pause", clip: clip(plain(), 1).id, side: "before", seconds: 0.4 }));
    expect(b.words).toBe(a.words);
    expect(b.sound).not.toBe(a.sound);
  });
  it("a level changes the sound and not the words", () => {
    const d = plain();
    clip(d).audioSegment!.gain = 0.5;
    expect(prints(d).words).toBe(prints(plain()).words);
    expect(prints(d).sound).not.toBe(prints(plain()).sound);
  });
  it("a muted um changes the sound and not the words, though it leaves the text", () => {
    const said = JSON.parse(JSON.stringify(plain()).replaceAll("bravo", "um")) as DescriptDocument, p = resolveProject(structuredClone(said));
    const um = p.sequences[0].tracks.flatMap((t) => t.formattedWords.filter((w) => /um/i.test(w.formatted)).map((w) => ({ t, w })))[0];
    const after = edited(said, { op: "mute", spans: [["host", um.w.startTime, um.w.endTime]] });
    expect(JSON.stringify(compOf(after))).not.toMatch(/\bum\b/i);
    expect(prints(after).words).toBe(prints(said).words);
    expect(prints(after).sound).not.toBe(prints(said).sound);
  });
  it("a heading changes neither, and has a fingerprint of its own; the same heading again is told apart", () => {
    const a = prints(plain()), b = prints(heading(heading(plain(), "One"), "One", 1));
    expect([b.words, b.sound]).toEqual([a.words, a.sound]);
    expect(Object.keys(a.sections)).toEqual(["(opening)"]);
    expect(Object.keys(b.sections)).toEqual(["One", "One (2)"]);
  });
  it("a clip taken out changes the words, the sound, and the section it was in only", () => {
    const d = heading(heading(plain(), "One"), "Two", 1), a = prints(d), b = prints(edited(d, { op: "remove", clip: [clip(d, 2).id] }));
    expect(b.words).not.toBe(a.words);
    expect(b.sound).not.toBe(a.sound);
    expect(b.sections.One).toBe(a.sections.One);
    expect(b.sections.Two).not.toBe(a.sections.Two);
  });
});

describe("the record", () => {
  const now = (o: Partial<Finish> = {}) => ({ at: "t2", project: "p", composition: "c", words: "w", sound: "s", sections: { A: "1" }, open_fix: 0, ...o });
  const was = { version: 1, ...now({ at: "t1", sound_at: "t0" }) } as Finish;
  it("is left as it is when nothing in it changed", () => expect(nextFinish(was, now())).toBe(was));
  it("keeps the time the sound was first seen while the sound is the same", () => {
    expect(nextFinish(was, now({ open_fix: 2 }))).toMatchObject({ at: "t2", sound_at: "t0", open_fix: 2 });
    expect(nextFinish(was, now({ sound: "s2" })).sound_at).toBe("t2");
    expect(nextFinish(was, now({ composition: "d" })).sound_at).toBe("t2");
  });
  it("the order of the headings counts", () => {
    const two = { ...was, sections: { A: "1", B: "2" } };
    expect(changesSince(two, now({ sections: { B: "2", A: "1" } }))).toEqual(["the headings changed"]);
    expect(nextFinish(two, now({ sections: { B: "2", A: "1" } }))).not.toBe(two);
  });
});

describe("the command", () => {
  let root: string, ep: string;
  const PROJECT = "11111111-2222-4333-8444-555555555555";
  const git = (...a: string[]) => execFileSync("git", a, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const write = (f: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
  const inLast = () => git("show", "--name-only", "--format=", "HEAD").split("\n").sort();
  const commits = () => Number(git("rev-list", "--count", "HEAD"));
  const pushed = () => git("rev-parse", "HEAD") === git("ls-remote", "origin", "refs/heads/main").split("\t")[0];

  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "settle-"))), made = path.join(temp, "made");
  /** one repository and its remote, made once; each test has a copy */
  beforeAll(() => {
    root = path.join(made, "work");
    fs.mkdirSync(root, { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", path.join(made, "remote.git")]);
    git("init", "-q", "-b", "main");
    fs.appendFileSync(path.join(root, ".git", "config"), '[user]\nname = t\nemail = t@example.com\n[commit]\ngpgsign = false\n[core]\nhooksPath = /dev/null\n[remote "origin"]\nurl = ../remote.git\nfetch = +refs/heads/*:refs/remotes/origin/*\n');
    write("writing/7/data.toml", `[descript]\nproject_id = "${PROJECT}"\n[descript.sequence]\ntranscript = "t.md"\n[[descript.composition]]\nname = "${CUT}"\ndraft = "d.md"\n[[descript.composition]]\nname = "later"\ndraft = "d2.md"\n[release]\ncomposition = "${CUT}"\n`);
    for (const f of ["t.md", "d.md", "d2.md", "notes.md"]) write(`writing/7/${f}`, `${f}\n`);
    write("other.md", "other\n");
    git("add", "-A");
    git("commit", "-qm", "start");
    git("push", "-qu", "origin", "main");
  });
  let n = 0;
  beforeEach(() => {
    const own = path.join(temp, String(++n));
    fs.cpSync(made, own, { recursive: true });
    root = path.join(own, "work");
    ep = path.join(root, "writing", "7");
    Object.assign(h, { doc: plain(), head: "h1", fix: [], notRun: [], editor: null });
    h.steps.mockReset().mockImplementation((file: string) => {
      if (file.includes("sync-episode")) write("writing/7/t.md", "synced\n");
      if (file.includes("check-episode")) write(`writing/7/.in-step/${CUT}.json`, "{}\n");
      return 0;
    });
  });
  afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

  async function settle(...more: string[]): Promise<{ code: number; out: string }> {
    const out: string[] = [], { argv } = process;
    const spies = [
      ...(["log", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a) => void out.push(a.join(" ")))),
      vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw Object.assign(new Error("ended"), { code }); }) as never),
    ];
    process.argv = ["node", "", ep, ...more];
    try {
      const { main } = (await COMMANDS.load("settle")) as { main: () => Promise<void> };
      const code = await main().then(() => 0, (e: Error & { code?: number }) => { if (e.message !== "ended") out.push(e.message); return e.message === "ended" ? e.code! : exitOf(e); });
      return { code, out: out.join("\n") };
    } finally {
      process.argv = argv;
      for (const s of spies) s.mockRestore();
    }
  }

  it("commits the episode's own files and pushes; what else is changed or staged stays as it was", async () => {
    write("other.md", "mine, staged\n");
    git("add", "other.md");
    write("writing/7/notes.md", "mine, not staged\n");
    write("writing/7/stray.md", "new\n");
    h.notRun = ["comp-draft-missing"]; // of a composition with no draft, and check has been over it
    h.fix = [{ id: "abc12", rule: "tau-cut-sound", tier: "fix", message: "lands on a word", compTime: 61.5 }, { id: "abc13", rule: "x", tier: "fix", ignored: true }, { id: "abc14", rule: "x", tier: "listen" }];
    const { code, out } = await settle();
    expect(code, out).toBe(0);
    expect(inLast()).toEqual([`writing/7/.in-step/${CUT}.json`, "writing/7/finish.json", "writing/7/t.md"]);
    expect(git("status", "--porcelain").split("\n").map((l) => l.trim())).toEqual(["M  other.md", "M writing/7/notes.md", "?? writing/7/stray.md"].map((l) => l.trim()));
    expect(git("diff", "--cached", "--name-only")).toBe("other.md");
    expect(pushed()).toBe(true);
    expect(readFinish(ep)).toMatchObject({ version: 1, project: PROJECT, composition: CUT, open_fix: 1, ...prints(h.doc as DescriptDocument) });
    expect(readFinish(ep)?.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
    expect(out).toContain("1:01.5 abc12 tau-cut-sound: lands on a word");
    expect(out).toContain("writing/7/stray.md");
    expect(h.steps.mock.calls.map((c) => [path.basename(c[0] as string, ".ts"), ...(c as string[]).slice(2)])).toEqual([["sync-episode"], ["pull-draft", "--composition", CUT, "--quiet-in-step"], ["check-episode"]]);
  });
  it("run again with nothing new it commits nothing", async () => {
    await settle();
    const had = commits(), before = fs.readFileSync(path.join(ep, "finish.json"), "utf8"), { code, out } = await settle();
    expect([code, commits(), fs.readFileSync(path.join(ep, "finish.json"), "utf8")]).toEqual([0, had, before]);
    expect(out).toContain("nothing to commit");
  });
  it("--no-push commits only, and the next run pushes it", async () => {
    expect((await settle("--no-push")).code).toBe(0);
    expect(pushed()).toBe(false);
    expect((await settle()).out).toContain("pushed 1 commit(s)");
    expect(pushed()).toBe(true);
  });
  it("--dry-run writes nothing, and says what it would commit", async () => {
    h.steps.mockImplementation(() => 0);
    write("writing/7/d.md", "edited\n");
    const had = commits(), { code, out } = await settle("--dry-run");
    expect(code, out).toBe(0);
    expect([commits(), fs.existsSync(path.join(ep, "finish.json"))]).toEqual([had, false]);
    expect(out).toMatch(/it would commit:\n {2}writing\/7\/d\.md\n {2}writing\/7\/finish\.json/);
    expect(h.steps.mock.calls.every((c) => c.includes("--dry-run"))).toBe(true);
  });
  it.each([["sync", 1], ["pull", 1], ["check", 1], ["check", 3]])("%s ending with %i stops it before the record and the commit", async (which, exit) => {
    h.steps.mockImplementation((file: string) => (file.includes(`/${which}-`) ? exit : 0));
    const had = commits(), { code, out } = await settle();
    expect([code, commits(), fs.existsSync(path.join(ep, "finish.json"))]).toEqual([1, had, false]);
    expect(out).toContain("nothing was committed");
  });
  it("refuses while the editor has unsaved edits, before anything is run", async () => {
    h.editor = { projectId: PROJECT, unsaved: 2, inflightWrites: 0, saving: false };
    const { code, out } = await settle();
    expect(code).toBe(1);
    expect(out).toContain("2 edit(s)");
    expect(h.steps).not.toHaveBeenCalled();
  });
  it("ends when the project was edited under it", async () => {
    const had = commits();
    h.steps.mockImplementation((file: string) => { if (file.includes("check")) h.head = "h2"; return 0; });
    const { code, out } = await settle();
    expect([code, commits()]).toEqual([1, had]);
    expect(out).toContain("edited while it was being settled");
  });
  it("Fix rows that could not all be looked for are null, never 0", async () => {
    h.notRun = ["tau-cut-sound", "comp-draft-missing"];
    expect((await settle()).out).toContain("not counted (not looked at: tau-cut-sound)");
    expect(readFinish(ep)?.open_fix).toBeNull();
  });
  it("a push that is refused leaves the commit, and exits 3", async () => {
    const theirs = `${root}-theirs`;
    execFileSync("git", ["clone", "-q", path.join(path.dirname(root), "remote.git"), theirs], { stdio: "ignore" });
    fs.writeFileSync(path.join(theirs, "x"), "x");
    execFileSync("sh", ["-c", "git add x && git -c user.name=o -c user.email=o@example.com -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -qm x && git push -q"], { cwd: theirs, stdio: "ignore" });
    const had = commits(), { code, out } = await settle();
    expect([code, commits()]).toEqual([3, had + 1]);
    expect(out).toContain("not pushed");
  });
  it("refuses in the middle of a merge", async () => {
    fs.writeFileSync(path.join(root, ".git", "MERGE_HEAD"), `${git("rev-parse", "HEAD")}\n`);
    expect((await settle()).code).toBe(1);
    expect(h.steps).not.toHaveBeenCalled();
  });
});
