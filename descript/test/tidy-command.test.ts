/** tidy-command.test.ts — `descript tidy` from its command line to its end, on a small document and a stand-in store: a dry run
 *  saves nothing and writes the page to judge; with --apply each step is one save and one run in History; what is not a
 *  candidate is said. What the lint finds, and what is heard, is given: they have tests of their own. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asTrack } from "../lib/clock-types.js";
import { compClip } from "../lib/lint/subject.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";
import { compOf, FIXTURES, LENGTH, SAID } from "./edit-table-fixtures.js";

const store = vi.hoisted(() => ({ load: vi.fn(), gate: vi.fn(), save: vi.fn(), loaded: vi.fn(), discard: vi.fn() }));
const { lint, kept, heard } = vi.hoisted(() => ({ lint: vi.fn(), kept: vi.fn(), heard: vi.fn() }));
vi.mock("../lib/store/project-store.js", () => ({ ProjectStore: function ProjectStore() { return store; } }));
vi.mock("../lib/lint/index.js", async (orig) => ({ ...(await orig<typeof import("../lib/lint/index.js")>()), runLint: lint }));
vi.mock("../lib/audio/resolve-energy.js", async (orig) => ({ ...(await orig<typeof import("../lib/audio/resolve-energy.js")>()), resolveProjectEnergy: heard, resolveTrackEnergyAsync: () => Promise.resolve([]) }));
vi.mock("../lib/fst/resolved.js", async (orig) => ({ ...(await orig<typeof import("../lib/fst/resolved.js")>()), addResolved: kept }));
vi.mock("../cli/return-gate.js", () => ({ gateFlags: () => ({}), returnGateBeforeEdit: () => Promise.resolve({ reset: false }) }));
vi.mock("../cli/shared.js", async (orig) => ({ ...(await orig<typeof import("../cli/shared.js")>()), resolveProjectId: () => Promise.resolve({ jwt: "", projectId: "p" }) }));
vi.stubEnv("FST_CHAIN_DIR", "");

import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { main } from "../cli/tidy.js";

/** the document with an um, a like and a hmm said in it */
const NAMED = { bravo: "um", charlie: "like", delta: "hmm" }, named = (w: string): string => (NAMED as Record<string, string>)[w] ?? w;
const doc = JSON.parse(Object.entries(NAMED).reduce((text, [a, b]) => text.replaceAll(a, b), JSON.stringify(FIXTURES.plain()))) as DescriptDocument;
const start = applyEdits(resolveProject(doc), [], { share: true }), cut = compOf(start.doc), COMP = cut.name ?? "";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tidy-")), { argv } = process;
/** The words a document's sequence still says. */
const says = (d: DescriptDocument) => new Set(resolveProject(d).sequences[0].formattedWords.map((w) => w.formatted.toLowerCase().replace(/\W/g, "")));
/** Quiet beside the um and the hmm; the like is joined to the word before it. A row for each that is still said. */
const FILLERS = [{ text: "um", more: { quiet: { t0: asTrack(1.1), t1: asTrack(1.9) }, category: "free" } }, { text: "like", more: { noQuiet: "before", category: "near" } }, { text: "hmm", more: { quiet: { t0: asTrack(3.1), t1: asTrack(3.9) }, category: "free" } }];
const found = (d: DescriptDocument) => {
  const still = says(d), { taus } = compOf(d).timeline.superTau;
  const issues = FILLERS.filter((f) => still.has(f.text)).map(({ text, more }) => {
    const w = SAID.find((x) => named(x.bare) === text)!;
    return { rule: "tau-filler", severity: "warn", message: `filler ${text}`, subject: compClip(taus[0].id, cut.id), at: { clock: "comp", t: w.start }, data: { tauId: taus[0].id, compTime: w.start, compTimeEnd: w.end, srcStart: w.start, srcEnd: w.end, runStart: w.start, runEnd: w.end, spanClock: "track", speaker: "host", text, conf: "high", ...more } };
  });
  return { issuesByRule: new Map([["tau-filler", issues]]), notRun: new Map() };
};

