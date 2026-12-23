/** What a load may cut short in a word list (lib/load-heals.ts). */
import { asRef } from "../lib/clock-types.js";
import { describe, expect, it } from "vitest";
import { healDocument, healed, lateEnds, safeEnds } from "../lib/load-heals.js";
import { resolveProject } from "../lib/resolve-project.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { allRules, runLint } from "../lib/lint/index.js";
import { makeTau } from "../lib/store/make.js";
import { wordsInSpan } from "../lib/word-slice.js";
import { FIXTURES, HOST, clipsOf } from "./edit-table-fixtures.js";

const w = (startTime: number, endTime: number) => ({ startTime, endTime });

describe("words that end too late", () => {
  it("at 2 s, and where the next word starts", () => {
    expect([...lateEnds([w(0, 1), w(1, 5), w(6, 7.5), w(7, 8)])]).toEqual([[1, 3], [2, 7]]);
  });
  it("a cut list has none left", () => {
    const list = [w(0.1, 9), w(9.3, 9.9), w(9.7, 14.7)];
    for (const [i, end] of lateEnds(list)) list[i].endTime = end;
    expect(lateEnds(list).size).toBe(0);
  });
});

describe("the ones it is safe to cut", () => {
  it("all, where no clip's edge is in the word", () => {
    expect([...safeEnds([w(0, 5), w(6, 7)], [{ start: 0, end: 7 }])]).toEqual([[0, 2]]);
  });
  it("not one that would fall to another clip", () => {
    const clips = [{ start: 0, end: 1.5 }, { start: 1.5, end: 10 }];
    expect([...safeEnds([w(0, 5), w(6, 9)], clips)]).toEqual([[1, 8]]);
  });
  it("no clip of a random list changes its words", () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let n = 0; n < 300; n++) {
      let t = 0;
      const list = Array.from({ length: 12 }, () => { t += rnd() * 2; return w(t, t + 0.05 + rnd() * (rnd() < 0.3 ? 6 : 1)); });
      const spans = Array.from({ length: 6 }, () => { const start = rnd() * t; return { start, end: start + rnd() * 6 }; });
      const ends = safeEnds(list, spans);
      const cut = list.map((x, i) => ({ ...x, endTime: ends.get(i) ?? x.endTime }));
      for (const { start, end } of spans) expect(wordsInSpan(cut, start, end).map((x) => x.startTime)).toEqual(wordsInSpan(list, start, end).map((x) => x.startTime));
    }
  });
});

it("an edit that makes a word safe to cut leaves the document it started from alone", () => {
  const doc = FIXTURES.plain();
  const long = "rec-long";
  const words = [{ word: "so", startTime: 0, endTime: 5 }, { word: "yes", startTime: 6, endTime: 7 }];
  doc.mediaLibrary.mediaRefs.push({ id: long, name: long, audio: { duration: 10 }, voiceover: { metadata: { alignment: words } } } as never);
  const clip = (offset: number, duration: number, text: string) => makeTau({ text, mediaRefId: long, offset: asRef(offset), duration });
  const taus = clipsOf(doc);
  taus.push(clip(0, 1.5, "\n"), clip(1.5, 8.5, "so yes\n"));
  const project = resolveProject(doc);
  const ends = (d: typeof doc) => d.mediaLibrary.mediaRefs.find((r) => r.id === long)!.voiceover!.metadata!.alignment!.map((x) => x.endTime);
  expect(ends(project.doc)).toEqual([5, 7]);
  const edit = { type: "replaceTau" as const, tauId: taus.at(-2)!.id, newTaus: [] };
  const [shared, cloned] = [true, false].map((share) => applyEdits(project, [edit, { ...edit, tauId: taus.at(-1)!.id }], { share }).doc);
  expect(ends(cloned)).toEqual([2, 7]);
  expect(ends(shared)).toEqual([2, 7]);
  expect(ends(project.doc)).toEqual([5, 7]);
});

/** A document that needs both repairs: a word that ends too late, and a marker between two letters. */
function damaged() {
  const doc = FIXTURES.plain();
  const ref = doc.mediaLibrary.mediaRefs.find((r) => r.id === HOST)!;
  ref.voiceover!.metadata!.alignment!.at(-1)!.endTime = 19.9;
  const marker = doc.compositions[0].timeline.noAudioTrack!.components![0] as { tauAnchor: { location: number } };
  marker.tauAnchor.location = 0.5;
  return doc;
}

describe("a resolve leaves the document it is given alone", () => {
  it("and hands back a repaired one, the same as a repair in place makes", () => {
    const doc = damaged(), stored = structuredClone(doc), inPlace = damaged();
    const { doc: repaired } = resolveProject(doc);
    healDocument(inPlace);
    expect(doc).toEqual(stored);
    expect(JSON.stringify(repaired)).toBe(JSON.stringify(inPlace));
    expect(JSON.stringify(repaired)).not.toBe(JSON.stringify(stored));
    expect(repaired.sequenceScenes).toBe(doc.sequenceScenes);
  });
  it("that very one, where nothing needs repair", () => {
    const doc = FIXTURES.plain();
    expect(healed(doc)).toBe(doc);
    expect(resolveProject(doc).doc).toBe(doc);
  });
  it("so a lint after it finds the damage a lint of the one rule finds", () => {
    const doc = damaged();
    const of = (name: string) => runLint(damaged(), allRules.filter((r) => r.name === name)).issuesByRule.get(name as "tau-silence");
    resolveProject(doc); // as `descript lint` does for a rule that needs the audio
    const all = runLint(doc, [...allRules].reverse());
    for (const name of ["alignment-word-overlong", "anchor-location-fractional"] as const) {
      expect(of(name)).toHaveLength(1);
      expect(all.issuesByRule.get(name)).toEqual(of(name));
    }
  });
});
