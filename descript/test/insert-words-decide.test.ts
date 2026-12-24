/**
 * Which words of a plan `insert-words` puts in (lib/insert-words.ts), on a real episode's tracks: long
 * and short words put in one speaker's pauses, over the other's talk and away from it.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { BLEED_RATIO, decideInsert, decidedSummary, type Decided, type InsertOptions, type Plan } from "../lib/insert-words.js";
import { recordingWords } from "../lib/recording-words.js";
import { wordSet } from "../lib/store/stored-word.js";
import { textProblems } from "../lib/checked-clips.js";
import { notBefore } from "../lib/no-new.js";
import type { ResolvedProject } from "../lib/types.js";
import { backup } from "./exact-fixtures.js";
import { shared } from "./shared-docs.js";

let p120: ResolvedProject;
beforeAll(async () => { p120 = await backup("120/120-sequence.debackup"); });
const project = () => p120;
const main = (p: ResolvedProject) => p.sequences.reduce((a, b) => (b.formattedWords.length > a.formattedWords.length ? b : a));
const nameOf = (p: ResolvedProject, i: number) => main(p).tracks[i].scene.name!;

/** A word in each of a track's pauses that is long enough, a different length each. */
function inPauses(p: ResolvedProject, track: number, most: number): Plan {
  const words = recordingWords(main(p).tracks[track]);
  const add = words.flatMap((w, i) => {
    const room = (words[i + 1]?.startTime ?? 0) - w.endTime, long = [0.2, 1.4, 0.5, 2.5][i % 4];
    return room > long + 0.2 && room < 30 ? [{ word: `new${i}`, start: w.endTime + 0.1, end: w.endTime + 0.1 + long }] : [];
  });
  return { [nameOf(p, track)]: add.slice(0, most) };
}
const plan = () => inPauses(project(), 0, 60);
const decided = (key: string, opts: InsertOptions) => shared(`insert:${key}`, () => decideInsert(project(), plan(), opts), (d) => [d.project!.doc]);
const byRule = () => decided("rule", {});
const newDrift = (p: ResolvedProject, after: ResolvedProject) => notBefore(textProblems(after.doc), textProblems(p.doc), (d) => d);
const heldFor = (ds: readonly Decided[], why: string) => ds.filter((d) => d.held?.for === why);

describe("decideInsert", () => {
  it("holds some words and puts the others in", () => {
    const { words, project: after } = byRule(), p = project();
    expect(words.length).toBeGreaterThan(20);
    expect(heldFor(words, "likely bleed").length).toBeGreaterThan(0);
    expect(heldFor(words, "pushes out a louder word").length).toBeGreaterThan(0);
    const into = words.filter((d) => !d.held);
    expect(into.length).toBeGreaterThan(0);
    const was = main(p).tracks[0].alignment.length, is = new Set(main(after!).tracks[0].alignment.map((w) => w.word));
    expect(main(after!).tracks[0].alignment.length).toBe(was + into.length);
    expect(words.filter((d) => is.has(d.said.word) === !!d.held)).toEqual([]);
    expect(newDrift(p, after!)).toEqual([]);
  });

  it("costs the text no word that is louder than what it goes to", () => {
    const { words, lost } = byRule();
    expect(lost.length).toBeGreaterThan(0);
    for (const l of lost) {
      const [, word, level] = /^pushed out by "([^"]+)" \(.*?, level (\d+)\)/.exec(l.why) ?? [];
      expect({ why: l.why, in: words.some((d) => !d.held && d.said.word === word), louder: Number(level) >= Math.round(l.level) }).toEqual({ why: l.why, in: true, louder: true });
    }
    for (const d of heldFor(words, "pushes out a louder word")) expect(d.pushesOut.length).toBeGreaterThan(0);
  });

  it("holds as bleed exactly the words under the ratio", () => {
    for (const d of byRule().words) {
      const quiet = d.in.some((s) => s.fate !== "not played" && s.level < BLEED_RATIO * s.other);
      expect({ word: d.said.word, held: d.held?.for === "likely bleed" }).toEqual({ word: d.said.word, held: quiet });
    }
  });

  it("puts in what it is told to: quiet words, words that push out louder ones", () => {
    const { words, lost } = decided("all", { includeQuiet: true, forceDisplace: true });
    expect(words.filter((d) => d.held)).toEqual([]);
    expect(lost.length).toBeGreaterThan(byRule().lost.length);
    expect(heldFor(decided("quiet", { includeQuiet: true }).words, "likely bleed")).toEqual([]);
  });

  it("says of each word that goes in what the text then has", () => {
    const { words, project: after } = byRule(), text = wordSet(main(after!).formattedWords);
    const fates = new Set<string>();
    for (const d of words.filter((x) => !x.held)) for (const s of d.in) {
      if (s.sequence !== d.in[0].sequence || s.at === undefined) continue;
      fates.add(s.fate);
      const w = d.placed!.word;
      expect({ word: w.bare, there: text.has({ bare: w.bare, startTime: s.at, endTime: s.at + (w.endTime - w.startTime) }) }).toEqual({ word: w.bare, there: s.fate === "surfaces" });
    }
    expect([...fates]).toEqual(expect.arrayContaining(["surfaces", "dominated"]));
    expect(decidedSummary(byRule())[0]).toMatch(/^\d+ word\(s\) go in, \d+ held \(\d+ likely bleed, \d+ pushes out a louder word\)\.$/);
  });

  it("a word after the track's last one stands by itself", () => {
    const p = project(), t = main(p).tracks[0], last = t.formattedWords.at(-1)!;
    const clip = t.scene.timeline.superTau.taus.at(-1)!.audioSegment!;
    const start = last.endTime + 0.05, end = Math.min(start + 0.3, clip.offset + clip.duration);
    const { words, project: after } = decideInsert(p, { [t.scene.name!]: [{ word: "goodbye", start, end }] }, { includeQuiet: true, forceDisplace: true });
    expect(words.map((d) => d.held)).toEqual([undefined]);
    const [before, added] = main(after!).tracks[0].formattedWords.slice(-2);
    expect([before.bare, before.trailing, added.bare, added.trailing]).toEqual([last.bare, " ", "goodbye", ""]);
    expect(newDrift(p, after!)).toEqual([]);
  });

  it("a word that has no place is held, and the others go in", () => {
    const p = project(), [name, [good]] = Object.entries(plan())[0];
    const { words, project: after } = decideInsert(p, { [name]: [good, { ...good, word: "?!" }] }, { includeQuiet: true });
    expect(words.map((d) => d.held?.for).sort()).toEqual(["no place", undefined]);
    expect(after).toBeDefined();
  });
});
