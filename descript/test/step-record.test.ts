/**
 * The record of the last time a draft and its composition were in step (lib/episode/step-record.ts), as the
 * commands use it: `apply` and `pull` run whole, on episode 125 in a folder, against a store in memory.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ doc: undefined as unknown, dir: "", commits: vi.fn() }));
vi.mock("../cli/shared.js", async (orig) => ({ ...(await orig<typeof import("../cli/shared.js")>()), resolveProjectId: async () => ({ jwt: "", projectId: "p" }) }));
vi.mock("../lib/transport/fetch.js", () => ({ createBackup: async () => ({ doc: structuredClone(h.doc), project: { name: "sandbox" } }) }));
vi.mock("../lib/transport/history.js", () => ({ fetchStageLog: h.commits }));
vi.mock("../cli/open-live.js", () => ({
  openLive: async (_jwt: string, _id: string, o: { resolve: (p: unknown, i: { name: string }) => unknown }) => {
    const { resolveProject } = await import("../lib/doc-helpers.js");
    const project = resolveProject(structuredClone(h.doc) as never);
    o.resolve(project, { name: "sandbox" });
    return { project, store: { commitLog: h.commits, discard: () => {} } };
  },
}));
vi.mock("../cli/live-edit.js", () => ({
  finishLiveEdit: async (e: { apply: boolean; refusals: string[]; project: { doc: unknown } }) => {
    if (e.refusals.length) throw new Error(e.refusals.join("; "));
    if (e.apply) h.doc = structuredClone(e.project.doc);
    return e.apply;
  },
}));
vi.mock("../lib/store/project-store.js", () => ({
  ProjectStore: function ProjectStore() {
    return { discard: () => {}, load: async () => ({ project: (await import("../lib/doc-helpers.js")).resolveProject(structuredClone(h.doc) as never) }) };
  },
}));

import { applyDraft } from "../cli/comp-roundtrip.js";
import { recordBuilt } from "../cli/build-project.js";
import { compositionRow, formatCheck } from "../cli/check-rows.js";
import { main as pullDraft } from "../cli/pull-draft.js";
import { listCompTaus, findComp } from "../lib/comp-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { appliedPlan, clipsListed, handCuts, lastLines, lineOfOneClip, namesCut, withoutLine, wordsOff } from "../lib/episode/live-walk.js";
import { readRecord, RECORDS, writeRecord } from "../lib/episode/step-record.js";
import { COMPOSITION, EDITS } from "../lib/episode/walk-edits.js";
import { mulberry32 } from "../lib/seeded-rng.js";
import { countWords } from "../lib/episode/step-words.js";
import type { DescriptDocument } from "../lib/types.js";
import { interrupted } from "./episode-shapes.js";
import { build, COMP, cutClip, episode125, pull, type Episode } from "./episode-walk-harness.js";

let ep: Episode, dir: string;
const argv = process.argv;
beforeAll(async () => { ep = await build(await episode125()); });

const CUT = "It turns out that, yeah", NEW = "But yeah, I'm starting this new job at Temporal and I'm excited {@3081.24}";
const draftFile = () => path.join(dir, "draft6.md");
const draft = () => fs.readFileSync(draftFile(), "utf8");
const at = () => ({ episodeDir: dir, projectId: "p" });
const withLine = (text: string) => text.replace("# Outro\n", `# Outro\n\n${NEW}\n`);
const without = (text: string) => text.split("\n\n").filter((b) => !b.includes(CUT)).join("\n\n");
const cutByEar = () => { h.doc = cutClip({ ...ep, doc: h.doc as DescriptDocument }, CUT).doc; };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "step-record-"));
  h.doc = structuredClone(ep.doc);
  h.commits.mockReset().mockResolvedValue({ commits: [], partial: false });
  fs.writeFileSync(draftFile(), ep.draft);
  ep.sources.forEach((s, i) => fs.writeFileSync(path.join(dir, `t${i}.md`), s.transcript));
  fs.writeFileSync(path.join(dir, "data.toml"), ['[descript]\nproject_id = "p"', ...ep.sources.map((s, i) => `[[descript.sequence]]\nname = "${s.sequence}"\ntranscript = "t${i}.md"\nunlabelled = ${!!s.unlabelled}`), `[[descript.composition]]\nname = "${COMP}"\ndraft = "draft6.md"`].join("\n"));
});
afterEach(() => { process.argv = argv; vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true }); });
afterAll(() => { h.doc = undefined; });

/** A command run to its end: what it printed, and its exit code. */
async function run(command: "apply" | "pull", ...flags: string[]): Promise<{ out: string; code: number }> {
  const printed: string[] = [];
  const spies = (["log", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" "))));
  let code = 0;
  spies.push(vi.spyOn(process, "exit").mockImplementation(((c: number) => { code = c; throw new Error("ended"); }) as never) as never);
  process.argv = ["node", "", dir, ...flags];
  try {
    await (command === "apply" ? applyDraft([dir, ...flags]) : pullDraft());
  } catch (e) {
    if ((e as Error).message !== "ended") throw e;
  } finally {
    for (const s of spies) s.mockRestore();
  }
  return { out: `${printed.join("\n")}\n`, code };
}

