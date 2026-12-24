/**
 * insert-words.ts — which words of a plan go into the tracks, and which are held back.
 *
 *   in      a project, and words to add to its tracks: spelling and times in the track's own file
 *   out     for each word: where it lands, how loud it is against the other recordings, what it comes
 *           to in each sequence, the words it pushes out of the text, and whether it goes in
 *   owns    fitting a word between its neighbours; what counts as likely bleed; the rule that a new
 *           word does not cost the text a louder one
 *   not     the merge (lib/text/app-rollup.ts), which is asked, with words and without them; saving
 *
 * A word added to a track does more than add itself: it takes the floor, it starts earlier and covers
 * what follows, it moves the silence counted after it (docs/text-and-rollup-laws.md, "The roll-up"). So
 * what it costs is found by merging again without it.
 */
import { asSeq, asTrack, type SeqT } from "./clock-types.js";
import { srcOf, trackSegs } from "./coordinate-clock.js";
import { sequenceLabel } from "./doc-helpers.js";
import { must } from "./maps.js";
import { recordedWordKey, recordingWords, setTrackWordsEdit } from "./recording-words.js";
import { decodeRms, remapToSequenceTime, ROLLUP_HZ, rollupInputs, rollupTracksOf } from "./resolve-formatted-words.js";
import { applyEdits } from "./store/apply-edits.js";
import { sameOrCut, WordMap } from "./store/stored-word.js";
import type { Edit } from "./store/types.js";
import { appRollup, meanOver } from "./text/app-rollup.js";
import type { TrackWord } from "./text-layer.js";
import type { ResolvedProject, ResolvedSequence, ResolvedTrack } from "./types.js";
import { formatTimeHundredths } from "./utils.js";

/** A word to add, seconds of the track's own file. */
export interface PlanWord { word: string; start: number; end: number }
/** By track name, as plan.json holds it. */
export type Plan = Record<string, PlanWord[]>;

/** A new word quieter than this part of another recording's level at the same time is likely that
 *  recording's voice heard through this microphone. */
export const BLEED_RATIO = 0.25;
/** s — a word with less room than this between its neighbours has no place. */
const MIN_ROOM = 0.03;

const lower = (s: string | undefined) => (s ?? "").toLowerCase();
const bareOf = (w: string) => w.replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, "");

// ── a word's place on its track ──

export interface Placed { said: PlanWord; word: TrackWord; before?: TrackWord; after?: TrackWord }
export interface Unplaced { said: PlanWord; why: string }

/** The recording's words with the plan's added, each fitted between its neighbours. `existing` is
 *  every word of the recording, silenced ones too, so a new word never lands on one of those. */
export function withInsertedWords(existing: TrackWord[], add: PlanWord[]): { words: TrackWord[]; placed: Placed[]; refused: Unplaced[] } {
  const words = [...existing].sort((a, b) => a.startTime - b.startTime);
  const placed: Placed[] = [], refused: Unplaced[] = [];
  for (const a of [...add].sort((x, y) => x.start - y.start)) {
    const mid = (a.start + a.end) / 2;
    let i = words.findIndex((w) => w.startTime > mid);
    if (i < 0) i = words.length;
    const before = words[i - 1], after = words[i];
    const lo = Math.max(a.start, before ? before.endTime : 0);
    const hi = Math.min(a.end, after ? after.startTime : Infinity);
    const bare = bareOf(a.word);
    if (!bare) { refused.push({ said: a, why: "no letters in it" }); continue; }
    if (hi - lo < MIN_ROOM) {
      refused.push({ said: a, why: `no room between "${before?.bare ?? "(start)"}" (ends ${before?.endTime.toFixed(2) ?? "—"}) and "${after?.bare ?? "(end)"}" (starts ${after?.startTime.toFixed(2) ?? "—"})` });
      continue;
    }
    const near = before && after ? (mid - before.endTime <= after.startTime - mid ? before : after) : (before ?? after);
    if (!near) { refused.push({ said: a, why: "the track has no words to take a speaker from" }); continue; }
    // the neighbour gives the layer mark and the speaker; text, times and trailing are the new word's
    const word: TrackWord = { ...near, flags: undefined, energy: undefined, otherTrackEnergy: undefined, bare, formatted: a.word, startTime: asTrack(lo), endTime: asTrack(hi), trailing: " " };
    words.splice(i, 0, word);
    placed.push({ said: a, word, before, after });
  }
  return { words, placed, refused };
}

