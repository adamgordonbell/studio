/**
 * replace-transcript-laws.test.ts — the laws of docs/clean-into-descript.md, on stored episodes with
 * random corrections, most of them beside words the merge left out and at the tracks' cuts.
 *
 *   by default the short episode (120) and the slice of ui-edit, whose tracks have silences laid over
 *   words; in the exact tier five episodes whole, three of them corrected, and many more corrections.
 */
import { describe, expect, it } from "vitest";
import { tick } from "./tick.js";
import { backup, uiEdit } from "./exact-fixtures.js";
import { fullRebuild } from "./stored-breaks-fixture.js";
import { sliceEdit, sliceRolledUp, WHOLE } from "./ui-edit-slice.js";
import { sequenceLabel } from "../lib/doc-helpers.js";
import { sequenceMarkdown } from "../lib/episode/sequence-markdown.js";
import { replaceTranscript, type TranscriptEdit } from "../lib/clean-into-descript.js";
import { FILLER_ATTR, pickedWords, type PickedWord } from "../lib/resolve-formatted-words.js";
import { unplayedWords } from "../lib/recording-words.js";
import { scriptToMarkdown } from "../lib/script.js";
import { wordsToScript } from "../lib/script-convert.js";
import { textProblems } from "../lib/checked-clips.js";
import { notBefore } from "../lib/no-new.js";
import type { ResolvedProject, ResolvedSequence } from "../lib/types.js";

/** An episode as stored, and with its text rolled up by our rule: what the return gate makes of it before a command writes. */
type Load = () => Promise<ResolvedProject>;
const rolled = (load: Load): Load => async () => fullRebuild(await load());
const EPISODES = ([
  ["120", () => backup("120/120-sequence.debackup")],
  ["the slice of ui-edit", async () => sliceEdit(), async () => sliceRolledUp()],
  ...(WHOLE ? [
    ["125", () => backup("125/125.debackup")], ["120-full", () => backup("120/120-full.debackup")], ["116", () => backup("116/116.debackup")],
    ["112", () => backup("112/112.debackup")], ["ui-edit", async () => uiEdit()],
  ] as [string, Load][] : []),
] as [string, Load, Load?][]).map(([name, load, ours]): [string, Load, Load] => [name, load, ours ?? rolled(load)]);

/** mulberry32: a seeded generator, so a failure names its case. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const longest = (p: ResolvedProject): ResolvedSequence => p.sequences.reduce((a, b) => (b.formattedWords.length > a.formattedWords.length ? b : a));
const seqIn = (p: ResolvedProject, s: ResolvedSequence): ResolvedSequence => p.sequences.find((x) => x.mediaRef.id === s.mediaRef.id)!;
/** The words the tracks' clips play and the sequence does not have. */
const hidden = (s: ResolvedSequence, picked: PickedWord[]) => {
  const has = new Set(picked.map((w) => w.own));
  return s.tracks.flatMap((t) => t.formattedWords.filter((w) => !has.has(w)));
};

/** Is a word a filler to the roll-up? Making one another word, or another word one, changes what it weighs. */
const FILLER = /^(mmm|um|uh|uhm|uhh|umm)$/i;
const isFiller = (s: ResolvedSequence, w: PickedWord): boolean =>
  FILLER.test(w.bare) || s.tracks[w.origin.track].alignment.some((a) => (a.attrs ?? 0) & FILLER_ATTR && a.startTime === w.own.startTime && a.word === w.bare);

/** Corrections: how many words, and what they become. `always`: nothing the merge looks at changes, so it must come back. */
const KINDS: { kind: string; n: number; put: (ws: PickedWord[], fresh: () => string) => string[]; always?: true }[] = [
  { kind: "1:1", n: 1, put: (_, f) => [f()], always: true },
  { kind: "case", n: 1, put: ([w]) => [w.formatted === w.formatted.toUpperCase() ? w.formatted.toLowerCase() : w.formatted.toUpperCase()], always: true },
  { kind: "punctuation", n: 1, put: ([w]) => [`${w.formatted}!?`], always: true },
  { kind: "split in 2", n: 1, put: (_, f) => [f(), f()] },
  { kind: "split in 4", n: 1, put: (_, f) => [f(), f(), f(), f()] },
  { kind: "merge of 2", n: 2, put: (_, f) => [f()] },
  { kind: "merge of 3", n: 3, put: (_, f) => [f()] },
  { kind: "3:2", n: 3, put: (_, f) => [f(), f()] },
  { kind: "2:5", n: 2, put: (_, f) => [f(), f(), f(), f(), f()] },
];

interface Named { from: number; n: number; put: string[]; kind: string; always?: true }