describe("words corrected in the script, and no sync yet", () => {
  // the last says the same words, so only who says them tells
  it.each(["correct a word in the script", "make two words one", "change who says some words"] as const)("%s: pull and apply both stop, and name sync", async (kind) => {
    h.doc = EDITS.sync[kind](ep, mulberry32(2)).doc;
    const was = JSON.stringify(h.doc);
    fs.writeFileSync(draftFile(), withLine(ep.draft));
    for (const r of [await run("pull"), await run("apply", "--apply", "--restore")]) {
      expect(r).toMatchObject({ code: 2, out: expect.stringMatching(/The transcript of ".*" is not its text any more: run `descript sync \S+` first\./) as string });
    }
    expect([JSON.stringify(h.doc) === was, draft() === withLine(ep.draft)]).toEqual([true, true]);
  });
});

describe("apply", () => {
  it("a new line needs no flag once the two were in step; before that it is asked about, and told how a record comes to be", async () => {
    fs.writeFileSync(draftFile(), withLine(ep.draft));
    const first = await run("apply", "--apply");
    expect(first).toMatchObject({ code: 1, out: expect.stringMatching(/--restore --apply`\.\nThere is no record of the two in step.*\.in-step\//) as string });

    fs.writeFileSync(draftFile(), ep.draft);
    expect((await run("apply")).out).toContain("In step already");
    expect(readRecord(at(), COMP)).toBe(ep.draft);

    fs.writeFileSync(draftFile(), withLine(ep.draft));
    const r = await run("apply", "--apply");
    expect([r.code, appliedPlan(r.out)?.created]).toEqual([0, 1]);
    expect(readRecord(at(), COMP)).toBe(draft());
    expect((await run("pull")).out).toContain("In step already");
  });

  it("a clip cut by ear is named, and nothing changes; --restore puts it back", async () => {
    writeRecord(at(), COMP, ep.draft);
    cutByEar();
    const was = JSON.stringify(h.doc), r = await run("apply", "--apply");
    expect(r.code).toBe(1);
    expect(handCuts(r.out)).toEqual([{ line: expect.any(Number) as number, words: expect.stringContaining(CUT) as string }]);
    expect([JSON.stringify(h.doc) === was, draft() === ep.draft, readRecord(at(), COMP) === ep.draft]).toEqual([true, true, true]);
    expect((await run("apply", "--apply", "--restore")).code).toBe(0);
    expect((await run("apply")).out).toContain("In step already");
  });

  it("a line for a composition with only a typed clip left is refused, and says what to do", async () => {
    h.doc = COMPOSITION["type a text clip"](ep, mulberry32(1)).doc;
    expect((await run("pull")).code).toBe(0);
    const headings = draft().split("\n").filter((l) => l.startsWith("#")).join("\n\n");
    fs.writeFileSync(draftFile(), `${headings}\n`);
    expect((await run("apply", "--apply")).code).toBe(0);
    fs.writeFileSync(draftFile(), withLine(`${headings}\n`));
    const was = JSON.stringify(h.doc);
    await expect(run("apply", "--apply")).rejects.toThrow(/no clip of a recording.*build it again/);
    expect(JSON.stringify(h.doc) === was).toBe(true);
  });

  it("both: each is named as whose it is; the pull takes the cut and keeps the line, and then it goes in", async () => {
    writeRecord(at(), COMP, ep.draft);
    cutByEar();
    fs.writeFileSync(draftFile(), withLine(ep.draft));
    const r = await run("apply", "--apply");
    expect(r.code).toBe(1);
    expect(handCuts(r.out).map((c) => c.words)).toEqual([expect.stringContaining(CUT)]);
    expect(r.out).toMatch(/edits of the draft, ready to go in after that:\n {3}line \d+: added "But yeah, I'm starting/);

    const dry = await run("pull", "--dry-run");
    expect([dry.code, lastLines(dry.out, 2)]).toEqual([0, expect.stringMatching(/^--dry-run: nothing written\. 1 edit\(s\) of "draft6" would be taken into draft6\.md\.\n1 edit\(s\) of the draft are not in "draft6" yet: `descript apply /)]);
    expect(draft()).toBe(withLine(ep.draft));
    const p = await run("pull");
    expect(p.code).toBe(0);
    expect(draft()).toBe(withLine(without(ep.draft)));
    expect(p.out).toMatch(/1 edit\(s\) of "draft6".*to take into the draft:\n.*It turns out[^]*1 edit\(s\) of the draft.*kept as they are/);
    expect((await run("apply", "--apply")).code).toBe(0);
    expect(draft()).toBe(withLine(without(ep.draft)));
    expect((await run("pull")).out).toContain("In step already");
  });
});

