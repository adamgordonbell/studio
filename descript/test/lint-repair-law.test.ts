/**
 * lint-repair-law.test.ts — what a fix owes, for every rule that has one:
 *
 *   it repairs        the rule, run again on the repaired document, finds nothing it calls fixable
 *   only that         nothing changed but what the finding is about (`changes`, by the thing's id)
 *   it is settled     run again it has nothing to do
 *   it is taken back  the undo of what `lint --fix` records gives the document back, where
 *                     lib/fst/fix-ops.ts says anything is recorded
 *
 *   it is closed      any finding it makes is of a rule its row in lib/fst/may-make.ts names
 *
 * Each finding's own repair clears that finding, too.
 *
 * A rule with a fix and no case here does not compile. Each case is a small document that breaks the
 * rule (test/edit-table-fixtures.ts). Then all the fixes together, on stretches of an episode broken at random.
 */
import { aboutOf } from "../lib/lint/subject.js";
import type { Issue } from "../lib/lint/types.js";
import { describe, expect, it } from "vitest";
import { asTrack } from "../lib/clock-types.js";
import { makeTau, storeWords } from "../lib/doc-helpers.js";
import { delta, knownIssue } from "../lib/fst/delta.js";
import { fixOp } from "../lib/fst/fix-ops.js";
import { MAY_MAKE } from "../lib/fst/may-make.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { REPAIRS, repairEdits, repairOf, type RepairedRule } from "../lib/lint/repairs.js";
import { allRules, isDocOnly, planFixRuns, runLint } from "../lib/lint/index.js";
import type { LiveRule } from "../lib/lint/rule-names.js";
import { healed } from "../lib/load-heals.js";
import { resolveProject } from "../lib/resolve-project.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { AlignmentWord, DescriptDocument, ResolvedProject } from "../lib/types.js";
import { CUT, FIXTURES, HOST, SEQ, clipsOf, compOf, volume } from "./edit-table-fixtures.js";
import { mulberry32 } from "./seeded-rng.js";
import { loadDoc } from "./fst-commit-fuzz-util.js";
import { sliceOf } from "./ui-edit-slice.js";
import { halved, parting, revert, settled } from "./undo-harness.js";

interface Case {
  /** what is wrong with it */
  says: string;
  doc: () => DescriptDocument;
  /** what the fix may change: `<kind>/<id>` of the document's own lists */
  changes: string[];
  /** 0: a thing the rule does not report, which its repair then leaves alone too */
  finds?: 0;
  /** findings that stay, none of them called fixable */
  stays?: number;
}

const refOf = (doc: DescriptDocument, id: string) => doc.mediaLibrary.mediaRefs.find((r) => r.id === id)!;
const metaOf = (doc: DescriptDocument, id: string) => refOf(doc, id).voiceover!.metadata!;
const but = (doc: DescriptDocument, damage: (doc: DescriptDocument) => void): DescriptDocument => (damage(doc), doc);
const SEQUENCE = [`mediaRefs/${SEQ}`, `transcripts/script-${SEQ}`, `compositions/${CUT}`];

/** The host's track in two clips, the second with `text` over ten seconds that hold "Kilo … oscar". */
const hostInTwo = (text: string) => but(FIXTURES.plain(), (doc) => {
  const { taus } = doc.sequenceScenes![0].timeline.superTau;
  const said = taus[0].text.string;
  const clip = (id: string, offset: number, words: string) => ({ ...makeTau({ text: words, mediaRefId: HOST, offset: asTrack(offset), duration: 10 }), id });
  taus.splice(0, 1, clip("seq-host-clip", 0, said.slice(0, said.indexOf("Kilo"))), clip("seq-host-rest", 10, text));
  const src = metaOf(doc, SEQ).alignmentSource as { offset: number; tauId: string }[];
  src[2].tauId = "seq-host-rest";
});

/** Two recordings' worth of clips over one overlong word: one clip ends inside it. */
const overlongUnderAnEdge = () => but(FIXTURES.plain(), (doc) => {
  const words = [{ word: "so", startTime: 0, endTime: 5 }, { word: "yes", startTime: 6, endTime: 9 }];
  doc.mediaLibrary.mediaRefs.push({ id: "rec-long", audio: { duration: 10 }, voiceover: { metadata: { alignment: words } } } as never);
  const clip = (offset: number, duration: number, text: string) => makeTau({ text, mediaRefId: "rec-long", offset: asTrack(offset) as never, duration });
  clipsOf(doc).push(clip(0, 1.5, "\n"), clip(1.5, 8.5, "so yes\n"));
});

