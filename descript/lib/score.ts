/**
 * score.ts — compile a music score (the composition's transcript with bracketed cues; notation in
 * docs/music-beds.md) into a `descript beds` plan (`BedsPlanSpec`).
 *
 * Three steps, all pure:
 *   1. `parseScore` — speech words + cues. A cue's position is the number of speech words before
 *      it. Speech is the `>` lines (the dump's form), `> speaker:` label stripped; `[...]` inside one
 *      is a cue before the next word. A line starting with `[` is a cue line. Every other line —
 *      `#` headings, a prose preamble, notes — is ignored, as is a `(note)` right after a cue. A
 *      bracket that is not a known cue is a description: compiled to nothing, with a warning.
 *   2. `matchScoreWords` — the score's words must be the composition's own, by position: word i of
 *      the score is kept word i of the composition (both normalized, punctuation-only tokens dropped
 *      on both sides). The first mismatch throws with its line and both words.
 *   3. `compileScore` — cues → beds. Three cues (FORMAT.md):
 *        [music starts]           a bed with anchor "bed": opener, loop from its entry point, loop
 *                                 passes, ending. A [space] right after it is the lead (gapBefore).
 *        [music stops]            where the music RESOLVES: the ending's ring point (`ringAt`) lands
 *                                 on the next word, so its fill plays under the words before. A
 *                                 [space] right after it is the ring-out. A bed too short for any
 *                                 ending is a hard stop there instead.
 *        [space ~N s]             otherwise a gap-only bed (a pause); after the last word, nothing
 *                                 (the music runs past the end).
 *        [music louder/quieter]   bed-level volume keyframes (a ramp ending at the word).
 *      Old forms ([music starts, plays alone ~N s], [music ending starts], "rings out") still
 *      compile, with a warning.
 *
 * Clocks. Every word time comes from the LOADED composition. A bed's music is rigid once laid
 * (anchor "bed"), but the speech under it moves: its own gapBefore and every [space] inside it push
 * the later words back. So a cue's time on the bed's clock is
 *     rel(i) = t(i) − t(start) + Σ gaps at words start..i
 * (a gap at word j opens before word j, so it moves word j itself). The loop count is chosen on
 * that clock; the plan's `at` values are word specs, resolved on the loaded clock by planBeds.
 */

import fs from "node:fs";
import path from "node:path";
import { normalizeWord } from "./text/formatted-word.js";
import { formatTimeHundredths } from "./utils.js";
import { layoutClips, type AnchorPoint, type BedAsset, type BedClipSpec, type BedSpec, type BedsPlanSpec, type CompWord, type Keyframe } from "./music-beds.js";
import { mustGet } from "./maps.js";

// ─── Kit ──────────────────────────────────────────────────────────────────────

/** The three-file music kit a score compiles onto, and the levels/timings it is laid with. */
export interface Kit {
  assets: { opener: string; loop: string; ending: string };
  /** Seconds. The opener's last part is the loop's own first bars; the loop joins at `loopEntry`. */
  openerLength: number;
  loopLength: number;
  /** Source seconds into the loop where the opener hands over. */
  loopEntry: number;
  bar: number;
  /** The loop's riff length in seconds (2 bars): the loop repeats musically every `riff`. */
  riff: number;
  /** Loop position (seconds) the ending continues from — where the ending was generated from (the
   *  inpaint mask start), not a bar line. The hand-over may happen at any loop position ≡ this
   *  modulo `riff` (kit-v1: 8.0, so 3.0 or 8.0). */
  endingJoin: number;
  endingLength: number;
  /** Seconds into the ending where it resolves: its last note, where the ring-out begins. The
   *  compiler lands this on the [music stops] word. */
  ringAt: number;
  /** audioSegment gain on every clip; the levels are the bed's volume keyframes. */
  gain: number;
  /** Volume keyframe values: `lead` while the music plays alone at the bed's start, `under` under
   *  speech (the default after the lead, and [music quieter]), `louder` for [music louder]. */
  levels: { lead: number; under: number; louder: number };
  crossfade: number;
  /** Seconds a volume change takes; the change completes at its word. */
  ramp: number;
  /** Fade on a hard [music stops]. */
  stopFade: number;
  /** The ending is meant to start within this of its cue word; further off is a warning. */
  tolerance: number;
  /** gapBefore for `[music starts, plays alone]` with no number. */
  leadGap: number;
  /** A bed whose music runs longer than this from its start to the ending (or stop) is warned
   *  about: the loop gets repetitive. The old sessions ran 15–50 s per segment. */
  maxSegment: number;
}

