/**
 * comp-pause-commands.test.ts — a pause put into a built composition with the commands themselves, against a
 * Descript in memory (test/walk-offline.ts): a dry run saves nothing; saved, `check`, `pull` and `apply` have
 * nothing to do; a rebuild says it would lose it; `revert` takes it out and leaves the document as it was.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const state = await vi.hoisted(async () => (await import("./walk-stand-ins.js")).ownState());
vi.mock("node:child_process", async (orig) => (await import("./walk-stand-ins.js")).programs(await orig()));
vi.mock("../lib/audio/decode-rms.js", async (orig) => ({ ...(await orig<object>()), computeRMS: (await import("./walk-stand-ins.js")).loudness }));
vi.mock("../lib/transport/transport.js", async (orig) => ({ ...(await orig<object>()), getDescriptJWT: (await import("./walk-stand-ins.js")).jwt }));

import { stagesBetween } from "../lib/episode/live-walk.js";
import { loadEpisodePointers } from "../lib/episode/pointers.js";
import { check, DO, run, settled, type Ran, type Walk } from "../scripts/live-walk-stages.js";
import type { DescriptDocument, Tau } from "../lib/types.js";
import type { MemoryDescript } from "./memory-descript.js";
import { holds, walkOf125 } from "./walk-offline.js";

let w: Walk, descript: MemoryDescript, built: DescriptDocument, comp: string;
const doc = (): DescriptDocument => structuredClone(descript.docOf(w.project!));
/** the built one: the project has a plain one of each sequence too */
const taus = (d: DescriptDocument): Tau[] => d.compositions.find((c) => c.name === comp)!.timeline.superTau.taus;
const gaps = (d: DescriptDocument) => taus(d).filter((t) => t.audioSegment && !t.audioSegment.mediaRefId).map((t) => t.audioSegment!.duration);
/** but for the flag that says a text and its words were compared */
const bytes = (d: DescriptDocument) => JSON.stringify(d, (k, v: unknown) => (k === "isAlignmentValid" ? undefined : v));
const ran = async (code: number, file: string, ...args: string[]): Promise<Ran> => {
  const r = await run(w, file, ...args);
  expect(r.code, r.out).toBe(code);
  return r;
};
const edits = () => path.join(w.dir, "pause.json");
const editComp = (code: number, ...more: string[]) => ran(code, "edit-comp.ts", w.project!, edits(), "--comp", comp, ...more);

beforeAll(async () => {
  ({ w, descript } = await walkOf125());
  vi.stubGlobal("fetch", descript.fetch);
  for (const name of stagesBetween(undefined, "in-step")) await holds(w, name, DO[name]);
  comp = loadEpisodePointers(path.join(w.dir, "data.toml")).compositions[0].name;
  built = doc();
  const heard = taus(built).filter((t) => t.audioSegment?.mediaRefId);
  fs.writeFileSync(edits(), JSON.stringify([1, 3].map((i) => ({ op: "pause", before: heard[i].id, seconds: 0.35 }))));
});
afterAll(() => { for (const d of [path.dirname(w.dir), state]) fs.rmSync(d, { recursive: true, force: true }); });

it("a dry run says what it would do, and saves nothing", async () => {
  const { out } = await editComp(0);
  expect(out).toMatch(/pause {3}0\.35 s at /);
  expect(out).toMatch(/quiet there now \d\.\d\d s .* with the pause \d\.\d\d s/);
  expect(bytes(doc())).toBe(bytes(built));
});

it("saved, the composition and its draft are in step", async () => {
  const { out } = await editComp(0, "--apply");
  expect(out.match(/a pause of 0\.35 s put in at /g)).toHaveLength(2);
  expect(gaps(doc())).toEqual([0.35, 0.35]);
  await check(w);
  await settled(w);
  expect(gaps(doc())).toEqual([0.35, 0.35]);
});

it("the same file again is refused", async () => {
  const { out } = await editComp(1, "--apply");
  expect(out).toMatch(/there is a pause at .* already/);
});

it("a rebuild says it would lose them, and does not", async () => {
  const speakers = [`narrator:${w.narrator}`, ...w.speakers.map((s) => `${s.toLowerCase()}:${s}`)].join(",");
  const r = await run(w, "build-project.ts", w.project!, "--draft", w.draft, "--speakers", speakers, "--replace");
  expect(r.code).not.toBe(0);
  expect(r.out).toMatch(/a rebuild would lose 1 edit[^]*edit-comp/i);
  expect(gaps(doc())).toEqual([0.35, 0.35]);
});

it("revert takes them out, and the document is as it was", async () => {
  const { out } = await ran(0, "revert.ts", w.project!);
  expect(out).toMatch(/edit-comp/);
  const back = await ran(0, "revert.ts", w.project!, "--op", "edit-comp pause", "--no-sync", "--apply");
  expect(back.out).toMatch(/2 of 2 row\(s\) undone/);
  expect(bytes(doc())).toBe(bytes(built));
});

it("a silence trim leaves them", async () => {
  await editComp(0, "--apply");
  const { out } = await ran(0, "edit-project.ts", "silence", w.project!, "--comp", comp, "--dry-run");
  expect(out).toMatch(/silen/i);
  const before = taus(doc()).length;
  await ran(0, "edit-project.ts", "silence", w.project!, "--comp", comp, "--no-sync");
  expect(taus(doc()).length).toBeGreaterThanOrEqual(before);
  expect(gaps(doc())).toEqual([0.35, 0.35]);
});
