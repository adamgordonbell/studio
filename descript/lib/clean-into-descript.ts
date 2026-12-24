/**
 * clean-into-descript.ts — a corrected sequence transcript put back on the tracks
 * (`descript replace-sequence-transcript`; the model and its laws: docs/clean-into-descript.md).
 *
 *   liftCleanToSTT     file + the sequence's words  →  which words each word of the file is
 *   preflightGate      may this be written at all: no word without audio, none removed, not a rewrite
 *   transcriptEdits    the words that change, each with the track words it is made of
 *   replaceTranscript  all of it: the edits patched onto their own track words, the sequence rolled
 *                      up again, and every edit that did not come back as asked taken back
 *
 * A sequence word is a track word the roll-up chose (`PickedWord`), and an edit is of those track
 * words. Nothing here works out where a word is from its time, and no other word is written.
 */
import { advice, EPISODE, PROJECT } from "./command-line.js";
import type { SeqT } from "./clock-types.js";
import type { FormattedWord, ResolvedProject, ResolvedSequence } from "./types.js";
import type { TrackWord } from "./text-layer.js";
import type { Edit } from "./store/types.js";
import type { SeqRefId, TrackRefId } from "./id-types.js";
import { bareFromFormatted, normalizeWord } from "./text/formatted-word.js";
import { diffWords, type DiffHunk } from "./text/word-diff.js";
import { pickedWords, type PickedWord } from "./resolve-formatted-words.js";
import { isQuote, isUnlabelled, markdownToScript } from "./script.js";
import { patchRecordingEdit, recordedWordKey } from "./recording-words.js";
import { applyEdits } from "./store/apply-edits.js";
import { rebuildSequenceFromTracks } from "./store/sequence-alignment.js";
import { resolveProject, sequenceLabel } from "./doc-helpers.js";
import { rebuildsForTracks } from "./track-sequences.js";
import { formatTimeTenths } from "./utils.js";
import { getOrMake, must, mustGet, pushTo } from "./maps.js";

const EPS = 1e-6;

/** A token from cleaned markdown: display form + normalized key + trailing whitespace. */
interface CleanTok {
  formatted: string;
  norm: string;
  trailing: string; // carries the "\n" paragraph break
  /** The last word of a speaker's turn: what follows it says nothing of the word's own spacing. */
  endsTurn?: boolean;
}

/**
 * Tokenize cleaned markdown, PRESERVING trailing whitespace (so paragraph `\n` survives).
 * Standalone-punctuation tokens (normalize to empty, e.g. "..." / "+") fold into the
 * previous word's trailing rather than becoming their own word — mirrors pairTextWithAlignment.
 */
export function tokenizeWithTrailing(text: string): CleanTok[] {
  const out: CleanTok[] = [];
  const re = /(\S+)(\s*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const token = m[1];
    const ws = m[2] ?? "";
    const norm = normalizeWord(token);
    if (!norm) {
      if (out.length) out[out.length - 1].trailing += token + ws;
      continue;
    }
    out.push({ formatted: token, norm, trailing: ws });
  }
  return out;
}

/** A cleaned word with its time + the original word(s) it derives from. `W`: the words the lift ran
 *  on — `PickedWord` in the command (the lift reads their text and their own times, on whatever clock). */
export interface LiftedWord<W extends FormattedWord = FormattedWord> {
  word: W;
  sources: W[];
  kind: "equal" | "correction" | "merge" | "split" | "redistribute";
  /** `redistribute`: the whole run of words rewritten, of which `sources` is this word's share. */
  run?: W[];
  /** The file ends the speaker's turn after this word. */
  endsTurn?: boolean;
}

export interface LiftResult<W extends FormattedWord = FormattedWord> {
  lifted: LiftedWord<W>[];
  words: W[]; // = lifted.map(l => l.word)
  deletions: { sources: W[] }[]; // N:0 — words the file no longer has
  unsupported: { before: string[]; after: string[]; reason: string }[]; // 0:N — words nobody said
  // A word the file gives to another speaker is left with its own: the original stays in `words`.
  skipped: { sources: W[]; after: string[]; reason: string }[];
}

/** Strip leading/trailing SENTENCE punctuation (.,!?;:…"'()[]{}) — but NOT symbol punctuation
 *  that's part of the word like `++` / `#`. Lets us tell a pure case/punctuation respell
 *  (`store` → `Store,`) apart from one that added meaningful chars (`c` → `C++`). */