// The music files are not in this repo. DEFAULT_KIT carries the timings of the kit the compiler
// was built against, with bare file names; a real kit is a kit.json (`--kit`, beside the score,
// or DESCRIPT_MUSIC_KIT) whose `assets` are resolved against its own folder (`loadKit`).

export const DEFAULT_KIT: Kit = {
  assets: { opener: "opener-20lufs.wav", loop: "loop-20lufs.wav", ending: "ending-20lufs.wav" },
  openerLength: 12.5,
  loopLength: 10.0,
  loopEntry: 2.5,
  bar: 2.5,
  riff: 5.0,
  endingJoin: 8.0,
  endingLength: 9.6,
  ringAt: 5.0,
  gain: 1.0,
  levels: { lead: 1.0, under: 0.3, louder: 0.5 },
  crossfade: 0.05,
  ramp: 1.0,
  stopFade: 1.0,
  tolerance: 1.25,
  leadGap: 4,
  maxSegment: 50,
};

/** A kit.json (any subset of `Kit`; asset paths relative to the file) over the defaults. */
export function loadKit(file?: string): Kit {
  if (!file) return DEFAULT_KIT;
  const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<Kit> & { assets?: Partial<Kit["assets"]>; levels?: Partial<Kit["levels"]> };
  const dir = path.dirname(path.resolve(file));
  const assets = { ...DEFAULT_KIT.assets };
  for (const [k, v] of Object.entries(raw.assets ?? {})) {
    if (!(k in assets)) throw new Error(`${file}: assets.${k}: unknown (want opener, loop, ending)`);
    (assets as Record<string, string>)[k] = path.resolve(dir, v);
  }
  const levels = { ...DEFAULT_KIT.levels, ...(raw.levels ?? {}) };
  const kit = { ...DEFAULT_KIT, ...raw, assets, levels } as Kit;
  const num = (k: string, v: unknown) => {
    if (!(typeof v === "number" && Number.isFinite(v) && v >= 0)) throw new Error(`${file}: ${k}: want a number ≥ 0`);
  };
  for (const [k, v] of Object.entries(kit)) if (k !== "assets" && k !== "levels") num(k, v);
  for (const [k, v] of Object.entries(levels)) {
    if (!(k in DEFAULT_KIT.levels)) throw new Error(`${file}: levels.${k}: unknown (want lead, under, louder)`);
    num(`levels.${k}`, v);
  }
  if (!(kit.riff > 0)) throw new Error(`${file}: riff: want > 0`);
  return kit;
}

// ─── Parse ────────────────────────────────────────────────────────────────────

/** `note`: a bracket that is not a known cue — descriptive, compiled to nothing, warned about. */
export type CueKind = "start" | "space" | "louder" | "quieter" | "ending" | "stops" | "loop" | "builds" | "note";

/** `[space ~N s]` always has its length. */
export type SpaceCue = CueAt & { kind: "space"; gap: number };
export type Cue = (CueAt & { kind: Exclude<CueKind, "space"> }) | SpaceCue;

/** A cue as its bracket reads, before it has its place among the words. */
type UnplacedCue = Omit<CueAt & { kind: Exclude<CueKind, "space"> }, "wordIndex"> | Omit<SpaceCue, "wordIndex">;

interface CueAt {
  /** The bracket text as written. */
  text: string;
  /** 1-based line in the score file. */
  line: number;
  /** Speech words before the cue: the cue sits before score word `wordIndex`. */
  wordIndex: number;
  /** start: seconds of silence before the word (undefined = the kit's lead gap when "plays alone");
   *  space: seconds. */
  gap?: number;
  alone?: boolean;
  /** Set when the cue uses a form FORMAT.md no longer lists; the compiler warns. */
  deprecated?: string;
  /** start: `[music starts, louder]` / `, quieter` — a volume cue on the start word. */
  level?: "louder" | "quieter";
}

export interface ScoreWord {
  text: string;
  norm: string;
  line: number;
}

export interface ParsedScore {
  words: ScoreWord[];
  cues: Cue[];
  /** Brackets read as descriptive notes because they are not known cues. */
  warnings: string[];
}