/** A few corrections of a sequence, no two in reach of each other. */
function corrections(picked: PickedWord[], near: number[], r: () => number, count: number, filler: (w: PickedWord) => boolean): Named[] {
  const out: Named[] = [];
  let k = 0;
  const fresh = () => `zq${"abcdefghijklmnopqrstuvwxyz"[k % 26]}${k++}`;
  for (let tries = 0; out.length < count && tries < count * 20; tries++) {
    const { kind, n, put, always } = KINDS[Math.floor(r() * KINDS.length)];
    const from = r() < 0.8 && near.length ? near[Math.floor(r() * near.length)] + Math.floor(r() * 5) - 2 : Math.floor(r() * picked.length);
    const ws = picked.slice(Math.max(from, 0), from + n);
    if (from < 0 || ws.length < n || ws.some((w) => w.origin.track !== ws[0].origin.track) || out.some((e) => from < e.from + e.n + 4 && e.from < from + n + 4)) continue;
    out.push({ from, n, put: put(ws, fresh), kind, ...(always && !(kind === "1:1" && filler(ws[0])) && { always }) });
  }
  return out.sort((a, b) => a.from - b.from);
}

/** The dump of the sequence with the corrections typed in. */
function fileWith(p: ResolvedProject, s: ResolvedSequence, named: Named[]): string {
  const at = new Map(named.map((e) => [e.from, e]));
  const words = s.formattedWords.flatMap((w, i) => {
    const e = at.get(i);
    if (e) return e.put.map((x, k) => ({ ...w, bare: x, formatted: x, trailing: k < e.put.length - 1 ? " " : s.formattedWords[i + e.n - 1].trailing }));
    return named.some((x) => i > x.from && i < x.from + x.n) ? [] : [w];
  });
  return scriptToMarkdown(wordsToScript(words, p.voiceMap));
}

/** Every recording's stored words (flags and all) and every track's played ones as spelled, but the words `of` the edits
 *  (found by their start: the store shortens a word of over two seconds). */
function others(s: ResolvedSequence, made: TranscriptEdit[], of: "sources" | "words"): string[] {
  const mine = new Set(made.flatMap((e) => e[of].map((w) => `${e.sources[0].origin.track}|${w.bare}|${w.startTime}`)));
  return s.tracks.flatMap((t, i) => [
    ...t.alignment.filter((w) => !mine.has(`${i}|${w.word}|${w.startTime}`)).map((w) => `${i} stored ${JSON.stringify(w)}`),
    ...t.formattedWords.filter((w) => !mine.has(`${i}|${w.bare}|${w.startTime}`)).map((w) => `${i} played ${w.formatted}|${JSON.stringify(w.trailing)}|${w.startTime}|${w.endTime}`),
  ]);
}

/** Not corrected: these two roll-ups. The nearest that are: 112 for 116, and the slice for the whole of ui-edit. */
const NOT_CORRECTED = ["116", "ui-edit"];

describe.each(EPISODES)("a transcript put back on %s", (name, load, ours) => {
  it("every word of the sequence is one of its tracks'", async () => {
    for (const s of (await load()).sequences) {
      const { picked, strays } = pickedWords(s);
      expect(strays).toEqual([]);
      expect(new Set(picked.map((w) => `${w.origin.track}|${w.origin.index}`)).size).toBe(picked.length); // and no two are the same one
      expect(picked.filter((w, i) => w.bare !== s.formattedWords[i].bare || s.tracks[w.origin.track].formattedWords[w.origin.index] !== w.own)).toEqual([]);
    }
  });

  it("the dump as written changes nothing, whoever rolled the stored text up", async () => {
    const p = await load();
    for (const s of p.sequences) {
      const r = replaceTranscript(p, s.mediaRef.id, sequenceMarkdown(p.doc, sequenceLabel(s), {}));
      expect([r.gate.errors, r.lift.skipped, r.misses, r.edits]).toEqual([[], [], [], []]);
      expect(r.after).toBe(p);
    }
  });

  if (NOT_CORRECTED.includes(name)) return;
  it("corrections change the words they name and no other: not a word the merge hides, not one under a silence", async () => {
    const p = await ours(), s = longest(p), { picked } = pickedWords(s);
    const under = hidden(s, picked);
    const cuts = picked.flatMap((w, i) => (picked[i + 1] && picked[i + 1].origin.track === w.origin.track && picked[i + 1].clip !== w.clip ? [i] : []));
    const near = [...under.map((h) => picked.findIndex((w) => w.at >= h.startTime)).filter((i) => i >= 0), ...cuts]; // the tracks hold their time here, or nearly
    const was = textProblems(p.doc);
    let made = 0, missed = 0;
    const long = picked.length > 15_000; // there each edit taken back costs a roll-up of the whole
    for (let seed = 1; seed <= (long ? 1 : WHOLE ? 12 : 4); seed++) {
      await tick();
      const named = corrections(picked, near, rng(seed), long ? 30 : WHOLE ? 40 : 12, (w) => isFiller(s, w));
      const what = `seed ${seed}: ${named.map((e) => `${e.from} ${e.kind}`).join(", ")}`;
      const r = replaceTranscript(p, s.mediaRef.id, fileWith(p, s, named)), after = seqIn(r.after, s);
      expect([r.gate.errors, r.lift.skipped], what).toEqual([[], []]);

      const words = new Map(named.flatMap((e) => picked.slice(e.from, e.from + e.n).map((w) => [w.own, e] as const)));
      for (const e of [...r.made, ...r.misses.map((m) => m.edit)]) expect(e.sources.every((w) => words.has(w.own)), what).toBe(true);
      expect(others(after, r.made, "words"), what).toEqual(others(s, r.made, "sources"));
      expect(r.misses.filter((m) => words.get(m.edit.sources[0].own)?.always).map((m) => `${m.edit.sources.map((w) => w.formatted).join(" ")} (${m.edit.sources[0].at}) -> ${m.edit.words.map((w) => w.formatted).join(" ")}: ${m.why}`), what).toEqual([]);

      const back = new Set(r.misses.map((m) => words.get(m.edit.sources[0].own)));
      const asked = fileWith(p, s, named.filter((e) => !back.has(e)));
      const said = (md: string) => md.split(/\s+/).join(" ");
      expect(said(sequenceMarkdown(r.after.doc, sequenceLabel(s), {})), what).toBe(said(asked));
      expect(notBefore(textProblems(r.after.doc), was, (d) => d), what).toEqual([]);
      made += r.made.length;
      missed += r.misses.length;
    }
    expect(made).toBeGreaterThan(15);
    expect(missed).toBeLessThan(made / 4);
  }, WHOLE ? 280_000 : undefined);
});

