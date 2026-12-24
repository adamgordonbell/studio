/**
 * What `insert-words` puts in, and what it says that does to the text (lib/insert-words.ts), on a real episode's tracks: long
 * and short words put in one speaker's pauses, over the other's talk and away from it.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { decideInsert, decidedSummary, type Plan } from "../lib/insert-words.js";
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
const decided = () => shared("insert", () => decideInsert(project(), plan()), (d) => [d.project!.doc]);
const newDrift = (p: ResolvedProject, after: ResolvedProject) => notBefore(textProblems(after.doc), textProblems(p.doc), (d) => d);

describe("decideInsert", () => {
  it("puts in every word that has a place, whatever its level and whatever it pushes out", () => {
    const { words, project: after } = decided(), p = project();
    expect(words.length).toBeGreaterThan(20);
    expect(words.filter((d) => d.noPlace)).toEqual([]);
    const was = main(p).tracks[0].alignment.length, is = new Set(main(after!).tracks[0].alignment.map((w) => w.word));
    expect(main(after!).tracks[0].alignment.length).toBe(was + words.length);
    expect(words.filter((d) => !is.has(d.said.word))).toEqual([]);
    // among them, words quieter than one they push out
    expect(words.some((d) => d.pushesOut.some((l) => l.sequence === d.in[0].sequence && l.level > d.in[0].level!))).toBe(true);
    expect(newDrift(p, after!)).toEqual([]);
  });

  it("names every word the text no longer shows, with the new word that took its place", () => {
    const { words, lost, project: after } = decided(), p = project();
    const gone = p.sequences.flatMap((s, i) => {
      const now = wordSet(after!.sequences[i].formattedWords);
      return s.formattedWords.filter((w) => !now.has(w)).map((w) => `${w.startTime} ${w.formatted}`);
    });
    expect(gone.length).toBeGreaterThan(0);
    expect(lost.map((l) => `${l.at} ${l.word}`)).toEqual(gone);
    const pushed = lost.flatMap((l) => /^pushed out by "([^"]+)"/.exec(l.why)?.[1] ?? []);
    expect(pushed.length).toBeGreaterThan(0);
    for (const word of pushed) expect(words.find((d) => d.said.word === word)?.pushesOut.length).toBeGreaterThan(0);
  });

  it("says of each word that goes in what the text then has", () => {
    const { words, project: after } = decided(), text = wordSet(main(after!).formattedWords);
    const fates = new Set<string>();
    for (const d of words) for (const s of d.in) {
      if (s.sequence !== d.in[0].sequence || s.at === undefined) continue;
      fates.add(s.fate);
      const w = d.placed!.word;
      expect({ word: w.bare, there: text.has({ bare: w.bare, startTime: s.at, endTime: s.at + (w.endTime - w.startTime) }) }).toEqual({ word: w.bare, there: s.fate === "surfaces" });
    }
    expect([...fates]).toEqual(expect.arrayContaining(["surfaces", "dominated"]));
    expect(decidedSummary(decided())[0]).toBe(`${words.length} word(s) go in.`);
  });

  it("a word after the track's last one stands by itself", () => {
    const p = project(), t = main(p).tracks[0], last = t.formattedWords.at(-1)!;
    const clip = t.scene.timeline.superTau.taus.at(-1)!.audioSegment!;
    const start = last.endTime + 0.05, end = Math.min(start + 0.3, clip.offset + clip.duration);
    const { words, project: after } = decideInsert(p, { [t.scene.name!]: [{ word: "goodbye", start, end }] });
    expect(words.map((d) => d.noPlace)).toEqual([undefined]);
    const [before, added] = main(after!).tracks[0].formattedWords.slice(-2);
    expect([before.bare, before.trailing, added.bare, added.trailing]).toEqual([last.bare, " ", "goodbye", ""]);
    expect(newDrift(p, after!)).toEqual([]);
  });

  it("a word that has no place is named with why, and the others go in", () => {
    const p = project(), [name, [good]] = Object.entries(plan())[0];
    const { words, project: after } = decideInsert(p, { [name]: [good, { ...good, word: "?!" }] });
    expect(words.map((d) => d.noPlace).sort()).toEqual(["no letters in it", undefined]);
    expect(after).toBeDefined();
  });
});