const SECONDS = /(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?\b/;

/** One bracket's text → its cue (position filled in by the caller). */
export function parseCue(text: string, line: number): UnplacedCue {
  const t = text.trim().toLowerCase().replace(/\s+/g, " ");
  const num = SECONDS.exec(t);
  const n = num ? Number(num[1]) : undefined;
  if (/^music starts\b/.test(t)) {
    const alone = /\balone\b/.test(t);
    const level = /\blouder\b/.test(t) ? "louder" : /\bquieter\b/.test(t) ? "quieter" : undefined;
    return {
      kind: "start",
      text,
      line,
      alone,
      ...(n !== undefined ? { gap: n } : {}),
      ...(level ? { level } : {}),
      ...(alone || n !== undefined ? { deprecated: "write [music starts] then [space ~N s] for the lead" } : {}),
    };
  }
  if (/^space\b/.test(t)) {
    if (n === undefined || !(n > 0)) throw new Error(`line ${line}: [${text}] wants a length, e.g. [space ~2 s]`);
    return { kind: "space", text, line, gap: n, ...(/\brings? out\b/.test(t) ? { deprecated: "a [space ~N s] right after [music stops] is the ring-out; drop \"music rings out\"" } : {}) };
  }
  if (/^(music )?louder\b/.test(t)) return { kind: "louder", text, line };
  if (/^(music )?quieter\b/.test(t)) return { kind: "quieter", text, line };
  if (/^(music )?ending starts\b/.test(t)) return { kind: "ending", text, line, deprecated: "mark where the music resolves with [music stops]; the compiler places the ending before it" };
  if (/^music stops\b/.test(t)) return { kind: "stops", text, line };
  if (/^loop repeats\b/.test(t)) return { kind: "loop", text, line };
  if (/^music builds\b/.test(t)) return { kind: "builds", text, line };
  return { kind: "note", text, line };
}

export const KNOWN_CUES = "music starts · music stops · space ~N s · music louder · music quieter · music builds";

/** Strip a dump `> speaker: ` prefix. The label is one or two tokens, no spaces inside a token. */
const SPEAKER = /^[A-Za-z][\w.'-]*(?: [A-Z][\w.'-]*)?:\s/;

export function parseScore(md: string): ParsedScore {
  const words: ScoreWord[] = [];
  const cues: Cue[] = [];
  const warnings: string[] = [];
  md.split(/\r?\n/).forEach((raw, i) => {
    const line = i + 1;
    let s = raw.trim();
    const speech = s.startsWith(">");
    if (!speech && !s.startsWith("[")) return; // blank, heading, prose: not the transcript
    if (speech) s = s.replace(/^>\s?/, "").replace(SPEAKER, "");
    // Split into speech text and [cues], in order. On a cue line, text outside brackets is a note.
    let rest = s;
    while (rest.length > 0) {
      const open = rest.indexOf("[");
      const close = rest.indexOf("]");
      if (close >= 0 && (open < 0 || close < open)) throw new Error(`line ${line}: "]" without "["`);
      const text = open < 0 ? rest : rest.slice(0, open);
      if (speech) {
        for (const tok of text.split(/\s+/)) {
          const norm = normalizeWord(tok);
          if (norm) words.push({ text: tok, norm, line });
        }
      }
      if (open < 0) break;
      const end = rest.indexOf("]", open);
      if (end < 0) throw new Error(`line ${line}: "[" without "]"`);
      const cue = parseCue(rest.slice(open + 1, end), line);
      if (cue.deprecated) warnings.push(`line ${line}: [${cue.text}] is an old form — ${cue.deprecated}`);
      if (cue.kind === "note") warnings.push(`line ${line}: [${cue.text}] is not a known cue — read as a description, nothing compiled (known: ${KNOWN_CUES})`);
      cues.push({ ...cue, wordIndex: words.length });
      rest = rest.slice(end + 1).replace(/^\s*\([^)]*\)/, ""); // "(a note)" after a cue
    }
  });
  return { words, cues, warnings };
}

// ─── Match ────────────────────────────────────────────────────────────────────

/** The composition's words that take part in matching (punctuation-only words dropped). */
export function matchableWords(words: CompWord[]): CompWord[] {
  return words.filter((w) => normalizeWord(w.word.bare) !== "");
}

