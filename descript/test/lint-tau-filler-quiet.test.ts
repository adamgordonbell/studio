/** lint-tau-filler-quiet.test.ts — which fillers are rows for a mute alone, and that none of them is offered as a cut (tau-filler). */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveProject } from "../lib/doc-helpers.js";
import { trackMeta, type TrackEnergy } from "../lib/audio/resolve-energy.js";
import { runRule } from "../lib/lint/inputs.js";
import { tauFillerRule } from "../lib/lint/rules/tau-filler.js";
import { rowOffer } from "../lib/fst/row-offer.js";
import { CLI } from "../lib/fst/row-policy.js";
import type { FindingRow } from "../lib/fst/routes.js";
import { clipsOf, FIXTURES, LENGTH } from "./edit-table-fixtures.js";
import { tilesTo } from "./tiling-fixture.js";

const HZ = 100;
let labelsDir: string;
beforeAll(() => { labelsDir = fs.mkdtempSync(path.join(os.tmpdir(), "filler-quiet-")); });
afterAll(() => fs.rmSync(labelsDir, { recursive: true }));

type Said = [w: string, start: number, end: number, edges?: [startDb: number, endDb: number]];
/** One speaker: the words said, with sound over each. */
type Track = Said[];
/** Rows of a composition of the first clips of the recording: the whole of it up to 10 s, unless given. */
const rows = (host: Track, guest: Track = [], clips: [number, number][] = [[0, 5], [5, 10]]) => {
  const doc = FIXTURES.plain();
  clips.forEach(([a, b], i) => Object.assign(clipsOf(doc)[i].audioSegment!, { offset: a, duration: b - a }));
  const p = resolveProject(structuredClone(doc));
  const tracks: TrackEnergy[] = p.tracks.map((t, i) => {
    const said = i === 0 ? host : guest, meta = trackMeta(p, t, i)!, rms = new Float64Array(LENGTH * HZ);
    const tiles = said.map(([w, start, end, [startDb, endDb] = [0, 0]]) => ({ kind: "word" as const, w, start, end, startDb, endDb, sttOk: true }));
    fs.writeFileSync(path.join(labelsDir, `${meta.name}.labels.json`), JSON.stringify({ labels: tilesTo(LENGTH, ...tiles) }));
    for (const [, from, to] of said) rms.fill(0.18, Math.round(from * HZ), Math.round(to * HZ));
    return { ...meta, rms, hz: HZ, threshold: 0.01 };
  });
  return runRule(tauFillerRule, doc, { tracks, labelsDir }).map((i) => ({
    ...i.data, message: i.message,
    offers: rowOffer({ ...i.data, rule: "tau-filler", message: "", spanClock: "track" } as unknown as FindingRow, true, CLI).actions.map((x) => x.kind),
  }));
};
const MUTE = ["silence-filler"], EITHER = ["remove-filler", "silence-filler"];
const quiet = expect.objectContaining({ t0: expect.any(Number) as number }) as object;

it("an edge measured loud, with the sound itself quiet beside it: a row, for a mute; the tier that says what may be cut is as it was", () => {
  const ann = ([["so", 1, 1.5], ["um", 2, 2.3, [45, 0]], ["uh", 3, 3.3, [15, 0]], ["yes", 4, 5]] as Track);
  expect(rows(ann)).toMatchObject([{ text: "um", category: "embedded", quiet, offers: MUTE }, { text: "uh", category: "near", quiet, offers: EITHER }]);
});

it("a word that runs straight into it: no quiet, so nothing is free; one with a loud edge is not a row at all", () => {
  const ann = ([["but", 1.88, 2], ["um", 2, 2.3, [45, 0]], ["we", 2.88, 3], ["uh", 3, 3.3, [15, 0]], ["yes", 4, 5]] as Track);
  const [only, ...rest] = rows(ann);
  expect(rest).toEqual([]);
  expect(only).toMatchObject({ text: "uh", noQuiet: "before", message: expect.stringMatching(/no quiet before it/) as string });
  expect(only.quiet).toBeUndefined();
});

it("under the other speaker: quiet on its own track, and still never a cut", () => {
  const ann = ([["so", 1, 1.5], ["um", 2, 2.3], ["yes", 4, 5]] as Track), bob = ([["well", 1.8, 2.6]] as Track);
  expect(rows(ann, bob)).toMatchObject([{ text: "um", category: "free", otherTalking: true, quiet, offers: MUTE }]);
});

it("two in a row with one of them against a word, or a cut between them: the other is a row alone, for a mute", () => {
  const ann = ([["so", 1, 1.5], ["right", 2, 2.3], ["um", 2.4, 2.7, [0, 45]], ["we", 2.7, 3], ["yes", 4, 5]] as Track);
  expect(rows(ann)).toMatchObject([{ text: "right", category: "embedded", quiet, offers: MUTE }]);
  const apart = ([["so", 1, 1.5], ["right", 2, 2.3], ["um", 2.4, 2.7], ["yes", 4, 5]] as Track);
  expect(rows(apart)).toMatchObject([{ text: "right um", category: "free", offers: EITHER }]);
  expect(rows(apart, [], [[0, 2.35], [4, 6]])).toMatchObject([{ text: "right", category: "embedded", offers: MUTE }]);
});
