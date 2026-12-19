/**
 * Our roll-up's separators against the text the Descript app itself wrote.
 *
 * The app joins the merge's runs by its own rule (appJoinRule, lib/text/app-rollup.ts). Ours
 * (ourSeparator, lib/resolve-formatted-words.ts) differs ON PURPOSE in two cases
 * (docs/document-format.md "Paragraph breaks"):
 *   - clip change on one track: the app breaks the paragraph, we keep the clip's own spacing —
 *     a cut on a speaker's own track lets the sentence run on;
 *   - interrupted run (another track's silent placeholder won a step between two words of one
 *     clip): the app writes a space, we keep the track's own paragraph break.
 * On the two fixtures whose sequence text the app wrote, every other separator — on the words
 * both texts have side by side — is byte-identical, and the deliberate differences are listed
 * below. A change to either rule shows up here. (The merges' word picks differ in a few places:
 * a separate, known issue, counted as it is today.)
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { appRollup, appJoinRule, type RollWord } from "../lib/text/app-rollup.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { appRollupForSequence, appRollupInputs, type EnergyLayout } from "../lib/resolve-formatted-words.js";
import { storedWordKey } from "../lib/store/sequence-alignment.js";

const real = (clip: string, pos: number, sep = " "): RollWord => ({ word: "w", startTime: 0, endTime: 0, clip, pos, sep });
const ph = (clip: string): RollWord => ({ word: "<PLACEHOLDER>", startTime: 0, endTime: 0, placeholder: true, clip });

describe("appJoinRule (the app's rule, for comparison only)", () => {
  it("inside a run, the clip's own text (its inner break kept)", () => {
    expect(appJoinRule([real("a", 0, " "), ph("a"), real("a", 1, "\n"), real("a", 2)])).toEqual([" ", "\n", ""]);
  });
  it("another track's placeholder between two words of one clip: a space, the clip's break dropped", () => {
    expect(appJoinRule([real("a", 0, "\n"), ph("b"), real("a", 1)])).toEqual([" ", ""]);
  });
  it("a word of the clip skipped by the merge: a space", () => {
    expect(appJoinRule([real("a", 0, "\n"), real("a", 2)])).toEqual([" ", ""]);
  });
  it("a different clip — another track's, or the same track's next — breaks the paragraph", () => {
    expect(appJoinRule([real("0:a", 3, " "), real("1:b", 0, " "), real("0:c", 0)])).toEqual(["\n", "\n", ""]);
  });
  it("a run that kept no words is not the previous clip", () => {
    expect(appJoinRule([real("a", 0, "\n"), ph("b"), ph("c"), ph("b"), real("a", 1)])).toEqual([" ", ""]);
  });
});

type Kind = "clip change on one track" | "interrupted run";

/** `layout` "app-truncating": the merge the app ran when it wrote these fixtures (energy
 *  truncated clip by clip), so the separators are compared on the app's own picks. "true-time":
 *  our rule (ROLLUP_VERSION 2), whose picks differ from the app's on these many-clip tracks. */