let now: ResolvedProject, printed: string[], exit: unknown;
beforeEach(() => {
  [now, printed, exit] = [start, [], undefined];
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")));
  vi.spyOn(process, "exit").mockImplementation(((code: unknown) => { exit = code; throw new Error("ended"); }) as never);
  for (const f of [...Object.values(store), kept]) f.mockReset();
  lint.mockImplementation(found);
  heard.mockImplementation((p: ResolvedProject) => {
    const rms = new Float64Array(LENGTH * 100).fill(0.0001), still = says(p.doc);
    for (const w of SAID) if (still.has(named(w.bare))) rms.fill(0.3, Math.round(w.start * 100), Math.round(w.end * 100));
    return Promise.resolve(new Map(p.doc.mediaLibrary.mediaRefs.map((m) => [m.id, { rms, hz: 100 }])));
  });
  store.load.mockImplementation(() => Promise.resolve({ project: now, projectInfo: { name: "fixture" }, stored: now.doc }));
  store.gate.mockReturnValue([]);
  store.save.mockImplementation((_: string, p: ResolvedProject) => { now = p; return Promise.resolve({ headRef: "h" }); });
});
afterEach(() => { process.argv = argv; vi.restoreAllMocks(); });

async function tidy(...more: string[]): Promise<string> {
  process.argv = ["node", "tidy.ts", "p", "--comp", COMP, ...more];
  await main().catch((e: unknown) => { if ((e as Error).message !== "ended") throw e; });
  return printed.join("\n");
}
/** the ids of the page, in order */
const page = async () => {
  const file = path.join(dir, "judge.md");
  await tidy("--judge", file);
  const text = fs.readFileSync(file, "utf8");
  return { text, ids: [...text.matchAll(/^- `([0-9a-f]{5})`/gm)].map((m) => m[1]) };
};
const idsFile = (ids: string[]) => { const file = path.join(dir, "ids.json"); fs.writeFileSync(file, JSON.stringify(ids)); return file; };

describe("descript tidy", () => {
  it("a dry run saves nothing; its page has the rubric, and only the like", async () => {
    const { text, ids } = await page(), out = printed.join("\n");
    expect(ids).toHaveLength(1);
    expect(text).toMatch(/Would the sentence say the same[^]*\[like\]/);
    expect(out).toMatch(/1\. um and uh:\n {2}1 muted\n\n2\. like and right: 1 to judge/);
    expect(out).toMatch(/1 a “hmm” is an answer/);
    expect([store.save.mock.calls.length, kept.mock.calls.length, exit]).toEqual([0, 0, 0]);
  });
  it("--apply saves the ums, the likes that were judged and the pause they leave, each as a run of its own", async () => {
    const { ids } = await page();
    printed = [];
    const out = await tidy("--mute", idsFile(ids), "--apply");
    expect(store.save.mock.calls.map((c) => (c[2] as { note: { ops: string[] } }).note.ops)).toEqual([["silence-fillers"], ["silence-fillers"], ["silence"]]);
    const runs = kept.mock.calls.map((c) => new Set((c[1] as { runStamp?: { id: string } }[]).map((r) => r.runStamp?.id)));
    expect(runs.map((r) => r.size)).toEqual([1, 1, 1]);
    expect(new Set(runs.flatMap((r) => [...r])).size).toBe(3);
    expect(["um", "like", "hmm"].map((w) => says(now.doc).has(w))).toEqual([false, false, true]);
    expect(out).toMatch(/joined to the word before: 0:02\.2/);
    expect(out).toMatch(/2\.\d s → 1\.0 s\n {2}saved\. Undo: descript revert p --run \S+ --apply/);
    expect(exit).toBe(0);
  });
  it("an id that is no candidate is left out and said, and nothing goes past a refused save", async () => {
    store.gate.mockReturnValue(["broken"]);
    const out = await tidy("--mute", idsFile(["zzzzz"]), "--apply");
    expect(out).toMatch(/✗ broken/);
    expect(out).toMatch(/Left out of --mute:\n {2}zzzzz: no open like or right/);
    expect([store.save.mock.calls.length, exit]).toEqual([0, 1]);
  });
});