// ── each track copy's own breaks ──

const wkey = (w: { startTime: number; bare: string }) => `${w.startTime}|${w.bare}`;
export type Breaks = Map<string, Map<string, string>>;
/** Every track copy's breaks, keyed "sequence / track" → word → trailing. */
export function breaksOf(p: ResolvedProject): Breaks {
  const out: Breaks = new Map();
  for (const s of p.sequences) for (const t of s.tracks) out.set(`${sequenceLabel(s)} / ${lower(t.scene.name)}`, new Map(t.formattedWords.map((w) => [wkey(w), w.trailing ?? ""])));
  return out;
}

/** The edits that give each track copy of `now` the trailings `want` holds for it, for the words both have. */
export function restoreBreaks(now: ResolvedProject, want: Breaks): { edits: Edit[]; lines: string[] } {
  const edits: Edit[] = [], lines: string[] = [];
  for (const s of now.sequences) for (const t of s.tracks) {
    const name = `${sequenceLabel(s)} / ${lower(t.scene.name)}`;
    const w0 = want.get(name);
    if (!w0) continue;
    const last = t.formattedWords.length - 1;
    const words = t.formattedWords.flatMap((w, i) => {
      const from = w.trailing ?? "", to = w0.get(wkey(w));
      // a track's last word has nothing after it; with a word after it now, that would make the two one
      return to !== undefined && to !== from && (to !== "" || i === last) ? [{ startTime: w.startTime, bare: w.bare, from, to }] : [];
    });
    if (!words.length) continue;
    lines.push(`${name}: ${words.length} word(s) get back the break or space they had`);
    edits.push({ type: "setTrackTrailings", trackMediaRefId: t.mediaRef.id, sceneId: t.scene.id, words });
  }
  return { edits, lines };
}

// ── levels ──

/** A level: Descript's stored loudness, 10 a second, times the clip's gain. The mean over a span. */
type LevelAt = (from: SeqT, to: SeqT) => number;

/** How loud a track's recording is over a span of the sequence, silenced there or not: under a silence it
 *  is read where the clip before it would have gone on (the clip after it, before the first). */
function recordingLevel(t: ResolvedTrack): LevelAt {
  const rms = t.mediaRef.audio?.energies && decodeRms(t.mediaRef.audio.energies);
  const taus = t.scene.timeline.superTau.taus;
  const segs = trackSegs(taus).map((s) => ({ ...s, gain: taus.find((x) => x.audioSegment?.mediaRefId === s.refId && x.audioSegment.offset === s.srcStart)?.audioSegment?.gain ?? 1 }));
  if (!rms || segs.length === 0) return () => 0;
  return (from, to) => {
    const mid = (from + to) / 2;
    const seg = segs.filter((s) => s.outStart <= mid).at(-1) ?? segs[0];
    return (meanOver(rms.rms, rms.hz, srcOf(seg, from), srcOf(seg, to)) ?? 0) * seg.gain;
  };
}

// ── what the words come to ──

/** What a word comes to in one sequence. */
export type Fate = "surfaces" | "dominated" | "silenced" | "not played";

/** A word of a sequence's text that a new word pushes out. */
export interface Loss { sequence: string; word: string; at: SeqT; level: number }