function coreForm(s: string): string {
  return s.replace(/^[.,!?;:…"'()[\]{}]+|[.,!?;:…"'()[\]{}]+$/g, "").toLowerCase();
}

/** An `equal` cell is normally a true no-op (only case/punct changed). But a bare-collision can
 *  make Myers anchor a MERGE head as equal: `bare("C++") === bare("C")`, so `c plus plus → C++`
 *  becomes equal[c↔C++] + a `plus plus` deletion. Detect that head — the cleaned display added
 *  meaningful (non-sentence) chars beyond its source — so the trailing deletion can fold into a
 *  merge instead of wrongly cutting that audio. */
function isBareCollisionMergeHead(cell: LiftedWord): boolean {
  return cell.kind === "equal" && cell.sources.length === 1 && coreForm(cell.word.formatted) !== coreForm(cell.sources[0].formatted);
}

/** Re-spell a word from a cleaned token. For an `equal` cell keep the STT bare (only
 *  punctuation/caps/paragraph changed); otherwise derive a fresh bare from the new spelling. */
function respell<W extends FormattedWord>(src: W, tok: CleanTok, keepBare: boolean): W {
  return { ...src, formatted: tok.formatted, trailing: tok.trailing, bare: keepBare ? src.bare : bareFromFormatted(tok.formatted) };
}

/** Merge N combined words into one cleaned word spanning their union. */
function mergeWords<W extends FormattedWord>(before: W[], tok: CleanTok): W {
  const first = before[0];
  const last = before[before.length - 1];
  return {
    ...first,
    bare: bareFromFormatted(tok.formatted),
    formatted: tok.formatted,
    trailing: tok.trailing,
    startTime: first.startTime,
    endTime: last.endTime,
  };
}

/** Split one combined word into N cleaned words, subdividing its span proportional to
 *  display length. */
function splitWord<W extends FormattedWord>(src: W, toks: CleanTok[]): W[] {
  const span = src.endTime - src.startTime;
  const lens = toks.map((t) => Math.max(1, t.formatted.length));
  const total = lens.reduce((s, x) => s + x, 0);
  let t = src.startTime;
  return toks.map((tok, i) => {
    const start = t;
    const end = i === toks.length - 1 ? src.endTime : t + span * (lens[i] / total);
    t = end;
    return {
      ...src,
      bare: bareFromFormatted(tok.formatted),
      formatted: tok.formatted,
      trailing: tok.trailing,
      startTime: start,
      endTime: end,
    };
  });
}

// ─── repairDegenerateTimings — the anti-packing pass ─────────────────────────

/** A word shorter than this is timing-suspect; a RUN of them is fabricated (real speech
 *  averages 2–4 words/sec — even clipped function words rarely dip under 60ms). */
export const DEGENERATE_WORD_SECONDS = 0.06;
/** Two adjacent clipped words happen in real speech; three or more packed together don't. */
export const DEGENERATE_RUN_MIN_WORDS = 3;
const NEIGHBOR_MARGIN = 0.02;
/** Cap on the re-spread: slow speech runs ~1.2 words/sec. A huge neighbor window (the speaker
 *  silent for a minute around the run) must NOT stretch 3 words across it — the words were
 *  spoken near their packed location, so the spread stays centered there. */
export const MAX_SPREAD_SECONDS_PER_WORD = 0.8;

export interface TimingRepair {
  index: number; // start index of the run in the word list
  count: number;
  text: string;
  before: [number, number]; // packed span
  after: [number, number]; // re-spread span
}

/** Time already claimed by ANOTHER speaker's words (same clock as the word list). */
export interface OccupiedInterval {
  start: number;
  end: number;
}

/**
 * Re-time DEGENERATE RUNS — ≥3 consecutive words each spanning <60ms, the signature of an
 * upstream STT packing. The words were really SPOKEN across the window between their well-timed
 * neighbors (crosstalk-slurred or gate-muted audio — the time still passed), so spread them across
 * that window proportional to display length instead of leaving 10-words-in-0.2s fictions that
 * poison every downstream gap computation. Words outside a run are untouched; a run whose
 * neighbor window is no roomier than its packed span is left alone.
 *
 * `occupied` — the OTHER speaker's word intervals (same clock). The combined-sequence model
 * holds ONE speaker per time slice (the roll-up's pick, lib/text/app-rollup.ts): spreading a
 * run onto the other speaker's words EVICTS those words from the combined alignment (observed: the
 * re-spread "and that's the time…" run swallowed the other speaker's whole question). So the
 * window never crosses an occupied interval, and a run whose packed span itself sits on
 * occupied time — a true-crosstalk packing, Descript's own representation of overlap — is
 * left exactly as it is.
 */
export function repairDegenerateTimings<W extends FormattedWord>(
  words: W[],
  occupied: OccupiedInterval[] = [],
): { words: W[]; repairs: TimingRepair[] } {
  const out = [...words];
  const repairs: TimingRepair[] = [];
  const isDegenerate = (w: FormattedWord) => w.endTime - w.startTime < DEGENERATE_WORD_SECONDS;
  const occ = [...occupied].sort((a, b) => a.start - b.start);
  const overlapsOccupied = (s: number, e: number) => occ.some((o) => o.end > s + EPS && o.start < e - EPS);
  /** Latest occupied end inside [from, to) — the wall winStart can't cross. */
  const occupiedWallLeft = (from: number, to: number) => {
    let wall = from;
    for (const o of occ) if (o.start < to - EPS && o.end > wall) wall = Math.min(o.end, to);
    return wall;
  };
  /** Earliest occupied start inside (from, to] — the wall winEnd can't cross. */
  const occupiedWallRight = (from: number, to: number) => {
    let wall = to;
    for (const o of occ) if (o.end > from + EPS && o.start < wall) wall = Math.max(o.start, from);
    return wall;
  };

  let i = 0;
  while (i < out.length) {
    if (!isDegenerate(out[i])) {
      i++;
      continue;
    }
    let j = i;
    while (j < out.length && isDegenerate(out[j])) j++;
    const run = out.slice(i, j);
    if (run.length >= DEGENERATE_RUN_MIN_WORDS) {
      const packedStart = Math.min(...run.map((w) => w.startTime));
      const packedEnd = Math.max(...run.map((w) => w.endTime));
      // A packed span sitting on the other speaker's time is TRUE CROSSTALK — the combined
      // model's representation of overlapping speech. Leave it alone.
      if (overlapsOccupied(packedStart, packedEnd)) {
        i = j;
        continue;
      }
      let winStart = i > 0 ? Math.min(out[i - 1].endTime + NEIGHBOR_MARGIN, packedStart) : packedStart;
      let winEnd = j < out.length ? Math.max(out[j].startTime - NEIGHBOR_MARGIN, packedEnd) : packedEnd;
      // Never spread across the other speaker's words.
      winStart = occupiedWallLeft(winStart, packedStart);
      winEnd = occupiedWallRight(packedEnd, winEnd);
      // Cap the spread at a plausible speaking span, centered on the packed location.
      const maxSpan = run.length * MAX_SPREAD_SECONDS_PER_WORD;
      if (winEnd - winStart > maxSpan) {
        const mid = (packedStart + packedEnd) / 2;
        winStart = Math.max(winStart, Math.min(mid - maxSpan / 2, winEnd - maxSpan));
        winEnd = winStart + maxSpan;
      }
      // Only repair when the (capped) window is actually roomier than the packed span.
      if (winEnd - winStart > packedEnd - packedStart + EPS) {
        const lens = run.map((w) => Math.max(1, w.formatted.length));
        const total = lens.reduce((s, x) => s + x, 0);
        let t = winStart;
        for (let k = 0; k < run.length; k++) {
          const end = k === run.length - 1 ? winEnd : t + (winEnd - winStart) * (lens[k] / total);
          out[i + k] = { ...run[k], startTime: t, endTime: end };
          t = end;
        }
        repairs.push({
          index: i,
          count: run.length,
          text: run.map((w) => w.formatted).join(" "),
          before: [packedStart, packedEnd],
          after: [winStart, winEnd],
        });
      }
    }
    i = j;
  }
  return { words: out, repairs };
}

// ─── the lift ────────────────────────────────────────────────────────────────

/** Between two turns of one speaker, where another speaks: on both sides of the diff, so that an edit stays in its turn. */
const TURN = null;
const TURN_TOKEN = "\u00b6";

/**
 * Two changes with only repeats between them are one: "Kevin, kevffinn" cleaned to "Kevffinn,
 * Kevffinn" reads as "Kevin" cut and a second "Kevffinn" said by nobody, and "on a piece" to "I a a
 * piece" as "on" corrected and an "a" said by nobody. An insert or a cut may move along the words it
 * repeats without changing what the diff says; where that makes a correction of the two, it does.
 */
function meet(hunks: DiffHunk[], a: readonly string[], b: readonly string[]): DiffHunk[] {
  // what moves: the words of an insert, or of a cut
  const moves = (x: DiffHunk) => (x.a0 === x.a1 ? [b, x.b0, x.b1] as const : x.b0 === x.b1 ? [a, x.a0, x.a1] as const : undefined);
  const out: DiffHunk[] = [];
  for (let h of hunks) {
    for (let p = out.at(-1); p; p = out.at(-1)) { // the two made one may meet the one before
      const gap = h.a0 - p.a1, first = moves(p), second = moves(h);
      let on = 0, back = 0;
      if (first) for (const [ws, from, to] = first; on < gap && ws[from + on] === ws[to + on];) on++;
      if (second) for (const [ws, from, to] = second; on + back < gap && ws[from - 1 - back] === ws[to - 1 - back];) back++;
      if (on + back < gap) break;
      out.pop();
      h = { a0: p.a0 + on, a1: h.a1 - back, b0: p.b0 + on, b1: h.b1 - back };
    }
    out.push(h);
  }
  return out;
}

type Stream<W> = (W | typeof TURN)[];

/** The words of a stretch, turn by turn. */
function turnsOf<W>(stretch: Stream<W>): W[][] {
  const out: W[][] = [[]];
  for (const w of stretch) if (w === TURN) out.push([]); else must(out.at(-1), "turn").push(w);
  return out;
}

/** One speaker's words (or everybody's, in a file with no labels) against the file's. */
function liftStream<W extends FormattedWord>(before: Stream<W>, after: Stream<CleanTok>): Pick<LiftResult<W>, "lifted" | "deletions" | "unsupported"> {
  const a = before.map((w) => (w ? normalizeWord(w.bare) : TURN_TOKEN));
  const b = after.map((t) => (t ? t.norm : TURN_TOKEN));
  const lifted: LiftedWord<W>[] = [];
  const deletions: LiftResult<W>["deletions"] = [];
  const unsupported: LiftResult<W>["unsupported"] = [];
  const put = (kind: LiftedWord["kind"], sources: W[], word: W, tok: CleanTok, run?: W[]) =>
    lifted.push({ kind, sources, word, ...(run && { run }), ...(tok.endsTurn && { endsTurn: true }) });

  const change = (from: W[], to: CleanTok[], beside: boolean) => {
    if (from.length === 0) {
      if (to.length > 0) unsupported.push({ before: [], after: to.map((t) => t.formatted), reason: "insert (no audio)" });
    } else if (to.length === 0) {
      // the tail of a merge whose head reads as equal (`c plus plus → C++`), or words cut
      const prev = lifted[lifted.length - 1];
      if (beside && prev && isBareCollisionMergeHead(prev)) {
        const sources = [...prev.sources, ...from];
        lifted[lifted.length - 1] = { ...prev, kind: "merge", sources, word: { ...prev.word, bare: bareFromFormatted(prev.word.formatted), endTime: from[from.length - 1].endTime } };
      } else deletions.push({ sources: from });
    } else if (from.length === to.length) {
      from.forEach((w, i) => put("correction", [w], respell(w, to[i], false), to[i]));
    } else if (to.length === 1) {
      put("merge", from, mergeWords(from, to[0]), to[0]);
    } else if (from.length === 1) {
      splitWord(from[0], to).forEach((w, i) => put("split", from, w, to[i]));
    } else {
      // N:M: shared out in order, so that every new word stays inside words that were said
      const n = Math.min(from.length, to.length);
      const share = <T>(xs: T[], i: number) => xs.slice(Math.ceil((i * xs.length) / n), Math.ceil(((i + 1) * xs.length) / n));
      for (let i = 0; i < n; i++) {
        const own = share(from, i), toks = share(to, i);
        const words = toks.length === 1 ? [mergeWords(own, toks[0])] : splitWord(own[0], toks);
        words.forEach((w, k) => put("redistribute", own, w, toks[k], from));
      }
    }
  };

  let i = 0, j = 0;
  const same = (to: number) => {
    for (; i < to; i++, j++) {
      const w = before[i], tok = after[j];
      if (w && tok) put("equal", [w], respell(w, tok, true), tok);
    }
  };
  for (const h of meet(must(diffWords(a, b), "diff"), a, b)) {
    same(h.a0);
    const from = turnsOf(before.slice(h.a0, h.a1)), to = turnsOf(after.slice(h.b0, h.b1));
    if (from.length === to.length) from.forEach((ws, k) => change(ws, to[k], k === 0 && !!before[h.a0 - 1]));
    else { // a turn is gone or new: which of them the words belong to, nothing says
      change(from.flat(), [], false);
      change([], to.flat(), false);
    }
    [i, j] = [h.a1, h.b1];
  }
  same(before.length);
  return { lifted, deletions, unsupported };
}

/** Case-insensitive speaker key so a `> Host:` label matches a word's `speakerId`. */
const spkKey = (s?: string) => (s ?? "").trim().toLowerCase();

/** Each speaker's words, with a mark between two of their turns. */
function streams<T, X>(items: Iterable<T>, speakerOf: (x: T) => string, wordsOf: (x: T) => X[]): Map<string, Stream<X>> {
  const out = new Map<string, Stream<X>>();
  let talking: string | undefined;
  for (const x of items) {
    const words = wordsOf(x), k = speakerOf(x);
    if (words.length === 0) continue;
    const mine = getOrMake(out, k, (): Stream<X> => []);
    if (k !== talking && mine.length > 0) mine.push(TURN);
    mine.push(...words);
    talking = k;
  }
  return out;
}

/**
 * THE LIFT. Which of the sequence's words (`combined`) each word of the cleaned markdown is.
 *
 * With `> speaker:` labels (what `dump --sequence` writes) each speaker is compared on their own, turn by turn: a
 * repeated word can only pair inside its own speaker, and words that moved to another speaker are
 * `skipped`, the originals kept. Without labels the whole text is one stream.
 */
export function liftCleanToSTT<W extends FormattedWord>(
  combined: W[],
  cleanedMd: string,
  opts: { resolveSpeaker?: (label: string) => string | undefined } = {},
): LiftResult<W> {
  const segments = markdownToScript(cleanedMd).segments;
  if (!segments.some(isQuote)) {
    const r = liftStream(combined, tokenizeWithTrailing(cleanedMd));
    return { ...r, words: r.lifted.map((l) => l.word), skipped: [] };
  }

  // a label is a display name, or the id itself
  const toId = (label: string) => opts.resolveSpeaker?.(label) ?? label;
  // the dump writes words with no speaker as paragraphs with no label; where there are none, such a paragraph is a note
  const unlabelled = combined.some((w) => !w.speaker?.speakerId);
  const speech = segments.filter((s) => isQuote(s) || (unlabelled && isUnlabelled(s)));
  const said = streams(combined, (w) => spkKey(w.speaker?.speakerId), (w) => [w]);
  const written = streams(speech, (seg) => (seg.speaker ? spkKey(toId(seg.speaker)) : ""), (seg) => tokenizeWithTrailing(seg.text + "\n"));
  for (const toks of written.values()) toks.forEach((t, i) => { if (t && !toks[i + 1]) t.endsTurn = true; });
  const byWho = new Map([...new Set([...said.keys(), ...written.keys()])].map((k) => [k, liftStream(said.get(k) ?? [], written.get(k) ?? [])] as const));

  const lifted: LiftedWord<W>[] = [];
  const unsupported: LiftResult<W>["unsupported"] = [];
  const skipped: LiftResult<W>["skipped"] = [];
  // An insert whose words another speaker lost is those words re-attributed: they stay where their audio is.
  const norm = (ws: string[]) => ws.map(normalizeWord).filter(Boolean).join(" ");
  const cuts = [...byWho].flatMap(([from, r]) => r.deletions.map((d) => ({ from, sources: d.sources, text: norm(d.sources.map((s) => s.bare)), moved: false })));
  for (const [k, r] of byWho) {
    for (const ins of r.unsupported) {
      const cut = cuts.find((d) => !d.moved && d.from !== k && d.text === norm(ins.after));
      if (!cut) {
        unsupported.push(ins);
        continue;
      }
      cut.moved = true;
      skipped.push({ sources: cut.sources, after: ins.after, reason: `cross-speaker move (${cut.from} → ${k})` });
      for (const w of cut.sources) lifted.push({ kind: "equal", sources: [w], word: w });
    }
    lifted.push(...r.lifted);
  }
  const place = new Map(combined.map((w, i) => [w, i]));
  lifted.sort((x, y) => mustGet(place, x.sources[0], "word") - mustGet(place, y.sources[0], "word"));
  return { lifted, words: lifted.map((l) => l.word), deletions: cuts.filter((d) => !d.moved).map((d) => ({ sources: d.sources })), unsupported, skipped };
}

// ─── preflightGate — may the file be written at all ──────────────────────────

export interface GateVerdict {
  ok: boolean;
  errors: string[]; // hard rejects — do NOT write
  warnings: string[]; // soft flags — surface, but proceed
  stats: { equal: number; correction: number; merge: number; split: number; redistribute: number; deletions: number; inserts: number; anchorRatio: number };
}

export interface GateOptions<W extends FormattedWord = FormattedWord> {
  /** Reject when the fraction of `equal` (anchored) cells falls below this — a low-anchor transform
   *  is a *rewrite*, not a clean: with little in common the diff's pairs are guesses. Real cleans
   *  sit ~99% anchored. Default 0.5. */
  minAnchorRatio?: number;
  /** When a word is said, for the messages (its own time by default). */
  at?: (w: W) => number;
}

const DEFAULT_MIN_ANCHOR_RATIO = 0.5;
/** Below this many aligned cells the anchor-ratio floor is skipped — too small to judge. */
const MIN_CELLS_FOR_ANCHOR_CHECK = 30;

/**
 * The transcript says what the audio says: a word nobody said cannot be added, and one that was
 * said cannot be left out (the audio would still play it). Either refuses the file, as does a
 * text with so little in common that it is no version of this one.
 */
export function preflightGate<W extends FormattedWord>(lift: LiftResult<W>, opts: GateOptions<W> = {}): GateVerdict {
  const by = (k: LiftedWord["kind"]) => lift.lifted.filter((l) => l.kind === k).length;
  const equal = by("equal");
  const total = lift.lifted.length; // equal + correction + merge + split + redistribute
  const anchorRatio = total > 0 ? equal / total : 1;
  const stats = {
    equal, correction: by("correction"), merge: by("merge"), split: by("split"),
    redistribute: by("redistribute"), deletions: lift.deletions.length, inserts: lift.unsupported.length,
    anchorRatio,
  };
  const errors: string[] = [];
  const warnings: string[] = [];
  const at = opts.at ?? ((w: W) => w.startTime);

  if (lift.unsupported.length > 0) {
    const sample = lift.unsupported.slice(0, 5).map((u) => `"${u.after.slice(0, 12).join(" ")}${u.after.length > 12 ? " …" : ""}" (${u.reason})`).join("; ");
    errors.push(
      `${lift.unsupported.length} unsupported cell(s): a cleaned word has no audio to anchor to (0:N insert). ` +
        `The lift only re-anchors words already spoken. First: ${sample}`,
    );
  }

  if (lift.deletions.length > 0) {
    const gone = lift.deletions.map((d) => `"${d.sources.map((w) => w.formatted).join(" ")}" at ${formatTimeTenths(at(d.sources[0]))}`);
    errors.push(
      `${lift.deletions.length} place(s) where the file leaves out words the audio says: ${gone.join("; ")}. ` +
        `A transcript is corrected here, never cut: put the words back in the file, and cut them from the composition (${advice("apply", EPISODE)}, or the editor).`,
    );
  }

  const minAnchor = opts.minAnchorRatio ?? DEFAULT_MIN_ANCHOR_RATIO;
  if (total >= MIN_CELLS_FOR_ANCHOR_CHECK && anchorRatio < minAnchor) {
    errors.push(
      `only ${(anchorRatio * 100).toFixed(1)}% of ${total} cells are anchored (equal), below the ` +
        `${(minAnchor * 100).toFixed(0)}% floor: this looks like a rewrite, not a clean. ` +
        `A clean corrects words between long unchanged runs — re-check the input.`,
    );
  }

  if (stats.redistribute > 0) {
    warnings.push(
      `${stats.redistribute} redistribute cell(s): a run of words was rewritten as a different number of words, ` +
        `shared out over the originals in order. On a real clean this should be 0 — inspect the rewrite.`,
    );
  }
  return { ok: errors.length === 0, errors, warnings, stats };
}

// ─── the patch ───────────────────────────────────────────────────────────────

/** Track words said another way: `words` take the place of exactly `sources`. */
export interface TranscriptEdit {
  sources: PickedWord[];
  words: PickedWord[];
}

/** Spacing as an edit of it: a paragraph break or none, and punctuation standing alone. */
const spacing = (trailing: string) => (trailing.includes("\n") ? "\n" : "") + trailing.replace(/\s+/g, "");

/**
 * What the lift changes, in the order said, and for each lifted word the edit it is of. A word is
 * changed by its spelling, or by its spacing inside a turn: the break after a turn's last word is
 * the roll-up's, so the track keeps the spacing it has there.
 */
export function transcriptEdits(lift: LiftResult<PickedWord>, picked: readonly PickedWord[]): { edits: TranscriptEdit[]; of: Map<LiftedWord<PickedWord>, TranscriptEdit> } {
  const next = new Map(picked.map((w, i) => [w, picked[i + 1] as PickedWord | undefined]));
  const edits = new Map<PickedWord[], TranscriptEdit>();
  const of = new Map<LiftedWord<PickedWord>, TranscriptEdit>();
  for (const l of lift.lifted) {
    const last = l.sources[l.sources.length - 1];
    if (l.word === last) continue; // kept as it was
    const turnEnds = l.endsTurn || next.get(last)?.origin.track !== last.origin.track;
    const respaced = !turnEnds && spacing(l.word.trailing) !== spacing(last.trailing);
    if (l.kind === "equal" && l.word.formatted === last.formatted && !respaced) continue;
    // the pieces of a split before its last are spaced by the file, whatever follows the whole
    const inside = l.kind !== "equal" && l.word.endTime !== last.endTime;
    const word = respaced || inside ? { ...l.word } : { ...l.word, trailing: last.own.trailing || " " };
    // words merged over a cut in the track: the new one is where the first clip says it, for no clip plays both sides
    if (l.kind !== "split" && l.word.startTime === l.sources[0].startTime && l.word.endTime === last.endTime) {
      word.endTime = l.sources.reduce((end, s) => (s.clip === l.sources[0].clip ? s.endTime : end), word.endTime);
    }
    const run = l.run ?? l.sources;
    const edit = getOrMake(edits, run, () => ({ sources: run, words: [] }));
    edit.words.push(word);
    of.set(l, edit);
  }
  return { edits: [...edits.values()], of };
}

/** The edits as the store takes them: per recording, exactly the sources replaced, every other word the one it was. */
export function patchTracks(seq: ResolvedSequence, edits: readonly TranscriptEdit[]): Edit[] {
  const patches = new Map<TrackRefId, Map<string, TrackWord[]>>();
  for (const { sources, words } of edits) {
    const patch = getOrMake(patches, seq.tracks[sources[0].origin.track].mediaRef.id, () => new Map<string, TrackWord[]>());
    for (const s of sources) patch.set(recordedWordKey(s.own), []);
    pushTo(patch, recordedWordKey(sources[0].own), ...words.map(({ origin: _o, own, at: _t, clip: _c, ...w }): TrackWord => ({ ...w, speaker: own.speaker })));
  }
  return [...patches].map(([id, patch]) => patchRecordingEdit(must(seq.tracks.find((t) => t.mediaRef.id === id), "track"), patch));
}

// ─── the whole of it ─────────────────────────────────────────────────────────

/** An edit that is not in the text the roll-up gave back. */
export interface Miss {
  edit: TranscriptEdit;
  at: SeqT;
  why: string;
}

/** What becomes of an edit that does not come back as asked: it alone is undone, or it is saved and named. */
export type MissPolicy = "take-back" | "save-and-say";

export interface Replaced {
  /** What the file was compared with. */
  before: ResolvedProject;
  lift: LiftResult<PickedWord>;
  gate: GateVerdict;
  /** The edits made, and what they made of the project: `before` itself when there are none. */
  made: TranscriptEdit[];
  edits: Edit[];
  after: ResolvedProject;
  misses: Miss[];
}

/** A word of the text: the track that says it (none: it is on no track), and the edit it is of. */
interface Asked { track?: number; who?: string; text: string; edit?: TranscriptEdit }

const askedOf = (w: PickedWord, edit?: TranscriptEdit): Asked => ({ track: w.origin.track, who: w.own.speaker?.speakerId, text: w.formatted, edit });

/** The text the sequence should have, once `edits` are made and no others. */
function askedFor(lift: LiftResult<PickedWord>, picked: readonly PickedWord[], of: Map<LiftedWord<PickedWord>, TranscriptEdit>, edits: ReadonlySet<TranscriptEdit>): Asked[] {
  const put = new Map<PickedWord, Asked[]>();
  for (const l of lift.lifted) {
    const edit = of.get(l);
    if (!edit || !edits.has(edit)) continue;
    for (const s of l.sources) getOrMake(put, s, () => []);
    pushTo(put, l.sources[0], askedOf(l.word, edit));
  }
  return picked.flatMap((w) => put.get(w) ?? [askedOf(w)]);
}

/** Every edit the rolled-up text does not have as asked, and why. `sure`: it is the only one it can be. */
function missesIn(asked: Asked[], seq: ResolvedSequence, nameOf: (speakerId: string) => string): (Miss & { sure: boolean })[] {
  const { picked, strays } = pickedWords(seq);
  const got = [...picked.map((w) => ({ at: w.at, word: askedOf(w) })), ...strays.map((w) => ({ at: w.startTime, word: { text: w.formatted } }))]
    .sort((x, y) => x.at - y.at).map((x): Asked => x.word);
  const placeOf = (track: number, w: FormattedWord) => `${track}|${w.bare}|${w.startTime}`; // not its end: the store shortens a word of over two seconds
  const played = new Set(seq.tracks.flatMap((t, i) => t.formattedWords.map((w) => placeOf(i, w))));
  const key = (w: Asked) => `${w.track}|${w.text}`;
  const out = new Map<TranscriptEdit, Miss & { sure: boolean }>();
  const say = (ws: Asked[]) => ws.map((w) => `"${w.text}"${w.who ? ` (${nameOf(w.who)})` : ""}`).join(", ");
  for (const h of must(diffWords(asked.map(key), got.map(key)), "diff")) {
    const lost = asked.slice(h.a0, h.a1), extra = got.slice(h.b0, h.b1);
    const touched = new Set(lost.flatMap((w) => w.edit ?? [])), named = touched.size === 1;
    // only another speaker's words came up: the edits nearest by are blamed, and tried again without the rest
    for (let d = 0; touched.size === 0 && d <= asked.length; d++) {
      for (const w of [asked[h.a0 - 1 - d], asked[h.a1 + d]]) if (w?.edit) touched.add(w.edit);
    }
    const why = [lost.length ? `the merge of the tracks leaves out ${say(lost)}` : "", extra.length ? `${lost.length ? "and " : "the merge of the tracks "}brings up ${say(extra)}` : ""].filter(Boolean).join(" ");
    for (const edit of touched) {
      const unheard = edit.words.filter((w) => !played.has(placeOf(w.origin.track, w)));
      const reason = unheard.length ? `no clip plays ${unheard.map((w) => `"${w.formatted}"`).join(", ")}: a cut or a silence goes through it` : why;
      if (!out.has(edit)) out.set(edit, { edit, at: edit.sources[0].at, why: reason, sure: named });
    }
  }
  return [...out.values()];
}

/**
 * Put the corrected transcript `cleaned` (markdown as `dump --sequence` writes it) on the sequence's
 * tracks. Pure: `project` is only read. Nothing is made when the gate says no.
 *
 * The merge of the tracks is made again from what the words now are, so an edit can change which
 * speaker's word it keeps where two talk at once: a word that becomes a hesitation gives way to
 * the one under it, a merged word covers what stood between its parts. No document holds the merge's
 * choices, so they cannot be kept against it; `onMiss` says what happens to such an edit.
 */
export function replaceTranscript(
  project: ResolvedProject, sequence: SeqRefId, cleaned: string,
  { onMiss = "take-back", minAnchorRatio }: { onMiss?: MissPolicy; minAnchorRatio?: number } = {},
): Replaced {
  const seqIn = (p: ResolvedProject) => must(p.sequences.find((s) => s.mediaRef.id === sequence), "sequence");
  let before = project;
  if (seqIn(project).wordsAreDerived) { // no stored text to compare with: it has to be made first
    const copy = resolveProject(structuredClone(project.doc));
    rebuildSequenceFromTracks(copy, seqIn(copy));
    before = resolveProject(copy.doc);
  }
  const seq = seqIn(before);
  const { picked, strays } = pickedWords(seq);
  const names = new Map([...before.voiceMap.byId].map(([id, name]) => [spkKey(name), id]));
  const lift = liftCleanToSTT(picked, cleaned, { resolveSpeaker: (label) => names.get(spkKey(label)) });
  const gate = preflightGate(lift, { minAnchorRatio, at: (w) => w.at });
  if (strays.length > 0) {
    const eg = strays.slice(0, 3).map((w) => `"${w.formatted}" at ${formatTimeTenths(w.startTime)}`).join(", ");
    gate.errors = [`${strays.length} word(s) of the stored text of "${sequenceLabel(seq)}" are on no track (${eg}): run ${advice("edit", "reset-sequence-words", { more: [PROJECT] })}, then dump and clean again`];
    gate.ok = false;
  }
  const none = { before, lift, gate, made: [], edits: [], after: before, misses: [] };
  if (!gate.ok) return none;

  const { edits: all, of } = transcriptEdits(lift, picked);
  const misses: Miss[] = [];
  let made = all.filter((edit) => {
    if (edit.sources.every((s) => s.origin.track === edit.sources[0].origin.track)) return true;
    misses.push({ edit, at: edit.sources[0].at, why: "its words are on two speakers' tracks" });
    return false;
  });
  const tryOut = (edits: TranscriptEdit[]) => {
    if (edits.length === 0) return { store: [], after: before, missed: [] };
    const patches = patchTracks(seq, edits);
    const refs = new Set(patches.flatMap((e) => (e.type === "setTrackWords" ? [e.trackMediaRefId] : [])));
    const store = [...patches, ...rebuildsForTracks(before, refs)];
    const after = applyEdits(before, store);
    return { store, after, missed: missesIn(askedFor(lift, picked, of, new Set(edits)), seqIn(after), (id) => before.voiceMap.byId.get(id) ?? id) };
  };

  let tried = tryOut(made);
  if (onMiss === "save-and-say") misses.push(...tried.missed);
  else {
    const doubtful: Miss[] = [];
    while (tried.missed.length > 0) {
      for (const { sure, ...miss } of tried.missed) (sure ? misses : doubtful).push(miss);
      const back = new Set(tried.missed.map((m) => m.edit));
      made = made.filter((e) => !back.has(e));
      tried = tryOut(made);
    }
    for (const miss of doubtful) { // blamed along with another: the one at fault stays out, the others go in
      const again = tryOut([...made, miss.edit]);
      if (again.missed.length > 0) misses.push(miss);
      else [made, tried] = [[...made, miss.edit], again];
    }
  }
  if (made.length === 0) return { ...none, misses };
  return { before, lift, gate, made, edits: tried.store, after: tried.after, misses: misses.sort((x, y) => x.at - y.at) };
}