const CASES: Record<RepairedRule, Case[]> = {
  "alignment-word-overlong": [
    { says: "a word of 5 s", doc: () => but(FIXTURES.plain(), (d) => { metaOf(d, HOST).alignment!.at(-1)!.endTime = 19.9; }), changes: [`mediaRefs/${HOST}`] },
    { says: "two, and a clip's edge is in one", doc: overlongUnderAnEdge, changes: ["mediaRefs/rec-long"], stays: 1 },
  ],
  "anchor-location-fractional": [
    {
      says: "a marker between two letters, and one on a clip that is gone",
      doc: () => but(FIXTURES.plain(), (d) => {
        const [a, b] = compOf(d).timeline.noAudioTrack!.components as { tauAnchor: { tauId: string; location: number } }[];
        a.tauAnchor.location = 0.5;
        Object.assign(b.tauAnchor, { tauId: "gone", location: 0.5 });
      }),
      changes: [`compositions/${CUT}`],
    },
    { says: "only on a clip that is gone", doc: () => but(FIXTURES.plain(), (d) => { Object.assign((compOf(d).timeline.noAudioTrack!.components[0] as { tauAnchor: object }).tauAnchor, { tauId: "gone", location: 0.5 }); }), changes: [], finds: 0 },
  ],
  "tau-text-drift": [
    { says: "a track clip with no text over five words", doc: () => hostInTwo("\n"), changes: ["sequenceScenes/seq-host", ...SEQUENCE] },
    { says: "a track clip that lacks a word", doc: () => hostInTwo("Kilo lima november oscar.\n"), changes: ["sequenceScenes/seq-host", ...SEQUENCE] },
    {
      says: "a recording's transcript that lacks a word",
      doc: () => but(FIXTURES.plain(), (d) => { const t = d.transcripts[0].timeline.superTau.taus[0]; t.text.string = t.text.string.replace("bravo, ", ""); }),
      changes: [`transcripts/script-${HOST}`],
    },
    { says: "a word the recording lacks: not ours to mend", doc: () => but(FIXTURES.plain(), (d) => { clipsOf(d)[0].text.string = "Zulu "; }), changes: [], stays: 1 },
  ],
  "comp-shorten-gaps-flag": [{ says: "the flag", doc: FIXTURES.cards, changes: [`compositions/${CUT}`] }],
  "comp-components-unordered": [
    { says: "cards the wrong way round", doc: () => but(FIXTURES.plain(), (d) => { compOf(d).timeline.cards!.components.reverse(); }), changes: [`compositions/${CUT}`] },
    { says: "markers too, and a tie", doc: () => but(FIXTURES.cards(), (d) => { const { cards, noAudioTrack } = compOf(d).timeline; cards!.components.reverse(); for (const m of noAudioTrack!.components as { sortTiebreaker: number }[]) m.sortTiebreaker = 0.002; }), changes: [`compositions/${CUT}`] },
  ],
  "comp-video-card-no-source": [
    { says: "a card with no layer", doc: () => but(FIXTURES.cards(), (d) => { Object.assign(compOf(d).timeline.cards!.components[1], { layers: [], layoutInfo: undefined }); (compOf(d) as { storyboardCues?: unknown }).storyboardCues = []; }), changes: [`compositions/${CUT}`] },
    { says: "no scene in the project has a picture", doc: () => but(FIXTURES.plain(), (d) => { compOf(d).isVideo = true; }), changes: [], stays: 2 },
  ],
  "doc-duplicate-effect-id": [
    { says: "one effect on two clips", doc: () => but(FIXTURES.cards(), (d) => { clipsOf(d)[1].audioSegment!.effects = [volume("cut-1-volume")]; }), changes: [`compositions/${CUT}`] },
  ],
  "doc-duplicate-card-layer-id": [
    { says: "one layer on two cards", doc: () => but(FIXTURES.cards(), (d) => { const [, b, c] = compOf(d).timeline.cards!.components as { layers: { id: string }[] }[]; c.layers[0].id = b.layers[0].id; }), changes: [`compositions/${CUT}`] },
  ],
  "seq-alignment-source-schema": [
    { says: "another tool's entries", doc: () => but(FIXTURES.plain(), (d) => { Object.assign(metaOf(d, SEQ), { alignmentSource: [{ index: 0, offset: 0, mediaRefId: HOST }] }); }), changes: SEQUENCE },
    { says: "none", doc: () => but(FIXTURES.plain(), (d) => { Object.assign(metaOf(d, SEQ), { alignmentSource: [] }); }), changes: SEQUENCE },
    { says: "a clip that is gone, and a hole", doc: () => but(FIXTURES.plain(), (d) => { const s = metaOf(d, SEQ).alignmentSource as { tauId: string; duration: number }[]; s[0].tauId = "gone"; s[1].duration = 3; }), changes: SEQUENCE },
  ],
  "seq-stored-vs-rebuilt": [
    {
      says: "words of the tracks that the sequence lacks",
      doc: () => but(FIXTURES.plain(), (d) => {
        const meta = metaOf(d, SEQ), gone = ["bravo", "hotel"];
        storeWords(meta, { alignment: meta.alignment!.filter((w) => !gone.includes(w.word)) });
        for (const s of [...d.transcripts.filter((t) => t.id === `script-${SEQ}`), ...d.compositions])
          for (const t of s.timeline.superTau.taus) t.text.string = t.text.string.replace("bravo, ", "").replace("hotel, ", "");
      }),
      changes: SEQUENCE,
    },
  ],
  "tau-contiguous-split": [
    { says: "every clip in two", doc: () => halved(resolveProject(FIXTURES.plain())).doc, changes: [`compositions/${CUT}`] },
    { says: "in the second of two compositions with one name", doc: () => but(halved(resolveProject(FIXTURES.plain())).doc, (d) => { d.compositions.unshift({ ...structuredClone(FIXTURES.plain().compositions[0]), id: "first", timeline: { superTau: { taus: [] } } as never }); }), changes: [`compositions/${CUT}`] },
  ],
  "track-speaker-change-break": [
    { says: "breaks where the other speaker comes in", doc: FIXTURES.plain, changes: ["sequenceScenes/seq-host", "sequenceScenes/seq-guest"] },
  ],
};