export interface InSequence {
  sequence: string;
  fate: Fate;
  /** when the sequence says it, or would; undefined where nothing of it is there */
  at?: SeqT;
  /** how loud it is, and the loudest other recording over its span */
  level: number;
  other: number;
}

export type HeldFor = "no place" | "likely bleed" | "pushes out a louder word";

export interface Decided {
  track: string;
  said: PlanWord;
  placed?: Placed;
  in: InSequence[];
  /** what its arrival takes out of a sequence's text */
  pushesOut: Loss[];
  held?: { for: HeldFor; why: string };
}

export interface InsertOptions { forceDisplace?: boolean; includeQuiet?: boolean; breaks?: Breaks }
export interface Decisions {
  words: Decided[];
  /** the project with the words that go in; undefined when none does and no break is put back */
  project?: ResolvedProject;
  breakLines: string[];
  /** tracks whose recording has no stored level: their words are at level 0 here, so none is told from bleed */
  unheard: string[];
  /** words the stored texts had and have no more */
  lost: (Loss & { why: string })[];
}

/** Everything a sequence's merge is asked, with all the new words on the tracks. */
interface Asked {
  seq: ResolvedSequence;
  label: string;
  /** the new words this sequence plays: decided word → its place in the merge */
  origin: Map<Decided, string>;
  decided: Map<string, Decided>;
  /** each word the merge was given, by its place: when, and how loud */
  heard: Map<string, { bare: string; start: SeqT; end: SeqT; level: number }>;
  /** what the text says with none of the new words */
  before: Set<string>;
  /** the places kept when the words of `out` are not there */
  merge: (out: ReadonlySet<Decided>) => Set<string>;
}

const placeOf = (o: { track: number; index: number }) => `${o.track}:${o.index}`;

function ask(seq: ResolvedSequence, byWord: Map<string, Decided>): Asked {
  const tracks = rollupTracksOf(seq), origin = new Map<Decided, string>(), decided = new Map<string, Decided>();
  seq.tracks.forEach((t, track) => t.formattedWords.forEach((w, index) => {
    const d = byWord.get(`${t.mediaRef.id}|${recordedWordKey(w)}`);
    if (!d) return;
    decided.set(placeOf({ track, index }), d);
    origin.set(d, placeOf({ track, index }));
  }));
  const heard: Asked["heard"] = new Map();
  for (const { alignment, energies } of rollupInputs(tracks)) for (const w of alignment) if (w.origin) {
    heard.set(placeOf(w.origin), { bare: w.word, start: asSeq(w.startTime), end: asSeq(w.endTime), level: (energies && meanOver(energies, ROLLUP_HZ, w.startTime, w.endTime)) ?? 0 });
  }
  const merge = (out: ReadonlySet<Decided>) => {
    const without = (o: { track: number; index: number }) => {
      const d = decided.get(placeOf(o));
      return d !== undefined && out.has(d);
    };
    return new Set(appRollup(rollupInputs(tracks, "true-time", without), { hz: ROLLUP_HZ }).map((p) => placeOf(must(p.word.origin, "a merged word's place"))));
  };
  return { seq, label: sequenceLabel(seq), origin, decided, heard, before: merge(new Set(decided.values())), merge };
}

/** For each word the text loses to the new ones that are in, a smallest set of them that costs it: out
 *  with those, it is back; with any of them in, it is not. The nearest are tried first. */
