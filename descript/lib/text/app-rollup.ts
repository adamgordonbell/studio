/**
 * app-rollup.ts — the Descript app's own tracks → combined-sequence merge, ported.
 *
 * Source: web client build 2e27d4e (the one that re-merged a real episode on 2026-10-23), chunk 1212,
 * module 157283: `se` (the merge loop), `Me` (one pick), `Ie`, `Ae`, `ke`; input builder `de`
 * is in lib/resolve-formatted-words.ts (`rollupInputs`). Status and verification: docs/app-rollup.md;
 * readable source: the prettified chunk, lines 5361–6111.
 *
 * This is NOT what lib/text/formatted-word.ts ports. That file's dedup came from the app's
 * top-down path (script edit → tracks: which track a combined word goes back to), mistaken for
 * the roll-up. The roll-up walks every track's words in time order at once:
 *
 *   - each track's words come with 0.25 s placeholder words filling the gaps inside its clips;
 *   - each step takes the earliest pending word and every word overlapping it (the previous
 *     winner's track gets `preferenceTime` of grace), then picks one: a real word over a
 *     placeholder, a non-filler over a filler, then the louder (mean energy over the word);
 *   - stickiness: if the previous winner's track is louder over the 0.5 s after the words and its
 *     next real word starts within `preferenceTime` of the last real word's end, it keeps the floor;
 *   - every pending word that starts before the pick ends is skipped — on every track. In the
 *     app that is how a solo word can vanish: a placeholder that wins the step swallows it. Our
 *     rule (3) differs here only: a placeholder never swallows a real word (`silenceSwallows`).
 *     The app's build of 2026-12-18 no longer swallows either (docs/app-rollup.md).
 *
 * Pure: words and energy arrays in, picked words out.
 */

/** A word as the merge sees it: real (from a clip's text) or a placeholder filling a gap. */
export interface RollWord {
  word: string;
  startTime: number;
  endTime: number;
  /** "<PLACEHOLDER>" pseudo-word (the app's Placeholder attr + Placeholder word). */
  placeholder?: boolean;
  /** The app's Filler attr. Lexicon fillers count without it. */
  filler?: boolean;
  /** The app's UserCorrection attr. */
  userCorrection?: boolean;
  /** Tagged bleed by the app's "Detect mic bleed" (types.ts WordTag): passed over once a word or a
   *  pause has been picked. The app's: only before the first pick does it stand as any word. */
  bleed?: boolean;
  /** The clip the word (or placeholder) belongs to — any key unique per track clip. For appJoinRule. */
  clip?: string;
  /** A real word's index among its clip's words. For appJoinRule. */
  pos?: number;
  /** A real word's spacing in its clip's text before the clip's next word. For appJoinRule. */
  sep?: string;
}

export interface RollTrack<W extends RollWord> {
  /** Sequence-time words, in order, placeholders included. */
  alignment: W[];
  /** RMS at `hz`, laid out along the track's timeline (see sequenceRollup). */
  energies?: ArrayLike<number>;
}

export interface RollPick<W extends RollWord> {
  word: W;
  track: number;
  /** Two or more real words competed for this step. */
  overlap: boolean;
}

const FILLERS = new Set(["MMM", "UM", "UH", "UHM", "UHH", "UMM"]);