/** Score word i ↔ composition word i. Throws at the first mismatch, or when the score is longer. */
export function matchScoreWords(score: ParsedScore, comp: CompWord[]): void {
  const n = Math.min(score.words.length, comp.length);
  for (let i = 0; i < n; i++) {
    const want = normalizeWord(comp[i].word.bare);
    if (score.words[i].norm === want) continue;
    const ctx = (from: number, list: string[]) => list.slice(Math.max(0, from - 4), from + 4).join(" ");
    throw new Error(
      `score word ${i + 1} "${score.words[i].text}" (line ${score.words[i].line}) is not the composition's word ${i + 1} "${comp[i].word.bare}" at ${formatTimeHundredths(comp[i].time)}.\n` +
        `  score:       …${ctx(i, score.words.map((w) => w.text))}…\n` +
        `  composition: …${ctx(i, comp.map((w) => w.word.bare))}…\n` +
        `  The score's words must be the composition's own (dump it, then insert cues; do not retype words).`,
    );
  }
  if (score.words.length > comp.length) {
    const w = score.words[comp.length];
    throw new Error(`the score has ${score.words.length} words but the composition only ${comp.length}; the first extra is "${w.text}" (line ${w.line})`);
  }
}

// ─── Layout ───────────────────────────────────────────────────────────────────

function kitAssets(kit: Kit): Map<string, BedAsset> {
  return new Map([
    ["opener", { mediaRefId: "kit", duration: kit.openerLength, label: "opener" }],
    ["loop", { mediaRefId: "kit", duration: kit.loopLength, label: "loop" }],
    ["ending", { mediaRefId: "kit", duration: kit.endingLength, label: "ending" }],
  ]);
}

const r3 = (x: number): number => Math.round(x * 1000) / 1000;

/** Loop material starting at loop position `from`, `total` seconds long, as clips: a partial first
 *  pass, full passes (one repeat group), a partial last pass. */
function loopClips(kit: Kit, from: number, total: number, name: string): BedClipSpec[] {
  const L = kit.loopLength;
  const base = { asset: "loop", crossfade: kit.crossfade, gain: kit.gain };
  const out: BedClipSpec[] = [];
  let left = total;
  if (from > EPS && left > EPS) {
    const d = Math.min(left, L - from);
    out.push({ ...base, offset: r3(from), duration: r3(d), name: `${name} loop in` });
    left -= d;
  }
  const full = Math.floor((left + EPS) / L);
  if (full > 0) out.push({ ...base, ...(full > 1 ? { repeat: full } : {}), name: `${name} loop` });
  left -= full * L;
  if (left > EPS) out.push({ ...base, duration: r3(left), name: `${name} loop last` });
  return out;
}

const EPS = 1e-6;

/** Seconds of loop from its entry point to the first position the ending may follow (a loop
 *  position ≡ `endingJoin` mod `riff`; kit-v1: from 2.5 to 3.0, so 0.5 s). */
export function shortestLoop(kit: Kit): number {
  const R = kit.riff;
  const t = (((kit.endingJoin - kit.loopEntry) % R) + R) % R;
  return r3(t > R - EPS ? 0 : t);
}

export interface EndingLayout {
  clips: BedClipSpec[];
  /** Seconds of loop played between the opener and the ending. */
  loopSeconds: number;
  /** Where the ending starts on the bed's clock. */
  endingAt: number;
  length: number;
}

/** The opener → loop → ending layout whose ending starts closest to `target` (bed-clock seconds).
 *  The loop runs from `loopEntry` and may hand over only at loop positions ≡ `endingJoin` mod
 *  `riff`, so the candidates are `shortestLoop + k × riff` seconds of loop. */
/**
 * Crossfade every join between consecutive clips: the earlier clip fades out over its crossfade
 * and the later one fades in over the same span, as a repeat group's inner edges already do. Without
 * this each join is `crossfade` seconds of doubled audio and then a hard cut. The bed's first
 * fade-in and last fade-out are left as they are.
 */
export function joinFades(clips: BedClipSpec[]): BedClipSpec[] {
  for (let i = 0; i + 1 < clips.length; i++) {
    const xf = clips[i].crossfade ?? 0;
    if (!(xf > 0)) continue;
    clips[i].fadeOut = xf;
    clips[i + 1].fadeIn = xf;
  }
  return clips;
}