function costs(a: Asked, out: ReadonlySet<Decided>): Map<string, Decided[]> {
  const now = a.merge(out), found = new Map<string, Decided[]>();
  for (const x of a.before) {
    if (now.has(x)) continue;
    const lost = must(a.heard.get(x), "a lost word");
    const far = (d: Decided) => {
      const w = must(a.heard.get(must(a.origin.get(d), "a new word")), "a new word");
      return Math.max(0, w.start - lost.end, lost.start - w.end);
    };
    const near = [...a.origin.keys()].filter((d) => !out.has(d)).map((d) => ({ d, far: far(d) })).sort((p, q) => p.far - q.far).map((p) => p.d);
    const back = (gone: readonly Decided[]) => a.merge(new Set([...out, ...gone])).has(x);
    let n = 1;
    while (n < near.length && !back(near.slice(0, n))) n = n < 4 ? n + 1 : n * 2;
    let guilty = near.slice(0, n);
    for (const d of [...guilty].reverse()) {
      if (guilty.length === 1) break;
      const rest = guilty.filter((g) => g !== d);
      if (back(rest)) guilty = rest;
    }
    found.set(x, guilty);
  }
  return found;
}

const lossOf = (a: Asked, x: string): Loss => {
  const w = must(a.heard.get(x), "a lost word");
  return { sequence: a.label, word: w.bare, at: w.start, level: w.level };
};
const levelIn = (a: Asked, d: Decided): number => a.heard.get(a.origin.get(d) ?? "")?.level ?? 0;
const addLoss = (d: Decided, l: Loss) => {
  if (!d.pushesOut.some((x) => x.sequence === l.sequence && x.at === l.at && x.word === l.word)) d.pushesOut.push(l);
};
const wordsEdits = (p: ResolvedProject, words: readonly Decided[], breaks: Breaks): { edits: Edit[]; lines: string[] } => {
  const edits: Edit[] = [];
  for (const name of new Set(words.map((d) => d.track))) {
    const t = must(trackNamed(p, name), `track ${name}`);
    const add = words.flatMap((d) => (d.track === name && d.placed ? [d.placed.word] : []));
    edits.push(setTrackWordsEdit(t, [...recordingWords(t), ...add].sort((a, b) => a.startTime - b.startTime)));
  }
  const back = restoreBreaks(edits.length ? applyEdits(p, edits) : p, breaks);
  return { edits: [...edits, ...back.edits], lines: back.lines };
};

/** A project's track by the name a plan has for it. */
export const trackNamed = (p: ResolvedProject, name: string): ResolvedTrack | undefined => p.tracks.find((t) => lower(t.scene.name) === lower(name));