it("a track word no clip plays is identical in text, time and flags after a replace", () => {
  const p = sliceRolledUp(), s = longest(p), { picked } = pickedWords(s);
  const quiet = (q: ResolvedSequence) => q.tracks.map((t) => {
    const no = new Set(unplayedWords(t).map((w) => `${w.bare}|${w.startTime}|${w.endTime}`));
    return t.alignment.filter((w) => no.has(`${w.word}|${w.startTime}|${w.endTime}`));
  });
  const before = quiet(s);
  expect(before.every((ws) => ws.length > 5)).toBe(true);
  // on each track, the word before each silence and the one after it corrected
  const beside = s.tracks.flatMap((_, t) => {
    const own = picked.flatMap((w, i) => (w.origin.track === t ? [i] : []));
    return before[t].flatMap((q) => {
      const next = own.findIndex((i) => picked[i].startTime > q.startTime);
      return next > 0 ? [own[next - 1], own[next]] : [];
    });
  });
  const named = [...new Set(beside)].sort((a, b) => a - b).map((from): Named => ({ from, n: 1, put: [`zebra${from}`], kind: "1:1" }));
  const r = replaceTranscript(p, s.mediaRef.id, fileWith(p, s, named));
  expect(new Set(r.made.map((e) => e.sources[0].origin.track)).size).toBe(2);
  expect(quiet(seqIn(r.after, s))).toEqual(before);
});

describe("an edit that changes which speaker the merge keeps", () => {
  /** On 120: Kate's "Okay." over Adam's "Okie"; in two words, the second gives way to his. */
  const load = async () => {
    const p = await backup("120/120-sequence.debackup"), s = longest(p);
    const i = s.formattedWords.findIndex((w, k) => w.formatted === "Okay." && s.formattedWords[k + 1]?.formatted === "dokie.");
    expect(i).toBeGreaterThan(20);
    return { p, s, file: fileWith(p, s, [{ from: 10, n: 1, put: ["zebra"], kind: "1:1" }, { from: i, n: 1, put: ["Ok", "ay."], kind: "split" }]) };
  };
  const text = (p: ResolvedProject) => longest(p).formattedWords.map((w) => w.formatted);

  it("is taken back, alone and named; the rest stand", async () => {
    const { p, s, file } = await load();
    const r = replaceTranscript(p, s.mediaRef.id, file);
    expect(r.made.map((e) => e.words.map((w) => w.formatted))).toEqual([["zebra"]]);
    expect(r.misses.map((m) => [m.edit.sources[0].formatted, m.edit.words.map((w) => w.formatted), m.why])).toEqual([["Okay.", ["Ok", "ay."], 'the merge of the tracks leaves out "ay." (Kate) and brings up "Okie" (Adam)']]);
    expect(text(r.after)).toEqual(text(p).map((w, i) => (i === 10 ? "zebra" : w)));
  });

  it("or is saved and named, where that is the policy", async () => {
    const { p, s, file } = await load();
    const r = replaceTranscript(p, s.mediaRef.id, file, { onMiss: "save-and-say" });
    expect(r.made.length).toBe(2);
    expect(r.misses.map((m) => m.edit.sources[0].formatted)).toEqual(["Okay."]);
    expect(text(r.after)).toEqual(expect.arrayContaining(["Ok", "Okie"]));
  });
});
