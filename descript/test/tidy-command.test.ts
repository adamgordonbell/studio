/**
 * tidy-command.test.ts — `descript tidy` from its command line to its end, both ways: through the editor that has the project
 * open, and straight to Descript. A dry run saves nothing and writes the page; --apply is one write, one run in History, the same
 * document either way; what was judged and left is remembered. The editor's real server; Descript is in memory
 * (test/memory-descript.ts). Which fillers there are and what is heard is given; the pauses are the lint's own.
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = await vi.hoisted(async () => (await import("./walk-stand-ins.js")).ownState());
const { lint, heard } = vi.hoisted(() => ({ lint: vi.fn(), heard: vi.fn() }));
vi.mock("../lib/transport/transport.js", async (orig) => ({ ...(await orig<object>()), getDescriptJWT: (await import("./walk-stand-ins.js")).jwt }));
vi.mock("../lib/audio/resolve-energy.js", async (real) => ({ ...(await real<object>()), resolveProjectEnergy: heard, resolveTrackEnergyAsync: async () => [] }));
vi.mock("../lib/lint/index.js", async (orig) => ({ ...(await orig<object>()), runLint: lint }));

import { fstApp, type TestApp } from "./fst-app.js";
import { exitOf } from "../cli/exit.js";
import { asTrack } from "../lib/clock-types.js";
import { compLength } from "../lib/coordinate-clock.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { readIgnores } from "../lib/fst/ignores.js";
import { readResolved } from "../lib/fst/resolved.js";
import type * as Lint from "../lib/lint/index.js";
import { tauSilenceRule } from "../lib/lint/rules/tau-silence.js";
import { compClip } from "../lib/lint/subject.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";
import { compOf, CUT, FIXTURES, LENGTH, SAID } from "./edit-table-fixtures.js";
import { MemoryDescript } from "./memory-descript.js";
import { ourCommands } from "./our-files.js";
import { writeGeneratedFixture } from "./ui-edit-bleed.js";

const real = await vi.importActual<typeof Lint>("../lib/lint/index.js");
/** the small document with an um, a like and a hmm said in it; each recording is an asset */
const NAMED = { bravo: "um", charlie: "like", delta: "hmm" }, named = (w: string): string => (NAMED as Record<string, string>)[w] ?? w;
const small = (): DescriptDocument => {
  const d = JSON.parse(Object.entries(NAMED).reduce((text, [a, b]) => text.replaceAll(a, b), JSON.stringify(FIXTURES.plain()))) as DescriptDocument;
  for (const r of d.mediaLibrary.mediaRefs) if (!r.audio?.trackSceneIds?.length) Object.assign(r, { assetGuid: `asset-${r.id}`, assetJson: {} });
  return d;
};
/** The words a document's sequence still says. */
const says = (d: DescriptDocument) => new Set(resolveProject(d).sequences[0].formattedWords.map((w) => w.formatted.toLowerCase().replace(/\W/g, "")));
/** Quiet beside the um and the hmm; the like is joined to the word before it. A row for each that is still said. */
const FILLERS = [{ text: "um", more: { quiet: { t0: asTrack(1.1), t1: asTrack(1.9) }, category: "free" } }, { text: "like", more: { noQuiet: "before", category: "near" } }, { text: "hmm", more: { quiet: { t0: asTrack(3.1), t1: asTrack(3.9) }, category: "free" } }];
lint.mockImplementation((d: DescriptDocument, _: unknown, supplied: Parameters<typeof real.runLint>[2]) => {
  const still = says(d), cut = compOf(d), { taus } = cut.timeline.superTau, { issuesByRule } = real.runLint(d, [tauSilenceRule], supplied);
  issuesByRule.set("tau-filler", FILLERS.filter((f) => still.has(f.text)).map(({ text, more }) => {
    const w = SAID.find((x) => named(x.bare) === text)!;
    return { rule: "tau-filler", severity: "warn", message: `filler ${text}`, subject: compClip(taus[0].id, cut.id), at: { clock: "comp", t: w.start }, data: { tauId: taus[0].id, compTime: w.start, compTimeEnd: w.end, srcStart: w.start, srcEnd: w.end, runStart: w.start, runEnd: w.end, spanClock: "track", speaker: "host", text, conf: "high", ...more } };
  }) as never);
  return { issuesByRule, notRun: new Map() };
});
/** the words that are said and not heard: a pause of the talk's own */
let silent: string[] = [];
heard.mockImplementation((p: ResolvedProject) => {
  const rms = new Float64Array(LENGTH * 100).fill(0.0001), still = says(p.doc);
  for (const w of SAID) if (still.has(named(w.bare)) && !silent.includes(w.bare)) rms.fill(0.3, Math.round(w.start * 100), Math.round(w.end * 100));
  return Promise.resolve(new Map(p.doc.mediaLibrary.mediaRefs.map((m) => [m.id, { rms, hz: 100 }])));
});