/** Each word of the plan, decided; and the project with the ones that go in. */
export function decideInsert(p: ResolvedProject, plan: Plan, opts: InsertOptions = {}): Decisions {
  const breaks = opts.breaks ?? breaksOf(p);
  const words: Decided[] = [];
  const byWord = new Map<string, Decided>();
  for (const [track, add] of Object.entries(plan)) {
    const t = trackNamed(p, track);
    if (!t) throw new Error(`no track named "${track}" (have ${[...new Set(p.tracks.map((x) => x.scene.name))].join(", ")})`);
    const r = withInsertedWords(recordingWords(t), add);
    for (const x of r.refused) words.push({ track, said: x.said, in: [], pushesOut: [], held: { for: "no place", why: x.why } });
    for (const placed of r.placed) {
      const d: Decided = { track, said: placed.said, placed, in: [], pushesOut: [] };
      words.push(d);
      byWord.set(`${t.mediaRef.id}|${recordedWordKey(placed.word)}`, d);
    }
  }
  const all = byWord.size ? applyEdits(p, wordsEdits(p, words.filter((d) => d.placed), breaks).edits) : p;
  const asked = byWord.size ? all.sequences.map((s) => ask(s, byWord)) : [];

  // how loud each is, against the others
  for (const a of asked) {
    const levels = a.seq.tracks.map(recordingLevel);
    a.seq.tracks.forEach((t, i) => {
      const mine = words.filter((d) => d.placed && trackNamed(p, d.track)?.mediaRef.id === t.mediaRef.id);
      for (const d of mine) {
        const [w] = remapToSequenceTime([must(d.placed, "a placed word").word], t.scene.timeline.superTau.taus);
        if (!w) { d.in.push({ sequence: a.label, fate: "not played", level: 0, other: 0 }); continue; }
        const other = Math.max(0, ...levels.flatMap((l, k) => (k === i ? [] : [l(w.startTime, w.endTime)])));
        d.in.push({ sequence: a.label, fate: a.origin.has(d) ? "dominated" : "silenced", at: w.startTime, level: levels[i](w.startTime, w.endTime), other });
      }
    });
  }
  const unheard = [...new Set(all.sequences.flatMap((s) => (s.tracks.length > 1 ? s.tracks : []).filter((t) => !t.mediaRef.audio?.energies).map((t) => t.scene.name ?? "?")))];
  const out = new Set<Decided>();
  if (!opts.includeQuiet) for (const d of byWord.values()) {
    const quiet = d.in.filter((s) => s.fate !== "not played" && s.level < BLEED_RATIO * s.other);
    if (!quiet.length) continue;
    d.held = { for: "likely bleed", why: `level ${Math.round(quiet[0].level)} against ${Math.round(quiet[0].other)} on another recording, under ${BLEED_RATIO} of it` };
    out.add(d);
  }

  // what each costs. A word held costs nothing, so the rest are asked again without it
  const paid = asked.map(() => new Map<string, Decided[]>());
  for (let again = byWord.size > 0; again; ) {
    again = false;
    asked.forEach((a, i) => {
      paid[i] = costs(a, out);
      for (const d of a.origin.keys()) if (!out.has(d)) d.pushesOut = d.pushesOut.filter((l) => l.sequence !== a.label);
      for (const [x, guilty] of paid[i]) {
        const loss = lossOf(a, x);
        for (const d of guilty) addLoss(d, loss);
        // each of them alone costs it, so with a louder one going in, holding the rest saves nothing
        if (opts.forceDisplace || guilty.some((d) => levelIn(a, d) >= loss.level)) continue;
        for (const d of guilty) d.held = { for: "pushes out a louder word", why: `level ${Math.round(levelIn(a, d))}; it pushes out "${loss.word}" at ${formatTimeHundredths(loss.at)}, level ${Math.round(loss.level)}` };
        for (const d of guilty) out.add(d);
        again = true;
      }
    });
  }
  // a word held as bleed: what it would have cost beside the ones that go in
  asked.forEach((a) => {
    const kept = a.merge(out);
    for (const d of out) {
      const place = a.origin.get(d);
      if (!place) continue;
      const with1 = a.merge(new Set([...out].filter((x) => x !== d)));
      const mine = d.in.find((s) => s.sequence === a.label);
      if (mine && with1.has(place)) mine.fate = "surfaces";
      for (const x of kept) if (!with1.has(x) && a.before.has(x)) addLoss(d, lossOf(a, x));
    }
    for (const [d, place] of a.origin) if (!out.has(d) && kept.has(place)) must(d.in.find((s) => s.sequence === a.label), "its sequence").fate = "surfaces";
  });

  const into = words.filter((d) => d.placed && !out.has(d));
  const { edits, lines } = wordsEdits(p, into, breaks);
  if (edits.length === 0) return { words, breakLines: lines, unheard, lost: [] };
  const project = applyEdits(p, [...edits, ...p.sequences.map((s): Edit => ({ type: "rebuildSequenceAlignment", sequenceMediaRefId: s.mediaRef.id }))]);
  return { words, project, breakLines: lines, unheard, lost: lostWords(p, project, asked, paid) };
}