describe("pull", () => {
  it("only the draft was edited: nothing to take, and it stays, though the composition is as it was built", async () => {
    writeRecord(at(), COMP, ep.draft);
    fs.writeFileSync(draftFile(), without(ep.draft));
    const r = await run("pull");
    expect([r.code, draft()]).toEqual([0, without(ep.draft)]);
    expect(r.out).toMatch(/has no edit that draft6\.md has not\.[^]*cut "/);
    expect(lastLines(r.out, 2)).toBe(`Nothing to write: draft6.md has every edit of "draft6".\n1 edit(s) of the draft are not in "draft6" yet: \`descript apply ${dir} --composition "draft6" --apply\` puts them in.`);
    expect(h.commits).not.toHaveBeenCalled();
  });

  it("a {@t} the draft needs is taken out: an apply has nothing to do, and the pull writes it again", async () => {
    expect((await run("pull")).code).toBe(0);
    const pinned = draft(), pin = / \{@2387[\d.]*\}/;
    expect(pinned).toMatch(pin);
    fs.writeFileSync(draftFile(), pinned.replace(pin, ""));
    const was = JSON.stringify(h.doc);
    expect((await run("apply", "--apply")).code).toBe(0);
    expect(JSON.stringify(h.doc) === was).toBe(true);
    expect((await run("pull")).code).toBe(0);
    expect(draft()).toMatch(pin);
    expect(draft().replace(pin, "")).toBe(pinned.replace(pin, ""));
    expect(readRecord(at(), COMP)).toBe(draft());
    expect((await run("pull")).out).toContain("In step already");
  });

  it("a line that is cut on one side and reworded on the other: refused, with both; --force takes the composition's", async () => {
    writeRecord(at(), COMP, ep.draft);
    cutByEar();
    const edited = ep.draft.replace(`${CUT}, `, "");
    expect(edited).not.toBe(ep.draft);
    fs.writeFileSync(draftFile(), edited);
    const r = await run("pull");
    expect([r.code, draft()]).toEqual([1, edited]);
    expect(r.out).toMatch(/composition: \(cut\)[^]*Not written/);
    expect((await run("pull", "--force")).code).toBe(0);
    expect(draft()).toBe(without(ep.draft));
    expect(readRecord(at(), COMP)).toBe(draft());
  });

  it("a paragraph that is on no tape yet does not stop it", async () => {
    writeRecord(at(), COMP, ep.draft);
    cutByEar();
    const waiting = (text: string) => `${text}\nWords nobody has recorded yet at all.\n`;
    fs.writeFileSync(draftFile(), waiting(ep.draft));
    const r = await run("pull");
    expect([r.code, draft()]).toEqual([0, waiting(without(ep.draft))]);
    expect(r.out).toContain("1 piece(s) of the draft are not on its transcripts, as before");
  });
});

describe("after a build", () => {
  const built = (doc: DescriptDocument, text: string, part = false) => recordBuilt(path.join(dir, "data.toml"), COMP, doc, text, part);
  const WAITING = "Words nobody has recorded yet at all.";

  it("that plays what the draft says: nothing is told", async () => {
    expect(await built(ep.doc, ep.draft)).toEqual([]);
    expect(readRecord(at(), COMP)).toBe(ep.draft);
  });

  it("that plays words the draft does not have: they are told, check fails on as many, apply waits for the pull, and a plain pull brings the draft into line", async () => {
    const said = "far too good and mature an and too good a lead to let that happen.", odd = await interrupted();
    const b = await build({ ...odd, draft: `# One\n\n> Gwyn: ${said}\n\n${WAITING}\n` });
    h.doc = b.doc;
    fs.writeFileSync(draftFile(), b.draft);
    b.sources.forEach((s, i) => fs.writeFileSync(path.join(dir, `t${i}.md`), s.transcript));

    const told = (await built(b.doc, b.draft)).join("\n");
    expect(told).toContain('1 line(s) of the draft are not what "draft6" plays, 1 word(s): 1 said by the other speaker inside a line\n   line 3: + "engineer" (the other speaker)');
    expect(told).toContain("`descript pull ");
    expect([draft(), readRecord(at(), COMP)]).toEqual([b.draft, b.draft]);
    const facts = { at: { episode: dir, projectId: "p", comp: COMP, draft: draftFile() }, draft: "draft6.md", inProject: [COMP], missing: [], fix: "" };
    const row = compositionRow({ ...facts, pull: await pull(b) });
    expect([row.verdict, wordsOff(told.trimStart()), wordsOff(formatCheck([row], []).join("\n"))]).toEqual(["fail", 1, 1]);

    const waits = await run("apply", "--apply");
    expect(waits.code).toBe(1);
    expect(waits.out).toMatch(/plays what draft6\.md does not say, by its build or an edit since[^]*added "Adam: engineer[^]*descript pull/);
    const p = await run("pull");
    expect([p.code, draft()]).toEqual([0, `# One\n\n> Gwyn: far too good and mature an\n\n> Adam: engineer\n\n> Gwyn: and too good a lead to let that happen.\n\n${WAITING}\n`]);
    expect(p.out).toContain("1 piece(s) of the draft are not on its transcripts, as before");
    const now = await pull({ ...b, draft: draft() });
    expect([now.changes, countWords(now.places)]).toEqual([[], ""]);
  });

  it("of a part of the draft (--limit): what it plays is on record, so a pull does not cut the rest", async () => {
    const more = ep.draft.replace(/\n*$/, `\n\n${NEW}\n`);
    fs.writeFileSync(draftFile(), more);
    expect(await built(ep.doc, more, true)).toEqual([]);
    expect(readRecord(at(), COMP)).toBe(ep.draft);
    expect([(await run("pull")).code, draft()]).toEqual([0, more]);
  });
});

it("no record: none there, another project's, another composition's by a like name, or one that cannot be read", () => {
  expect(readRecord(at(), COMP)).toBeUndefined();
  writeRecord({ ...at(), projectId: "q" }, COMP, "x");
  expect(readRecord(at(), COMP)).toBeUndefined();
  writeRecord(at(), "a/b", "y");
  expect([readRecord(at(), "a/b"), readRecord(at(), "a")]).toEqual(["y", undefined]);
  fs.writeFileSync(path.join(dir, RECORDS, `${COMP}.json`), "{");
  expect(readRecord(at(), COMP)).toBeUndefined();
});

it("the live walk's hand cut: a clip of the list that is one line, named by the refusal, and gone after the pull", async () => {
  const doc = h.doc as DescriptDocument;
  const clips = clipsListed(`   #     clip      comp time\n${listCompTaus(findComp(resolveProject(structuredClone(doc)), COMP), undefined, () => "Adam and Gwyn").map((l) => `   ${l}`).join("\n")}\n`);
  expect(clips.length).toBeGreaterThan(5);
  const cut = lineOfOneClip(ep.draft, clips);
  if (!cut) throw new Error("no line is one clip");
  expect(findComp(resolveProject(structuredClone(doc)), COMP).taus.filter((t) => t.id.startsWith(cut.clip))).toHaveLength(1);
  writeRecord(at(), COMP, ep.draft);
  h.doc = cutClip(ep, cut.words).doc;
  const refused = await run("apply", "--apply");
  expect([refused.code, namesCut(refused.out, cut.words), handCuts(refused.out)[0].line]).toEqual([1, true, cut.line]);
  expect(namesCut(refused.out, "some other line that was never there")).toBe(false);
  await run("pull");
  expect(draft()).toBe(withoutLine(ep.draft, cut.line));
});
