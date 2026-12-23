/**
 * ignored-gap-batch.test.ts — a gap the editor ignored is left alone by `descript edit silence`
 * after a spread earlier in the episode has moved it, and a gap that merely lands on an ignored
 * one's old sequence times is still trimmed.
 *
 * The stored ignore is what /ignore records (cli/fst-serve.ts): the sequence times of that
 * moment, and the place on each track's own recording (`raw`), which no edit moves. An ignore
 * recorded before a spread is therefore the same `raw` with earlier sequence times.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { uiEdit } from "./exact-fixtures.js";
import { asRef } from "../lib/clock-types.js";
import { addIgnore, readIgnores, type IgnoreEntry } from "../lib/fst/ignores.js";
import { sequencesOf } from "../lib/audio/sequence-of.js";
import { placeOf } from "../lib/fst/finding-stamp.js";
import { buildWordTimingMap, planSilence, type SilenceItem } from "../lib/audio/silence-plan.js";
import type { ResolvedProject } from "../lib/types.js";

let ENERGY = new Map<string, { rms: Float64Array; hz: number }>();
vi.mock("../lib/audio/audio-energy.js", async (orig) => ({
  ...(await orig<typeof import("../lib/audio/audio-energy.js")>()),
  buildHighResEnergyMap: async () => ENERGY,
}));
const { OPERATIONS } = await import("../cli/edit-project.js");

const HZ = 100;
const PID = "p1";
const SPREAD = 2; // seconds an earlier spread put in upstream of every gap here

/** The sequence's level on its own clock: loud over its words, quiet between. */
function energyFor(p: ResolvedProject) {
  const seq = p.sequences[0];
  const ws = seq.formattedWords;
  const rms = new Float64Array(Math.ceil((ws[ws.length - 1].endTime + 5) * HZ)).fill(0.0001);
  for (const w of ws) for (let i = Math.round(w.startTime * HZ); i < Math.round(w.endTime * HZ); i++) rms[i] = 0.3;
  return new Map([[seq.mediaRef.id, { rms, hz: HZ }]]);
}

/** The ignore /ignore would have stored for `it`, its sequence times `shift` seconds from today's. */
const storedFor = (p: ResolvedProject, it: SilenceItem, shift: number): IgnoreEntry => ({
  rule: "tau-silence",
  s0: asRef(it.srcStart + shift),
  s1: asRef(it.srcEnd + shift),
  ...(it.run ? { run: [asRef(it.run[0] + shift), asRef(it.run[1] + shift)] as IgnoreEntry["run"] } : {}),
  raw: placeOf(sequencesOf(p), "tau-silence", it),
});

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "fst-ignored-gap-"));
  vi.stubEnv("FST_STATE_DIR", dir);
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Does the composition still play the middle of the gap after the op? */
async function playsAfterSilence(p: ResolvedProject, it: SilenceItem): Promise<boolean> {
  const { doc } = await OPERATIONS.silence.run(p, { compositionName: p.compositions[0].composition.name, speed: 0 }, { projectId: PID, fetchAudio: async () => "" });
  const mid = (it.srcStart + it.srcEnd) / 2;
  const comp = doc.compositions!.find((c) => c.id === p.compositions[0].composition.id)!;
  return comp.timeline!.superTau!.taus!.some((t) => {
    const a = t.audioSegment;
    return !!a?.mediaRefId && a.offset <= mid && mid < a.offset + a.duration;
  });
}

function plan() {
  const p = uiEdit();
  ENERGY = energyFor(p);
  const items = planSilence(p.compositions[0].taus, ENERGY, buildWordTimingMap(p)).items.filter((it) => it.run);
  expect(items.length).toBeGreaterThan(1);
  return { p, items };
}

describe("edit silence and the ignore store", () => {
  it("trims a gap nobody ignored", async () => {
    const { p, items } = plan();
    expect(await playsAfterSilence(p, items[0])).toBe(false);
  });

  it("leaves an ignored gap alone after an earlier spread moved it", async () => {
    const { p, items } = plan();
    addIgnore(PID, storedFor(p, items[0], -SPREAD));
    expect(readIgnores(PID)[0].raw).toBeDefined();
    expect(await playsAfterSilence(p, items[0])).toBe(true);
  });

  it("still trims a gap that lands on an ignored one's old numbers", async () => {
    const { p, items } = plan();
    const [here, ignored] = items;
    // the ignored gap's place on the tracks, under the sequence times `here` has today
    addIgnore(PID, { ...storedFor(p, here, 0), run: undefined, raw: placeOf(sequencesOf(p), "tau-silence", ignored) });
    expect(await playsAfterSilence(p, here)).toBe(false);
  });

  it("still trims it when the word gap has the same old numbers too", async () => {
    const { p, items } = plan();
    const [here, ignored] = items;
    addIgnore(PID, { ...storedFor(p, here, 0), raw: placeOf(sequencesOf(p), "tau-silence", ignored) });
    expect(await playsAfterSilence(p, here)).toBe(false);
  });
});