/** The words of the stored texts that are not in the new ones, each with what costs it. */
function lostWords(before: ResolvedProject, after: ResolvedProject, asked: readonly Asked[], paid: readonly Map<string, Decided[]>[]): Decisions["lost"] {
  return before.sequences.flatMap((s, i) => {
    // a word that a new one now cuts short, or cuts short no more, is still said
    const startsOf = (one: ResolvedSequence) => new WordMap(one.formattedWords.map((w) => [{ ...w, endTime: w.startTime }, true] as const));
    const now = startsOf(must(after.sequences[i], "the same sequence"));
    return s.formattedWords.filter((w) => !now.has({ ...w, endTime: w.startTime })).map((w) => {
      const a = asked[i];
      // two people can say one word at one time: the one that is gone is the one something costs
      const said = a ? [...a.heard].filter(([, h]) => sameOrCut(w, { bare: h.bare, startTime: h.start, endTime: h.end })) : [];
      const place = said.find(([at]) => paid[i].has(at)) ?? said[0];
      const guilty = place && paid[i].get(place[0]);
      const [by, ...more] = [...(guilty ?? [])].sort((x, y) => levelIn(a, y) - levelIn(a, x));
      return { sequence: sequenceLabel(s), word: w.formatted, at: w.startTime, level: place?.[1].level ?? 0, why: by ? `pushed out by "${by.said.word}" (${by.track}, level ${Math.round(levelIn(a, by))})${more.length ? ` and by ${more.length} more` : ""}` : "not in our merge of the tracks, which writes the text around a new word" };
    });
  });
}

// ── said ──

/** One line for a word: when, whose, how loud, what it comes to in each sequence, what it pushes out. */
export function decidedLine(d: Decided): string {
  const at = d.in.find((s) => s.at !== undefined)?.at;
  const when = at === undefined ? `file ${formatTimeHundredths(d.said.start)}` : formatTimeHundredths(at);
  const FATES: Record<Fate, string> = { surfaces: "surfaces", dominated: "stays under a word of the other speaker", silenced: "under a silence", "not played": "not played" };
  const levels = d.in.filter((s) => s.fate !== "not played");
  const ins = d.in.map((s) => `${d.in.length > 1 ? `${s.sequence}: ` : ""}${FATES[s.fate]}`).join(", ");
  const loud = levels.length ? `level ${Math.round(levels[0].level)} against ${Math.round(levels[0].other)}` : "";
  const costs = d.pushesOut.map((l) => `"${l.word}" at ${formatTimeHundredths(l.at)} (level ${Math.round(l.level)})`).join(", ");
  return [`${when} ${d.track} "${d.said.word}"`, loud, ins, costs && `pushes out ${costs}`, d.held && `HELD, ${d.held.for}: ${d.held.why}`].filter(Boolean).join("; ");
}

/** One line for a word the text loses. */
export const lostLine = (l: Decisions["lost"][number]): string => `${formatTimeHundredths(l.at)} "${l.word}" (level ${Math.round(l.level)}): ${l.why}`;

export const HELD_FOR: HeldFor[] = ["no place", "likely bleed", "pushes out a louder word"];

/** How many went in, were held and why, and what they come to. */
export function decidedSummary({ words, lost, unheard }: Pick<Decisions, "words" | "lost" | "unheard">): string[] {
  const held = words.filter((d) => d.held), into = words.filter((d) => !d.held);
  const why = HELD_FOR.flatMap((f) => { const n = held.filter((d) => d.held?.for === f).length; return n ? [`${n} ${f}`] : []; });
  const labels = [...new Set(words.flatMap((d) => d.in.map((s) => s.sequence)))];
  const count = (label: string, fate: Fate) => into.filter((d) => d.in.some((s) => s.sequence === label && s.fate === fate)).length;
  return [
    `${into.length} word(s) go in, ${held.length} held${why.length ? ` (${why.join(", ")})` : ""}.`,
    ...labels.map((l) => `  sequence "${l}": of those that go in ${count(l, "surfaces")} surface, ${count(l, "dominated")} stay under the other speaker, ${count(l, "silenced")} are under a silence, ${count(l, "not played")} are not played; ${lost.filter((x) => x.sequence === l).length} word(s) of its text go`),
    ...(unheard.length ? [`  ⚠ no stored level for ${unheard.join(", ")}: counted as 0, so neither bleed nor the louder of two words can be told there`] : []),
  ];
}