const LIVE = "11111111-2222-4333-8444-555555555555"; // in Descript, and in no editor
const COMMANDS = ourCommands("cli/tidy.ts");
const app: TestApp = await fstApp(writeGeneratedFixture("small", small()), CUT);
const OPEN = app.backend.projectId;
const server = http.createServer((req, res) => void app.app.handle(req, res));
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
process.env.FST_CHAIN_DIR = "";
const descript = new MemoryDescript(() => "");
vi.stubGlobal("fetch", vi.fn(descript.fetch));
afterAll(() => { server.close(); app.close(); vi.unstubAllGlobals(); fs.rmSync(state, { recursive: true, force: true }); });
beforeEach(async () => {
  silent = [];
  process.env.FST_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await app.reset();
  fs.rmSync(path.join(process.env.FST_STATE_DIR!), { recursive: true, force: true });
  for (const id of [LIVE, OPEN]) descript.put(id, "small", small());
});

async function tidy(project: string, ...more: string[]): Promise<{ code: number; out: string }> {
  const out: string[] = [], { argv, exitCode } = process;
  const spies = [
    ...(["log", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a) => void out.push(a.join(" ")))),
    vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw Object.assign(new Error("ended"), { code }); }) as never),
  ];
  process.argv = ["node", "", project, "--comp", CUT, ...more];
  process.exitCode = undefined;
  try {
    const { main } = (await COMMANDS.load("tidy")) as { main: () => Promise<void> };
    const code = await main().then(() => 0, (e: Error & { code?: number }) => { if (e.message !== "ended") out.push(e.message); return e.message === "ended" ? e.code! : exitOf(e); });
    return { code, out: out.join("\n") };
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    for (const s of spies) s.mockRestore();
  }
}
const PAGE = path.join(state, "page.md");
/** the page, and the ids of its parts */
const page = async (project: string) => {
  const { code, out } = await tidy(project, "--judge", PAGE);
  expect(code, out).toBe(0);
  const text = fs.readFileSync(PAGE, "utf8");
  const under = (h: string) => [...(text.split(`\n## ${h}`)[1] ?? "").split("\n## ")[0].matchAll(/^- `([0-9a-f]{5}[-\w]*)`/gm)].map((m) => m[1]);
  return { code, out, text, likes: under("Likes"), pauses: under("Long") };
};
const marksFile = (marks: object) => { const file = path.join(state, "marks.json"); fs.writeFileSync(file, JSON.stringify(marks)); return file; };
const held = () => app.app.pipeline.session.doc;
const long = (d: DescriptDocument) => compLength(resolveProject(d).compositions[0].taus);
const WAYS = [["through the editor", () => OPEN, held], ["straight to Descript", () => LIVE, () => descript.docOf(LIVE)]] as const;