async function compare(file: string, layout: EnergyLayout = "app-truncating") {
  const zip = await JSZip.loadAsync(readFileSync(join(__dirname, "fixtures", file)));
  const p = resolveProject(JSON.parse(await zip.file("document.json")!.async("string")));
  const seq = p.sequences.find((s) => s.tracks.length > 1)!;
  const ins = seq.tracks.map((t) => ({ taus: t.scene.timeline.superTau.taus, alignment: t.alignment, energies: t.mediaRef.audio?.energies }));
  const ours = appRollupForSequence(ins, undefined, layout);
  // the same merge, every step, for the app's rule and for each word's clip
  const steps: RollWord[] = [];
  const kept = appRollup(appRollupInputs(ins, layout), { hz: 10, trace: (st) => steps.push(st.word) }).map((k) => k.word);
  const app = appJoinRule(steps);
  expect(kept.length).toBe(ours.length);
  const at = new Map(ours.map((w, j) => [storedWordKey(w), j]));
  const stored = seq.formattedWords;
  const deliberate: string[] = [];
  const counts: Partial<Record<Kind, number>> = {};
  let gaps = 0, other = 0;
  for (let i = 0; i + 1 < stored.length; i++) {
    const j = at.get(storedWordKey(stored[i]));
    if (j === undefined || j + 1 >= ours.length || storedWordKey(ours[j + 1]) !== storedWordKey(stored[i + 1])) continue;
    gaps++;
    if (stored[i].trailing === ours[j].trailing) continue;
    const a = kept[j], b = kept[j + 1];
    const kind: Kind | undefined =
      a.clip === b.clip ? "interrupted run" : a.clip!.split(":")[0] === b.clip!.split(":")[0] ? "clip change on one track" : undefined;
    // a difference is deliberate only where the stored text is exactly the app's rule
    if (!kind || stored[i].trailing !== app[j]) { other++; continue; }
    counts[kind] = (counts[kind] ?? 0) + 1;
    deliberate.push(`${kind}: ${stored[i].formatted}${JSON.stringify(stored[i].trailing)}${stored[i + 1].formatted} @${stored[i].startTime.toFixed(1)} ours ${JSON.stringify(ours[j].trailing)}`);
  }
  const sIdx = new Set(stored.map(storedWordKey));
  return { gaps, other, counts, deliberate, missing: stored.filter((w) => !at.has(storedWordKey(w))).length, extra: ours.filter((w) => !sIdx.has(storedWordKey(w))).length };
}

describe("our separators on the app's own merge, against the app-written fixtures", () => {
  it("fixture 112: equal everywhere but nine interrupted runs, where we keep the track's break", async () => {
    const r = await compare("112/112.debackup");
    expect(r.other).toBe(0);
    expect(r.counts).toEqual({ "interrupted run": 9 });
    expect(r.deliberate).toEqual([
      'interrupted run: um," "I @471.6 ours "\\n"',
      'interrupted run: um," "how @2907.0 ours "\\n"',
      'interrupted run: kill." "I @3944.6 ours "\\n"',
      'interrupted run: I" "fear @3948.7 ours "\\n"',
      'interrupted run: calling" "anything @3968.0 ours "\\n"',
      'interrupted run: anything" "be @3975.8 ours "\\n"',
      'interrupted run: pat" "well, @4002.3 ours "\\n"',
      'interrupted run: guess." "Um, @8787.3 ours "\\n"',
      'interrupted run: uh." "I @9851.5 ours "\\n"',
    ]);
    expect([r.missing, r.extra]).toEqual([2, 2]); // the merges' picks: known, separate
  }, 180_000);

  it("fixture 116: equal everywhere but one clip change on one track, where the sentence runs on", async () => {
    const r = await compare("116/116.debackup");
    expect(r.other).toBe(0);
    expect(r.deliberate).toEqual(['clip change on one track: lid."\\n"so @2503.8 ours " "']);
    expect([r.missing, r.extra]).toEqual([1, 2]); // the merges' picks: known, separate
  }, 180_000);
});

/**
 * Our rule (ROLLUP_VERSION 2: energy at its true time, word clock to the microsecond, the Filler
 * flag honoured) picks differently from the app wherever the app's truncated energy misplaced a
 * crosstalk decision: on these two fixtures every track clip is off the 0.1 s grid (3.7 s and
 * 3.4 s of drift by the end of the longest tracks). Pinned as measured, not as a target: a
 * change in these numbers is a change of our rule, and docs/app-rollup.md says what they were.
 */
describe("our rule (ROLLUP_VERSION 2) against the app-written fixtures", () => {
  it("fixture 112: word picks differ (52 only stored, 67 only ours); separators still the app's two departures, plus one", async () => {
    const r = await compare("112/112.debackup", "true-time");
    expect([r.missing, r.extra]).toEqual([52, 67]);
    expect(r.counts).toEqual({ "interrupted run": 8 });
    expect(r.other).toBe(1);
  }, 180_000);

  it("fixture 116: word picks differ (34 only stored, 41 only ours); the one clip change on one track", async () => {
    const r = await compare("116/116.debackup", "true-time");
    expect([r.missing, r.extra]).toEqual([34, 41]);
    expect(r.counts).toEqual({ "clip change on one track": 1 });
    expect(r.other).toBe(0);
  }, 180_000);
});