const lintOf = (doc: DescriptDocument, name: LiveRule) => runLint(doc, allRules.filter((r) => r.name === name));
const LOAD_HEALED: readonly LiveRule[] = (Object.keys(REPAIRS) as LiveRule[]).filter((r) => REPAIRS[r] === "on-load");

/** The document read, and written with the rule's fix, as `descript lint --fix --rule <name>` does. */
function fixed(doc: DescriptDocument, name: LiveRule): { pre: ResolvedProject; after: ResolvedProject; runs: ReturnType<typeof planFixRuns> } {
  const pre = resolveProject(doc);
  const runs = planFixRuns(lintOf(doc, name), pre, allRules, new Set([name]));
  return { pre, runs, after: runs.reduce((p, r) => applyEdits(p, r.edits), pre) };
}

/** What differs, by the id of the thing in the document's own lists. */
function changed(a: DescriptDocument, b: DescriptDocument): string[] {
  const things = (d: DescriptDocument): Map<string, string> => {
    const { mediaLibrary, compositions, sequenceScenes, transcripts, ...rest } = d;
    const listed = Object.entries({ mediaRefs: mediaLibrary.mediaRefs, compositions, sequenceScenes: sequenceScenes ?? [], transcripts });
    return new Map([
      ...listed.flatMap(([kind, xs]) => (xs as { id: string }[]).map((x): [string, string] => [`${kind}/${x.id}`, JSON.stringify(x)])),
      ["the rest", JSON.stringify({ ...rest, validity: undefined })],
    ]);
  };
  const [was, now] = [things(a), things(b)];
  return [...new Set([...was.keys(), ...now.keys()])].filter((k) => was.get(k) !== now.get(k));
}

/** Findings without a span that a reader cannot tell apart by what they are about (lint/subject.ts aboutOf). */
function alike(issues: readonly Issue[]): string[] {
  const keys = issues.filter((i) => !i.data || !("srcStart" in i.data)).map((i) => `${i.rule}|${aboutOf(i)}`);
  return keys.filter((k, n) => keys.indexOf(k) !== n);
}

describe.each(Object.entries(CASES) as [RepairedRule, Case[]][])("%s", (name, cases) => {
  it.each(cases.map((c): [string, Case] => [c.says, c]))("%s", (_, c) => {
    const before = c.doc(), found = lintOf(before, name);
    expect(found.total > 0).toBe(c.finds !== 0);
    expect(alike([...found.issuesByRule.values()].flat()), "two known as one").toEqual([]);
    const { pre, after, runs } = fixed(before, name);
    const all = (d: DescriptDocument) => [...runLint(d, allRules.filter(isDocOnly)).issuesByRule.values()].flat();

    const left = lintOf(after.doc, name);
    expect(left.issuesByRule.get(name)!.filter((i) => i.fixable).map((i) => i.message), "still called fixable").toEqual([]);
    expect(left.total, "findings that stay").toBe(c.stays ?? 0);

    // a load repairs before any edit
    const from = before, to = LOAD_HEALED.includes(name) ? healed(before) : after.doc;
    expect(changed(from, to).filter((x) => !c.changes.includes(x)), "changed beside it").toEqual([]);
    expect(changed(from, to).length > 0, "changed at all").toBe(c.changes.length > 0);
    expect(fixed(after.doc, name).runs, "a second run").toEqual([]);
    expect(healed(to), "a second load").toBe(to);

    const { made } = delta(all(from), all(to), knownIssue);
    expect(made.filter((i) => !MAY_MAKE[name].includes(i.rule)).map((i) => `${i.rule}: ${i.message}`), "made").toEqual([]);

    // each finding by itself: it has edits exactly when it is called fixable, and they clear it
    const rule = allRules.find((r) => r.name === name)!, said = (i: object) => JSON.stringify((i as { data: unknown }).data);
    for (const one of LOAD_HEALED.includes(name) ? [] : found.issuesByRule.get(name)!) {
      const edits = repairEdits(rule, pre, [one]);
      expect(edits.length > 0, one.message).toBe(one.fixable);
      if (one.fixable) expect(lintOf(applyEdits(pre, edits).doc, name).issuesByRule.get(name)!.map(said)).not.toContain(said(one));
    }

    const op = fixOp(`lint:${name}`)!;
    const rows = runs.flatMap((r) => manualEntriesForEdits(pre, r.edits, { op: r.op }));
    if (op.history === "rows" || op.history === "inverse") {
      expect(rows.length).toBeGreaterThan(0);
      const back = revert(after, rows, [...rows]);
      expect(parting(settled(pre), back)).toBeNull();
    } else if (op.history === "none") expect(rows, "the table says nothing is recorded").toEqual([]);
  });
});