export function endingLayout(kit: Kit, target: number, name: string): EndingLayout {
  const assets = kitAssets(kit);
  const E = kit.riff;
  const firstT = shortestLoop(kit);
  const build = (T: number): EndingLayout => {
    const clips: BedClipSpec[] = [
      { asset: "opener", crossfade: kit.crossfade, gain: kit.gain, name: `${name} opener` },
      ...loopClips(kit, kit.loopEntry, T, name),
      { asset: "ending", gain: kit.gain, name: `${name} ending` },
    ];
    joinFades(clips);
    const { layers, length } = layoutClips(clips, assets);
    return { clips, loopSeconds: T, endingAt: layers[layers.length - 1].at, length };
  };
  let best = build(firstT);
  for (let k = 1; ; k++) {
    const c = build(firstT + k * E);
    if (Math.abs(c.endingAt - target) < Math.abs(best.endingAt - target) - EPS) best = c;
    if (c.endingAt > target + E) break;
  }
  return best;
}

/** Opener → loop, cut at `stopAt` (bed clock) with a short fade: a [music stops] with no ending. */
export function stopLayout(kit: Kit, stopAt: number, name: string): { clips: BedClipSpec[]; length: number } {
  const assets = kitAssets(kit);
  const xf = kit.crossfade;
  const minPiece = 0.5;
  // Walk the pieces opener, loop-in, loop, loop, … and cut where the stop falls.
  type Piece = { asset: string; offset: number; dur: number; at: number };
  const pieces: Piece[] = [];
  let at = 0;
  for (let i = 0; ; i++) {
    const p = i === 0 ? { asset: "opener", offset: 0, dur: kit.openerLength } : i === 1 ? { asset: "loop", offset: kit.loopEntry, dur: kit.loopLength - kit.loopEntry } : { asset: "loop", offset: 0, dur: kit.loopLength };
    if (at + p.dur >= stopAt - EPS) {
      const cut = stopAt - at;
      if (cut < minPiece && pieces.length > 0) pieces[pieces.length - 1].dur = stopAt - pieces[pieces.length - 1].at;
      else pieces.push({ ...p, dur: cut, at });
      break;
    }
    pieces.push({ ...p, at });
    at += p.dur - xf;
  }
  const fade = (d: number) => r3(Math.min(kit.stopFade, d / 2));
  const clips: BedClipSpec[] = [];
  pieces.forEach((p, i) => {
    const last = i === pieces.length - 1;
    const prev = clips[clips.length - 1];
    const isFull = p.asset === "loop" && p.offset === 0 && Math.abs(p.dur - kit.loopLength) < EPS;
    if (isFull && prev && prev.name === `${name} loop` && !last) {
      prev.repeat = (prev.repeat ?? 1) + 1;
      return;
    }
    const label = p.asset === "opener" ? "opener" : i === 1 ? "loop in" : isFull && !last ? "loop" : "loop last";
    clips.push({
      asset: p.asset,
      ...(p.offset > 0 ? { offset: r3(p.offset) } : {}),
      ...(Math.abs(p.dur - mustGet(assets, p.asset, "music file").duration + p.offset) > EPS ? { duration: r3(p.dur) } : {}),
      crossfade: kit.crossfade,
      gain: kit.gain,
      ...(last ? { fadeOut: fade(p.dur) } : {}),
      name: `${name} ${label}`,
    });
  });
  joinFades(clips); // the last clip keeps its stop fade-out: it has no join after it
  if (clips.length > 0) delete clips[clips.length - 1].crossfade;
  return { clips, length: layoutClips(clips, assets).length };
}

// ─── Compile ──────────────────────────────────────────────────────────────────

export interface CompiledScore {
  spec: BedsPlanSpec;
  /** What the compiler decided, per bed: for the dry-run report. */
  notes: string[];
  warnings: string[];
}

/** Volume automation from (time, value) changes: hold, then ramp so the new value is reached at the
 *  change's time. Changes at one time: the last wins. */
export function automation(start: number, changes: { t: number; value: number }[], ramp: number): Keyframe[] {
  const kfs: Keyframe[] = [{ offset: 0, value: start }];
  let cur = start;
  for (const c of [...changes].sort((a, b) => a.t - b.t)) {
    const last = kfs[kfs.length - 1];
    if (c.t - last.offset < EPS) {
      last.value = c.value;
      cur = c.value;
      continue;
    }
    if (c.value === cur) continue;
    const from = Math.max(c.t - ramp, last.offset);
    if (from - last.offset > EPS) kfs.push({ offset: r3(from), value: cur });
    kfs.push({ offset: r3(c.t), value: c.value });
    cur = c.value;
  }
  // Drop holds that repeat their neighbours' value.
  return kfs.filter((k, i) => i === 0 || i === kfs.length - 1 || !(kfs[i - 1].value === k.value && kfs[i + 1].value === k.value));
}