describe.each(WAYS)("%s", (_, id, now) => {
  it("a dry run saves nothing; its page has the rubrics, the like, and the pause the um's mute will leave", async () => {
    const { code, out, text, likes, pauses } = await page(id());
    expect([code, likes.length, pauses.length], out).toEqual([0, 1, 1]);
    expect(text).toMatch(/Read the whole cut before[^]*Would the sentence say the same[^]*\[like\][^]*Would a listener miss it\?[^]*\*\*\[pause\]\*\*/);
    expect(fs.readFileSync(PAGE.replace(".md", ".cut.md"), "utf8")).toMatch(/hmm/);
    expect(out).toMatch(/1\. um and uh: 1 muted/);
    expect(long(now())).toBeCloseTo(long(small()), 6);
    expect(says(now()).has("um")).toBe(true);
  });
  it("--apply is one run: the um, the like that was judged, the pause; and the close calls are listed", async () => {
    const { likes, pauses } = await page(id()), file = marksFile({ page: "page.md", mute: likes, keep: [], close: [{ id: pauses[0], why: "a turn?" }] });
    const dry = await tidy(id(), "--marks", file);
    expect(dry.out).toMatch(/4\. long pauses: 0 kept, 1 shortened/);
    expect(long(now())).toBeCloseTo(long(small()), 6);
    const { code, out } = await tidy(id(), "--marks", file, "--apply"), log = readResolved(id());
    expect(code, out).toBe(0);
    expect(["um", "like", "hmm"].map((w) => says(now()).has(w))).toEqual([false, false, true]);
    expect(long(small()) - long(now())).toBeGreaterThan(1);
    expect(log.map((r) => r.op)).toEqual(["edit-comp mute", "edit-comp mute", "edit-comp shorten"]);
    expect(new Set(log.map((r) => r.runStamp?.id)).size).toBe(1);
    expect(out).toMatch(/undo +descript revert [^\n]*--run/);
    expect(out).toMatch(/Close calls, to check by ear: [12] [^]*\d s to 0\.\d s: [^\n]*\[pause\][^\n]*\n +a turn\?/);
  });
  it("a pause that is kept stays, and is not asked again; nor is a like that is left", async () => {
    const { pauses } = await page(id()), { code, out } = await tidy(id(), "--marks", marksFile({ page: "page.md", mute: [], keep: pauses }), "--apply");
    expect(code, out).toBe(0);
    expect(long(now())).toBeCloseTo(long(small()), 6);
    expect(readIgnores(id()).map((i) => i.rule).sort()).toEqual(["tau-filler", "tau-silence"]);
    expect(await page(id())).toMatchObject({ likes: [], pauses: [] });
  });
});

it("both ways leave the same document", async () => {
  const { likes } = await page(OPEN), file = marksFile({ mute: likes, keep: [] });
  for (const id of [OPEN, LIVE]) expect((await tidy(id, "--marks", file, "--apply")).code).toBe(0);
  const clips = (d: DescriptDocument) => resolveProject(d).compositions[0].taus.map((t) => [t.id, t.audioSegment?.offset, t.audioSegment?.duration, t.text?.string]);
  expect(clips(held())).toEqual(clips(descript.docOf(LIVE)));
});

describe("what stops it", () => {
  it("a pause to keep that is not there: it would be shortened", async () => {
    const { code, out } = await tidy(LIVE, "--marks", marksFile({ keep: ["zzzzz"] }), "--apply");
    expect([code, out]).toEqual([1, expect.stringMatching(/no pause of this composition has the id zzzzz/)]);
    expect(readResolved(LIVE)).toEqual([]);
  });
  it("a like that is no candidate is left out and said", async () => {
    const { code, out } = await tidy(LIVE, "--marks", marksFile({ mute: ["zzzzz"] }));
    expect([code, out]).toEqual([3, expect.stringMatching(/Left out of the marks:\n {2}zzzzz: no open like or right/)]);
  });
  it("a pause that was not on the page that was judged is left", async () => {
    await page(LIVE);
    fs.writeFileSync(PAGE, fs.readFileSync(PAGE, "utf8").replace(/^- `[0-9a-f]{5}[-\w]*` .*\[pause\].*$/m, ""));
    const { out } = await tidy(LIVE, "--marks", marksFile({ page: "page.md", keep: [] }));
    expect(out).toMatch(/0 shortened[^\n]*\n {2}1 not on the page that was judged/);
  });
});