/** The app's RF: upper-case, curly apostrophe straightened, punctuation/symbols out, outer quotes off. */
function lexical(word: string): string {
  let t = word.toUpperCase().replace(/’/g, "'").replace(/(?!')[\p{P}\p{S}\p{Cf}]/gu, "");
  while (t.startsWith("'") || t.startsWith('"')) t = t.slice(1);
  while (t.endsWith("'") || t.endsWith('"')) t = t.slice(0, -1);
  return t;
}

const isPlaceholder = (w: RollWord) => !!w.placeholder;
/** Spelling → is it a filler: the merge asks for every word, and a project repeats the same few thousand. */
const fillerSpellings = new Map<string, boolean>();
function isFillerSpelling(word: string): boolean {
  let is = fillerSpellings.get(word);
  if (is === undefined) {
    if (fillerSpellings.size >= 50_000) fillerSpellings.clear();
    fillerSpellings.set(word, (is = FILLERS.has(lexical(word))));
  }
  return is;
}
const isFiller = (w: RollWord) => !!w.filler || isFillerSpelling(w.word);
const isReal = (w: RollWord) => !w.placeholder;
/** What a listener says while the other one talks: the words of CONTINUER_LINE
 *  (episode-format/src/episode_format/assemble.py), spelled without hyphens. */
export const CONTINUERS: ReadonlySet<string> = new Set(["MMHMM", "MM", "HMM", "UHHUH", "YEAH", "YEP", "RIGHT", "OKAY"]);
/** A filler, or one of CONTINUERS: a word that gives way under `yeahsGiveWay`. */
const isMinor = (w: RollWord) => isFiller(w) || CONTINUERS.has(lexical(w.word).replace(/[^A-Z]/g, ""));
const isCorrection = (w: RollWord) => !!w.userCorrection;

interface Cand<W extends RollWord> {
  item: W;
  index: number;
  energy?: number;
  nextEnergy?: number;
  overlap?: boolean;
  /** Picked because the previous speaker held the floor, over a louder word. */
  held?: boolean;
  /** Where it stops covering other words, when that is before its end. */
  coversTo?: number;
}

/** The app's SD: mean over [trunc(start·hz), trunc(end·hz)+1), at least one sample. */
export function meanOver(e: ArrayLike<number>, hz: number, start: number, end: number): number | undefined {
  const o = Math.trunc(start * hz);
  const i = Math.trunc(end * hz) + 1;
  const a = Math.max(1, Math.min(e.length - o, i - o));
  if (o < 0 || a <= 0) return undefined;
  let s = 0;
  for (let d = o; d < o + a; d++) s += e[d];
  return s / a;
}

/** ke: the earliest start; on a tie, the earlier end; else the one already held. */
function earlier<W extends RollWord>(a: Cand<W> | undefined, b: Cand<W>): Cand<W> {
  return !a || b.item.startTime < a.item.startTime || (b.item.startTime === a.item.startTime && b.item.endTime < a.item.endTime) ? b : a;
}

/** Ie: move each pointer past words that start before the last pick ends, and bleeds. */
function skipCovered<W extends RollWord>(ptr: number[], tracks: RollTrack<W>[], last: Cand<W> | undefined, silenceSwallows: boolean): number[] {
  return ptr.map((p, i) => {
    if (!last) return p;
    const a = tracks[i].alignment;
    // Ours (silenceSwallows false): a placeholder that won the step covers only other
    // placeholders. A real word that starts inside it stays pending and gets its own step.
    const covers = (w: W) => w.startTime < (last.coversTo ?? last.item.endTime) && (silenceSwallows || !(isPlaceholder(last.item) && isReal(w)));
    while (p < a.length && (covers(a[p]) || a[p].bleed)) p++;
    return p;
  });
}

/** Ae: the next index (strictly after the pointer) whose word passes `test`, cached until the
 *  pointer is past it. On it, the word the pointer is at is still its own next one: the app's, and why an edit can
 *  change a pick after a long pause (docs/text-and-rollup-laws.md). */
function nextMatching<W extends RollWord>(ptr: number[], next: number[], tracks: RollTrack<W>[], test: (w: W) => boolean): void {
  for (let i = 0; i < tracks.length; i++) {
    if (next[i] >= ptr[i]) continue;
    const a = tracks[i].alignment;
    next[i] = a.length;
    for (let e = ptr[i] + 1; e < a.length; e++) if (test(a[e])) { next[i] = e; break; }
  }
}

/** The word a filler or a yeah gives way to: undefined unless a louder word of another track, itself
 *  neither, lies over the pick. It is the first of that track's words over the pick, so that what is
 *  said there is read from its beginning. A track without levels has no louder word. */
function givesWayTo<W extends RollWord>(pick: Cand<W>, ptr: number[], tracks: RollTrack<W>[], hz: number | undefined): Cand<W> | undefined {
  const level = (track: number, w: W) => {
    const e = tracks[track].energies;
    return hz !== undefined && e ? meanOver(e, hz, w.startTime, w.endTime) : undefined;
  };
  const own = level(pick.index, pick.item);
  if (own === undefined) return undefined;
  for (const [index, { alignment }] of tracks.entries()) {
    if (index === pick.index) continue;
    let first: number | undefined;
    for (let q = ptr[index]; q < alignment.length && alignment[q].startTime < pick.item.endTime; q++) {
      const w = alignment[q];
      if (!isReal(w) || w.bleed || w.endTime <= pick.item.startTime) continue;
      first ??= q;
      if (isMinor(w) || (level(index, w) ?? 0) <= own) continue;
      ptr[index] = first;
      return { item: alignment[first], index, overlap: true };
    }
  }
  return undefined;
}

/** The part of a word that has to pass before another speaker's word over it is kept too: up to its
 *  loudest tenth of a second, or its first third. */
export type LateAfter = "peak" | "third";

/** Where a word is past that part. A track without levels has no peak, so none of its words is. */
function pastItsPart<W extends RollWord>(w: W, energies: ArrayLike<number> | undefined, hz: number | undefined, part: LateAfter): number {
  if (part === "third") return w.startTime + (w.endTime - w.startTime) / 3;
  if (!energies || hz === undefined) return Infinity;
  const from = Math.trunc(w.startTime * hz), to = Math.min(energies.length, Math.trunc(w.endTime * hz) + 1);
  let peak = from;
  for (let i = from + 1; i < to; i++) if (energies[i] > energies[peak]) peak = i;
  return Math.min(Math.max((peak + 1) / hz, w.startTime), w.endTime);
}

/** Where the first word of another track starts that starts in the late part of the pick; undefined for none. */
function firstLateWord<W extends RollWord>(pick: Cand<W>, ptr: number[], tracks: RollTrack<W>[], hz: number | undefined, part: LateAfter): number | undefined {
  const late = pastItsPart(pick.item, tracks[pick.index].energies, hz, part);
  const starts = tracks.flatMap(({ alignment }, t) => {
    if (t === pick.index) return [];
    for (let q = ptr[t]; q < alignment.length && alignment[q].startTime < pick.item.endTime; q++) {
      if (isReal(alignment[q]) && !alignment[q].bleed && alignment[q].startTime > late) return [alignment[q].startTime];
    }
    return [];
  });
  return starts.length ? Math.min(...starts) : undefined;
}

/** The picks, each ending no later than the next one starts: a copy where that is earlier, as the words
 *  given are the tracks' own. What reading a document does to a stored text (`lateEnds`, lib/load-heals.ts). */
function endedAtNext<W extends RollWord>(picks: RollPick<W>[]): RollPick<W>[] {
  return picks.map((p, i) => {
    const next = picks[i + 1]?.word.startTime ?? Infinity;
    return next < p.word.endTime ? { ...p, word: { ...p.word, endTime: next } } : p;
  });
}

/** Me: one step — the word this position of the sequence plays. */
function pick<W extends RollWord>(
  ptr: number[], tracks: RollTrack<W>[], hz: number | undefined, pref: number,
  prev: Cand<W> | undefined, nextReal: number[], nextCorr: number[], lastRealEnd: number,
): Cand<W> | undefined {
  if (!tracks.some((t, i) => ptr[i] < t.alignment.length)) return undefined;
  const u: Cand<W>[] = [];
  for (let d = 0; d < tracks.length; d++) {
    const { alignment: o, energies: e } = tracks[d];
    const a = ptr[d];
    if (a >= o.length) continue;
    let energy: number | undefined, nextEnergy: number | undefined;
    if (hz !== undefined && e) {
      const st = o[a].startTime, en = o[a].endTime;
      const r = Math.trunc(st * hz), dd = Math.trunc(en * hz) + 1;
      const uu = Math.max(1, Math.min(e.length - r, dd - r));
      energy = meanOver(e, hz, st, en);
      const l = r + uu;
      const f = Math.max(1, Math.min(e.length - l, Math.trunc(0.5 * hz)));
      if (!(l < 0 || f <= 0 || l + f > e.length)) {
        let s = 0;
        for (let t = l; t < l + f; t++) s += e[t];
        nextEnergy = s / f;
      }
    }
    u.push({ item: o[a], index: d, energy, nextEnergy });
  }
  const first = u.reduce<Cand<W> | undefined>(earlier, undefined);
  if (!first) return undefined;
  let f = u.filter((c) => {
    const grace = prev && c.index === prev.index ? pref : 0;
    return c.item.startTime < first.item.endTime + grace && c.item.endTime > first.item.startTime;
  });
  if (f.length === 0) return undefined;
  let overlap = false;
  let m = 0;
  for (const c of f) if (!isPlaceholder(c.item) && ++m >= 2) { overlap = true; break; }
  let h = Infinity;
  for (let d = 0; d < tracks.length; d++) {
    const a = tracks[d].alignment, n = nextCorr[d];
    if (n < a.length) h = Math.min(a[n].startTime, h);
  }
  if (h < Infinity) {
    const g = f.filter((c) => isCorrection(c.item) || c.item.endTime <= h);
    if (g.length > 0) f = g;
  }
  let p: Cand<W> | undefined;
  for (const c of f) {
    p ??= c;
    const e = p.energy, t = c.energy;
    if (isPlaceholder(p.item) !== isPlaceholder(c.item)) p = isPlaceholder(p.item) ? c : p;
    else if (isFiller(p.item) !== isFiller(c.item)) p = isFiller(p.item) ? c : p;
    else if (t !== undefined && (e === undefined || e < t)) p = c;
  }
  const v = f.find((c) => !!prev && c.index === prev.index);
  let keep = true;
  if (p && p.energy !== undefined) {
    let e = Infinity;
    if (v) {
      const w = tracks[v.index].alignment[nextReal[v.index]];
      if (w) e = w.startTime;
    }
    if (p.nextEnergy !== undefined && v?.nextEnergy !== undefined && p.nextEnergy < v.nextEnergy && lastRealEnd + pref > e) keep = false;
  }
  if (keep && p) {
    p.overlap = overlap;
    if (isPlaceholder(p.item) && v && isPlaceholder(v.item) && p.item.endTime > v.item.endTime && p.item.startTime < v.item.endTime)
      p.item = { ...p.item, endTime: v.item.endTime };
    return p;
  }
  p = v ?? f.reduce<Cand<W> | undefined>(earlier, undefined);
  if (p) { p.overlap = overlap; p.held = !keep; }
  return p;
}

/** se: the app's roll-up. Returns the real words it keeps, in order, with the track each came from. */
export function appRollup<W extends RollWord>(
  tracks: RollTrack<W>[],
  { hz, preferenceTime = 1, trace, silenceSwallows = false, yeahsGiveWay = false, lateWords }: {
    hz?: number;
    preferenceTime?: number;
    /** true = the app's own behaviour: a silent placeholder that wins a step skips every word that
     *  starts before it ends, real ones included, so a word nobody talked over can vanish. Our rule
     *  (false, rule 3) never lets silence swallow a word. Only tests that replay app-written text
     *  pass true (docs/app-rollup.md "Versions"). */
    silenceSwallows?: boolean;
    /** true = a filler or a yeah (CONTINUERS) that wins a step with a louder word of another track over
     *  it is left out, and the step goes to what the other track says there. False in every roll-up
     *  we write (docs/app-rollup.md "Yeahs that give way"). */
    yeahsGiveWay?: boolean;
    /** Set: a word of another track that starts in the late part of the pick is not skipped. Both are
     *  read, and in the picks the first one ends where the second starts; the track's word is left as
     *  it is. Unset in every roll-up we write (docs/app-rollup.md "Words that barely overlap"). */
    lateWords?: LateAfter;
    /** Every step, placeholders included — for experiments. */
    trace?: (step: { word: W; track: number; held: boolean }) => void;
  } = {},
): RollPick<W>[] {
  const n = tracks.length;
  let ptr = new Array<number>(n).fill(0);
  const nextReal = new Array<number>(n).fill(-1);
  const nextCorr = new Array<number>(n).fill(-1);
  const energyHz = tracks.every((t) => t.energies !== undefined) ? hz : undefined;
  const out: RollPick<W>[] = [];
  let prev: Cand<W> | undefined;
  let lastRealEnd = 0;
  for (;;) {
    ptr = skipCovered(ptr, tracks, prev, silenceSwallows);
    nextMatching(ptr, nextReal, tracks, isReal);
    nextMatching(ptr, nextCorr, tracks, isCorrection);
    let r = pick(ptr, tracks, energyHz, preferenceTime, prev, nextReal, nextCorr, lastRealEnd);
    if (!r) break;
    const over = yeahsGiveWay && isReal(r.item) && isMinor(r.item) ? givesWayTo(r, ptr, tracks, energyHz) : undefined;
    if (over) {
      ptr[r.index] += 1;
      r = over;
    }
    ptr[r.index] += 1;
    if (lateWords && isReal(r.item)) r.coversTo = firstLateWord(r, ptr, tracks, energyHz, lateWords);
    prev = r;
    trace?.({ word: r.item, track: r.index, held: !!r.held });
    // (The app's extra rule for a Placeholder-attr word that isn't the placeholder token — a failed
    // alignment — is omitted: of a word's attrs, the input builder passes on only the Filler flag.)
    if (isReal(r.item)) {
      out.push({ word: r.item, track: r.index, overlap: !!r.overlap });
      lastRealEnd = r.item.endTime;
    }
  }
  return lateWords ? endedAtNext(out) : out;
}

/**
 * The separator after each kept word, by the app's join rule (Feb-2026 build, chunk 5007 module
 * 28372: `I` builds runs at lines 432-467, `g` joins them at 658-673). `steps` is every step of
 * the merge in order, placeholders included (appRollup's `trace`).
 *
 * A run is consecutive steps from one clip whose real words follow each other in the clip; a
 * step from another clip (a placeholder of another track included), or a word of the clip
 * skipped by the merge, ends it. Inside a run the clip's own text separates the words (its
 * inner "\n" kept). Between runs: " " when the run continues the clip of the previous run that
 * kept words, else "\n" — a different clip, of any track and any speaker, including the next
 * clip of the same track. A run that kept no words is not the previous run.
 *
 * Returns one separator per real step, in order; the last is "".
 *
 * NOT what our roll-up writes (ourSeparator in lib/resolve-formatted-words.ts): kept to compare
 * against the app's text (test/app-breaks.test.ts). Ours differs
 * on purpose in two cases: a clip change on one track (ours: the clip's own spacing, the
 * sentence runs on) and an interrupted run (ours: the track's own break kept).
 */
export function appJoinRule(steps: readonly RollWord[]): string[] {
  const out: string[] = [];
  let prevStep: RollWord | undefined;
  let lastPos: number | undefined;
  let run = 0;
  let prevReal: { run: number; clip?: string; sep: string } | undefined;
  for (const st of steps) {
    if (prevStep && (st.clip !== prevStep.clip || (!st.placeholder && lastPos !== undefined && st.pos !== undefined && st.pos !== lastPos + 1))) {
      run++;
      lastPos = undefined;
    }
    prevStep = st;
    if (st.placeholder) continue;
    if (prevReal) out.push(prevReal.run === run ? (prevReal.sep || " ") : prevReal.clip === st.clip ? " " : "\n");
    prevReal = { run, clip: st.clip, sep: st.sep ?? " " };
    lastPos = st.pos;
  }
  if (prevReal) out.push("");
  return out;
}