it("a lint of one composition calls a word fixable by what every composition holds", () => {
  const whole = overlongUnderAnEdge();
  const [comp] = whole.compositions;
  whole.compositions.push({ ...structuredClone(FIXTURES.plain().compositions[0]), id: "other", name: "other" });
  const doc = { ...whole, compositions: whole.compositions.filter((c) => c !== comp) };
  const kept = (supplied?: { whole: DescriptDocument }) => runLint(doc, allRules.filter((r) => r.name === "alignment-word-overlong"), supplied).issuesByRule.get("alignment-word-overlong")!.map((i) => i.data);
  expect(kept({ whole })).toMatchObject([{ count: 2, kept: 1 }]);
  expect(kept()).toMatchObject([{ count: 2, kept: 0 }]);
});

describe("all of them at once, on stretches of an episode", () => {
  type Damage = (doc: DescriptDocument, rnd: () => number) => void;
  const everyText = (doc: DescriptDocument, change: (text: string) => string) => {
    for (const s of [...doc.sequenceScenes!, ...doc.transcripts]) for (const t of s.timeline.superTau.taus) if (t.audioSegment?.mediaRefId) t.text.string = change(t.text.string);
  };
  const everyWordList = (doc: DescriptDocument, change: (words: AlignmentWord[]) => AlignmentWord[]) => {
    for (const { audio, voiceover } of doc.mediaLibrary.mediaRefs) if (audio?.trackSceneIds) storeWords(voiceover!.metadata!, { alignment: change(voiceover!.metadata!.alignment!) });
  };
  const DAMAGE: Record<string, Damage> = {
    "clips with no text, clips that lack a word": (d, rnd) => everyText(d, (text) => {
      const words = text.split(" ");
      if (rnd() < 0.2) return "\n";
      if (words.length > 3) words.splice(Math.floor(rnd() * words.length), 1);
      return words.join(" ");
    }),
    "a sequence that lacks words, and has some nobody says": (d, rnd) => everyWordList(d, (ws) => ws.filter(() => rnd() > 0.02).map((w) => (rnd() > 0.02 ? w : { ...w, word: "zulu" }))),
    "words that end too late": (d, rnd) => { for (const r of d.mediaLibrary.mediaRefs) for (const w of r.voiceover?.metadata?.alignment ?? []) if (rnd() < 0.01) w.endTime = w.startTime + 5; },
  };
  // What a plain --fix runs. An opt-in fix beside them can need a second run: words given back to a clip come
  // with the breaks their recording's transcript has.
  const rules = allRules.filter((r) => isDocOnly(r) && !repairOf(r)?.optIn);
  const fixable = (doc: DescriptDocument) => [...runLint(doc, rules).issuesByRule.values()].flat().filter((i) => i.fixable);

  // a silence laid over words, and a stretch the compositions play
  const slice = sliceOf(loadDoc(), [[980, 1040], [5600, 5750]]);
  it.each(Object.entries(DAMAGE))("%s", (_, damage) => {
    const doc = structuredClone(slice);
    damage(doc, mulberry32(1));
    expect(fixable(doc).length).toBeGreaterThan(0);
    expect(alike([...runLint(doc, allRules.filter(isDocOnly)).issuesByRule.values()].flat()), "two known as one").toEqual([]);
    const p = planFixRuns(runLint(doc, rules), resolveProject(doc), rules).reduce((q, r) => applyEdits(q, r.edits), resolveProject(doc));
    expect(fixable(p.doc).map((i) => `${i.rule}: ${i.message}`)).toEqual([]);
  });
});