/**
 * Score + the composition's kept words (`compWords`, loaded clock) → a beds plan. Throws on a word
 * mismatch or a cue that can't be placed; soft problems (an ending off its word by more than the
 * tolerance, a cue past its bed's end) are warnings.
 */
export function compileScore(score: ParsedScore, words: CompWord[], kit: Kit = DEFAULT_KIT, opts: { compEnd?: number } = {}): CompiledScore {
  const comp = matchableWords(words);
  matchScoreWords(score, comp);
  const notes: string[] = [];
  const warnings: string[] = [...score.warnings];
  const timeOf = (c: Cue): number => {
    if (c.wordIndex >= comp.length) throw new Error(`line ${c.line}: [${c.text}] has no composition word after it`);
    return comp[c.wordIndex].time;
  };
  /** `word:<w>#<n>` for the n-th anchorable occurrence — what planBeds' findWord resolves. */
  /** With a gap, a clip's late first word still works: the gap opens at the clip's start
   *  (`compGapPoints`), and the spec counts occurrences in that list, as planBeds resolves it. */
  const pointFor = (i: number, gap: boolean): AnchorPoint | undefined => comp[i].point ?? (gap ? comp[i].clipStartPoint : undefined);
  const wordSpec = (c: Cue, gap: boolean): string => {
    timeOf(c);
    const p = pointFor(c.wordIndex, gap);
    if (!p) {
      throw new Error(
        `line ${c.line}: [${c.text}] sits before "${comp[c.wordIndex].word.bare}" (${formatTimeHundredths(comp[c.wordIndex].time)}), a mid-clip word with no anchorable caret — move the cue a word over`,
      );
    }
    if (p.clipStart) {
      notes.push(`line ${c.line}: "${p.word.bare}" starts ${(comp[c.wordIndex].time - p.time).toFixed(3)} s into its clip — the gap opens at the clip's start (${formatTimeHundredths(p.time)})`);
    }
    const norm = normalizeWord(p.word.bare);
    let n = 0;
    for (let i = 0; i <= c.wordIndex; i++) {
      const q = pointFor(i, gap);
      if (q && normalizeWord(q.word.bare) === norm) n++;
    }
    return `word:${norm}#${n}`;
  };

  // Gaps: [space] cues and old-form leads on [music starts], with their cue order so a resolve
  // point can tell a space before it from the ring-out space after it.
  const gaps: { index: number; gap: number; k: number }[] = [];
  const starts = score.cues.filter((c) => c.kind === "start");
  /** A cue after the composition's last word: a [space] there opens nothing (no speech follows);
   *  the music just runs on past the end. */
  const trailing = (c: Cue): boolean => c.wordIndex >= comp.length;
  score.cues.forEach((c, k) => {
    if (c.kind === "space" && trailing(c)) {
      notes.push(`line ${c.line}: [${c.text}] is after the last word — no gap opened; music runs ~${c.gap} s past the last word`);
      return;
    }
    if (c.kind === "space") gaps.push({ index: c.wordIndex, gap: c.gap, k });
    if (c.kind === "start" && (c.gap !== undefined || c.alone)) gaps.push({ index: c.wordIndex, gap: c.gap ?? kit.leadGap, k });
  });
  const gapAt = (i: number): number => gaps.filter((g) => g.index === i).reduce((n, g) => n + g.gap, 0);
  const startIdx = new Set(starts.map((c) => c.wordIndex));
  if (startIdx.size < starts.length) throw new Error(`two [music starts] cues on one word`);
  /** End of the composition, for a [music stops] after the last word. */
  const last = comp[comp.length - 1];
  const compEnd = opts.compEnd ?? (last ? last.time + Math.max(0, last.word.endTime - last.word.startTime) : 0);

  const beds: { index: number; bed: BedSpec }[] = [];

  // Gap-only beds: [space] cues not on a bed's start word (those are its lead, folded into its
  // gapBefore). A space right after [music stops] is the ring-out; any other is a pause.
  const spaceIdx = [...new Set(gaps.filter((g) => !startIdx.has(g.index)).map((g) => g.index))];
  for (const i of spaceIdx) {
    const c = score.cues.find((x) => x.kind === "space" && x.wordIndex === i);
    if (c) beds.push({ index: i, bed: { at: wordSpec(c, true), gapBefore: r3(gapAt(i)), clips: [] } });
  }

  // Music beds: each start owns the cues up to the next start.
  const firstStart = score.cues.findIndex((c) => c.kind === "start");
  score.cues.forEach((c, k) => {
    if (c.kind !== "start" && c.kind !== "space" && c.kind !== "loop" && c.kind !== "builds" && c.kind !== "note" && (firstStart < 0 || k < firstStart)) {
      throw new Error(`line ${c.line}: [${c.text}] comes before any [music starts]`);
    }
  });
  starts.forEach((s, bi) => {
    const name = `bed${bi + 1}`;
    const k0 = score.cues.indexOf(s);
    const k1 = bi + 1 < starts.length ? score.cues.indexOf(starts[bi + 1]) : score.cues.length;
    const own = score.cues.slice(k0 + 1, k1);
    timeOf(s);
    const gap = gapAt(s.wordIndex);
    // A gap at a clip's late first word opens at the clip's start, so the music starts there.
    const sw = comp[s.wordIndex];
    const t0 = gap > 0 && !sw.point && sw.clipStartPoint ? sw.clipStartPoint.time : sw.time;
    /** Seconds from the music's start to word `idx` (or the composition's end, idx = length),
     *  counting the gaps that open before it: every gap at an earlier word, and the gaps at `idx`
     *  itself written before cue order `beforeK`. */
    const relAt = (idx: number, beforeK = Infinity): number => {
      let g = 0;
      for (const x of gaps) if (x.index >= s.wordIndex && (x.index < idx || (x.index === idx && (idx === s.wordIndex || x.k < beforeK)))) g += x.gap;
      return (idx >= comp.length ? compEnd : comp[idx].time) - t0 + g;
    };
    const rel = (c: Cue): number => {
      timeOf(c);
      return relAt(c.wordIndex);
    };
    const handOver = (T: number) => r3((kit.loopEntry + T) % kit.loopLength || kit.loopLength).toFixed(1);
    const segmentCheck = (at: number, what: string) => {
      if (at > kit.maxSegment + EPS) warnings.push(`${name}: ${at.toFixed(1)} s of music from its start to the ${what} (kit maxSegment ${kit.maxSegment} s) — the loop gets repetitive; end the bed earlier or split it`);
    };

    const endings = own.filter((c) => c.kind === "ending");
    if (endings.length > 1) throw new Error(`line ${endings[1].line}: a second [music ending starts] in the bed that starts at line ${s.line}`);
    const ending = endings[0];
    const stop = own.find((c) => c.kind === "stops" && (!ending || c.wordIndex >= ending.wordIndex));
    let clips: BedClipSpec[];
    let length: number;
    const where = `${name} (line ${s.line}, "${comp[s.wordIndex]?.word.bare}" ${formatTimeHundredths(t0)})`;
    const wordAt = (i: number) => (i >= comp.length ? "the end of the composition" : `"${comp[i].word.bare}"`);
    if (ending) {
      // Old form: the ending starts at its cue word.
      const target = rel(ending);
      const lay = endingLayout(kit, target, name);
      clips = lay.clips;
      length = lay.length;
      const off = lay.endingAt - target;
      notes.push(
        `${where}: gap ${gap.toFixed(2)} s; ending cue "${comp[ending.wordIndex].word.bare}" (line ${ending.line}) is ${target.toFixed(2)} s into the bed → ` +
          `opener ${kit.openerLength} s + ${lay.loopSeconds.toFixed(1)} s of loop (hand-over at loop ${handOver(lay.loopSeconds)} s); ending at ${lay.endingAt.toFixed(2)} s (${off >= 0 ? "+" : ""}${off.toFixed(2)} s), bed ${length.toFixed(2)} s`,
      );
      if (Math.abs(off) > kit.tolerance + EPS) warnings.push(`${name}: the ending starts ${Math.abs(off).toFixed(2)} s ${off > 0 ? "after" : "before"} its cue word (line ${ending.line})`);
      segmentCheck(lay.endingAt, "ending");
    } else if (stop) {
      // The music resolves at the stop: the ending's ring point lands on the word after the cue,
      // before any ring-out space written after the cue.
      const k = score.cues.indexOf(stop);
      const R = relAt(stop.wordIndex, k);
      if (!(R > 0)) throw new Error(`line ${stop.line}: [${stop.text}] is at the bed's start`);
      const ring = own.find((c): c is SpaceCue => c.kind === "space" && c.wordIndex === stop.wordIndex && score.cues.indexOf(c) > k);
      const shortest = endingLayout(kit, -Infinity, name);
      if (shortest.endingAt + kit.ringAt > R + kit.tolerance + EPS) {
        // Too short for any ending: a hard stop at the word, with a short fade.
        ({ clips, length } = stopLayout(kit, R, name));
        const msg = `${name}: ${R.toFixed(2)} s from the start to the stop at ${wordAt(stop.wordIndex)} (line ${stop.line}) is shorter than the shortest ending resolve (${(shortest.endingAt + kit.ringAt).toFixed(2)} s) — hard stop with a ${kit.stopFade} s fade`;
        if (ring) warnings.push(msg);
        else notes.push(`${where}: gap ${gap.toFixed(2)} s; ${msg.slice(name.length + 2)}`);
        segmentCheck(R, "stop");
      } else {
        const lay = endingLayout(kit, R - kit.ringAt, name);
        clips = lay.clips;
        length = lay.length;
        const resolve = lay.endingAt + kit.ringAt;
        const off = resolve - R;
        notes.push(
          `${where}: gap ${gap.toFixed(2)} s; the music resolves at ${wordAt(stop.wordIndex)} (line ${stop.line}), ${R.toFixed(2)} s into the bed → ` +
            `opener ${kit.openerLength} s + ${lay.loopSeconds.toFixed(1)} s of loop (hand-over at loop ${handOver(lay.loopSeconds)} s); ending at ${lay.endingAt.toFixed(2)} s, resolve at ${resolve.toFixed(2)} s (${off >= 0 ? "+" : ""}${off.toFixed(2)} s), bed ${length.toFixed(2)} s`,
        );
        if (Math.abs(off) > kit.tolerance + EPS) {
          warnings.push(
            `${name}: the music resolves ${Math.abs(off).toFixed(2)} s ${off > 0 ? "after" : "before"} its [music stops] at ${wordAt(stop.wordIndex)} (line ${stop.line}); ` +
              `the loop can hand over to the ending only every ${kit.riff} s (at loop ${kit.endingJoin} s mod ${kit.riff})` +
              ` — move the cue or change a gap to land within ${kit.tolerance} s`,
          );
        }
        if (ring && trailing(ring)) {
          notes.push(`${name}: the ending rings ${(lay.endingAt + kit.endingLength - R).toFixed(2)} s past the resolve at the end (the score asks ~${ring.gap} s, line ${ring.line}); nothing is stretched`);
        } else if (ring) {
          notes.push(`${name}: ring-out ${resolve.toFixed(2)}–${(lay.endingAt + kit.endingLength).toFixed(2)} s, ring-out space ${R.toFixed(2)}–${(R + ring.gap).toFixed(2)} s (line ${ring.line})`);
        }
        segmentCheck(lay.endingAt, "ending");
      }
    } else {
      throw new Error(`the bed that starts at line ${s.line} has no [music stops] before the next [music starts]`);
    }

    // Volume: lead until the first word after the lead-in, then under — unless the bed's first
    // volume cue is [music quieter] (the lead was meant to last until it).
    const vol: Cue[] = [...(s.level ? [{ ...s, kind: s.level }] : []), ...own.filter((c) => c.kind === "louder" || c.kind === "quieter")];
    const changes: { t: number; value: number }[] = [];
    if (vol[0]?.kind !== "quieter") changes.push({ t: gap, value: kit.levels.under });
    for (const c of vol) {
      const t = rel(c);
      if (t > length - EPS) {
        warnings.push(`${name}: [${c.text}] (line ${c.line}) is ${t.toFixed(2)} s into the bed, after its music ends (${length.toFixed(2)} s) — ignored`);
        continue;
      }
      changes.push({ t, value: c.kind === "louder" ? kit.levels.louder : kit.levels.under });
    }
    const keyframes = automation(kit.levels.lead, changes, kit.ramp);
    // No gap means no split, so a word without an anchorable caret can still start a bed by time.
    const at = gap > 0 || comp[s.wordIndex].point ? wordSpec(s, gap > 0) : Math.round(t0 * 1e6) / 1e6;
    beds.push({ index: s.wordIndex, bed: { at, ...(gap > 0 ? { gapBefore: r3(gap) } : {}), anchor: "bed", keyframes, clips } });
  });

  if (starts.length === 0 && spaceIdx.length === 0) throw new Error("the score has no [music starts] or [space] cues");
  beds.sort((a, b) => a.index - b.index);
  return { spec: { assets: { ...kit.assets }, beds: beds.map((b) => b.bed) }, notes, warnings };
}
