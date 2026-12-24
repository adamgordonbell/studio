/**
 * lib/episode/sync-text.ts — carry a change in a sequence's text into the episode's files.
 *
 * A sequence edit that moves audio (a crosstalk spread, a redact) changes a few words of the
 * sequence's combined text: words that were under the other speaker appear, a turn is
 * reordered. The transcript file and every draft cut from it are then out of date at exactly
 * those places. This patches them there and nowhere else:
 *
 *   transcript   the lines the change touches are swapped for the sequence's own lines (as
 *                `descript dump --sequence` writes them). Every other line, heading and blank
 *                line stays byte for byte. A paragraph break added or removed with no word
 *                changed beside it is a change too (`breaks`): the transcript takes the
 *                sequence's paragraphing exactly.
 *   draft        each kept piece covers a stretch of the transcript. A piece the change does
 *                not touch is left byte for byte. A piece it touches is re-cut over the same
 *                stretch of the new text: it takes the new words, and where the stretch now
 *                crosses a line (a speaker change, or a new paragraph break inside one turn)
 *                it becomes several lines. New text is copied from the transcript, so it is a
 *                legal cut by construction. A removed break needs nothing: a piece inside one
 *                old line is still inside one new line.
 *
 * Pure text in, text out: no project, no audio. The audio edit knows nothing of these files;
 * all that connects the two is the sequence's text.
 *
 * Words that left the sequence (a mute, a removed continuer) leave the draft too: from inside
 * a piece, or the whole piece, or the whole line when nothing of it is left (`gone` lists
 * those). The draft cannot keep what the sequence no longer plays.
 *
 * Both files are read the way the build reads a draft (`draftModel`); which of its lines are tape,
 * and whose, is lib/episode/sources.ts's (`LineReader`). A tape line's
 * words are its kept pieces' words, so a `~~struck~~` trim, a comment and a `{@t}` anchor are not
 * words, and a tape line inside a comment is not tape. A draft line that changes is rewritten in
 * place (`spliceLine`): only its pieces' text changes, and its label, leading `...`, trims,
 * comments and anchor stay byte for byte.
 *
 * What it does not decide. Words that appear exactly at the edge of a kept piece (just before
 * its first word or after its last) are not taken into the piece: whether the cut should grow
 * is the editor's call. They are listed in the report (`edges`). A piece that cannot be placed
 * in the old transcript is left alone and listed when a change is near it (`unplaced`).
 */

import { diffWords, type DiffHunk } from "../text/word-diff.js";
import { choosePlaces } from "../build/choose-places.js";
import { draftModel, type DraftModelLine, type Range } from "../build/draft-model.js";
import { LABELLED, labelledLines, type LineReader, type Reading } from "./sources.js";
import { UNLABELLED } from "../script.js";
import { wordKey } from "../word-key.js";
import { mustGet, pushTo } from "../maps.js";

const NEAR = 60; // words: how far from a change a piece it moved is looked for
/** s — a word of a transcript, which has no times. */
const WORD_SECONDS = 0.4;

export interface Tok {
  /** index into the file's lines */
  line: number;
  /** the stretch one kept piece can run through: a line (a turn), or all of a file that one voice
   *  says, whose paragraphs are only where the transcriber broke it */
  turn: number;
  /** the chunk's place in the line */
  c0: number;
  c1: number;
  norm: string;
  spk: string;
}
export interface Parsed {
  lines: string[];
  toks: Tok[];
  /** per line: [first token, one past last) — absent for a line with no spoken words */
  span: Map<number, [number, number]>;
  /** the same, per turn */
  turns: Map<number, [number, number]>;
  /** per tape line (index into `lines`): the label a draft's line of it has, then one space (`> Sam: `);
   *  "" for the unlabelled speaker's */
  labels: Map<number, string>;
}


/** Offsets of the start of each line. */
function lineStarts(markdown: string): number[] {
  const out = [0];
  for (let i = 0; i < markdown.length; i++) if (markdown[i] === "\n") out.push(i + 1);
  return out;
}

/** The line an offset is on (index into `lineStarts`). */
function lineAt(starts: number[], offset: number): number {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** The markdown with each comment blanked out (same length, line breaks kept), so the words
 *  of a piece can be read off its range without the words of a comment inside it. */
const blankComments = (markdown: string) => markdown.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, " "));

/** The tape lines of a file, each with who says it. */
const tapeLines = (markdown: string, read: LineReader): { l: DraftModelLine; spk: string }[] =>
  draftModel(markdown).lines.flatMap((l) => {
    const spk = read(l);
    return spk === undefined ? [] : [{ l, spk }];
  });

/** A line's label as a new line is written with it: `> Sam: `, or nothing on a bare line. */
const labelOf = (l: DraftModelLine): string => (l.label ? `${l.label.text} ` : "");

/** A tape file (a source's transcript, the sequence's text) as words: every kept piece's words, in order. */
export function parse(markdown: string, { who, voice }: Reading = LABELLED): Parsed {
  const lines = markdown.split("\n");
  const starts = lineStarts(markdown);
  const blank = blankComments(markdown);
  const toks: Tok[] = [];
  const span = new Map<number, [number, number]>();
  const labels = new Map<number, string>();
  for (const { l, spk } of tapeLines(markdown, who)) {
    for (let i = l.first - 1; i < l.last; i++) labels.set(i, voice?.label ?? labelOf(l));
    for (const p of l.pieces) {
      // a word is a run between white space and dashes, as wordKeys splits
      for (const m of blank.slice(p.range.start, p.range.end).matchAll(/[^\s\-–—]+/g)) {
        const norm = wordKey(m[0]);
        if (!norm) continue;
        const at = p.range.start + m.index;
        const line = lineAt(starts, at);
        toks.push({ line, turn: voice ? 0 : line, c0: at - starts[line], c1: at - starts[line] + m[0].length, norm, spk });
      }
    }
  }
  const turns = new Map<number, [number, number]>();
  toks.forEach((t, i) => {
    for (const [of, at] of [[span, t.line], [turns, t.turn]] as const) {
      const s = of.get(at);
      if (s) s[1] = i + 1;
      else of.set(at, [i, i + 1]);
    }
  });
  return { lines, toks, span, turns, labels };
}

/** The text of tokens a..z (inclusive, of one turn) as the file has it, a paragraph break as a space. */
export function textOf({ lines, toks }: Pick<Parsed, "lines" | "toks">, a: number, z: number): string {
  const out: string[] = [];
  for (let s = a; s <= z; ) {
    let e = s;
    while (e < z && toks[e + 1].line === toks[s].line) e++;
    out.push(lines[toks[s].line].slice(toks[s].c0, toks[e].c1));
    s = e + 1;
  }
  return out.join(" ");
}

const key = (t: Tok) => `${t.spk}|${t.norm}`;

export interface TranscriptChange {
  /** 1-based line numbers in the old transcript; `to` < `from` when lines are only added */
  from: number;
  to: number;
  before: string[];
  after: string[];
}
export interface DraftChange {
  /** 1-based line in the old draft */
  line: number;
  before: string;
  after: string[];
}
export interface DraftNote {
  line: number;
  piece: string;
  note: string;
}
export interface SyncResult {
  transcript: string;
  /** undefined when no draft was given */
  draft?: string;
  /** word-level differences between the old transcript and the sequence */
  differences: number;
  /** paragraph breaks the two differ in, between words both have (a break added or removed
   *  with no word changed beside it). Not counted in `differences`, which is words only. */
  breaks: number;
  transcriptChanges: TranscriptChange[];
  draftChanges: DraftChange[];
  /** words that appeared at the very edge of a kept piece: not taken in, the editor decides */
  edges: DraftNote[];
  /** pieces that could not be placed in the old transcript and sit near a change */
  unplaced: DraftNote[];
  /** pieces taken out of the draft because their words left the sequence (a mute, a removed continuer) */
  gone: DraftNote[];
}

type Span = { a0: number; a1: number; b0: number; b1: number };

/** Where an old word boundary now is. `i` is a boundary (0 = before the first word); hunks are
 *  sorted and do not overlap. Words added exactly at the boundary fall outside a piece: after
 *  them for a piece's start, before them for its end (the editor decides whether the cut grows).
 *  `inner` answers for a boundary strictly inside a replaced stretch. */
function boundary(hunks: Span[], i: number, side: "start" | "end", inner: (h: Span, i: number) => number): number {
  let d = 0;
  for (const h of hunks) {
    if (h.a0 === h.a1) {
      if (h.a0 < i || (h.a0 === i && side === "start")) d += h.b1 - h.b0;
      else break;
    } else if (h.a1 <= i) d += h.b1 - h.b0 - (h.a1 - h.a0);
    else if (h.a0 >= i) break;
    else return inner(h, i);
  }
  return i + d;
}

/**
 * Old boundary → new boundary, for placing a draft piece in the new text.
 *
 * `hunks` here are a diff of the WORDS ALONE, speaker left out. The diff that patches the
 * transcript compares speaker and word together, and that one is wrong for this job: when a
 * line is relabelled to the other speaker, every word of it "changes", the whole line becomes
 * one replaced stretch (or a deletion here and an insertion there, once the relabelled line
 * merges with its neighbours), and a piece inside it has nowhere of its own to go. It then
 * took the whole stretch (undoing the cut, once per piece in it) or was reported gone. The
 * words did not move; only their label did. Aligned on the words, the piece keeps its place
 * and picks up the new label from the text it now sits in.
 *
 * An edge can still land inside a stretch whose words really changed (a correction beside a
 * ` ... ` join covers the word on each side of the cut). There is nothing to align on there,
 * and the edge keeps its proportional place: half-way through three old words is half-way
 * through the new ones.
 */
function mapper(hunks: Span[]) {
  const proportional = (s: Span, j: number) => s.b0 + Math.round(((j - s.a0) * (s.b1 - s.b0)) / (s.a1 - s.a0));
  return {
    /** where a piece starting at old boundary i now starts */
    start: (i: number) => boundary(hunks, i, "start", proportional),
    /** where a piece ending at old boundary i now ends */
    end: (i: number) => boundary(hunks, i, "end", proportional),
  };
}

/** One kept piece of a draft line, as the build reads it (between two ` ... ` joins or trims). */
export interface Piece {
  /** index into the draft's lines (the first line of its draft line) */
  line: number;
  /** its index among its line's pieces */
  k: number;
  text: string;
  spk: string;
  norms: string[];
  /** where its words are in the draft, one range per norm */
  ranges: Range[];
  /** its first word's index in the transcript's tokens; undefined when it cannot be placed */
  at?: number;
}
export interface DraftLine {
  /** the label as written, then one space (`> Sam: `); "" on a bare line */
  label: string;
  pieces: Piece[];
  /** where everything on the line is */
  model: DraftModelLine;
}
export interface PlacedDraft {
  markdown: string;
  lines: string[];
  pieces: Piece[];
  perLine: Map<number, DraftLine>;
  /** per piece: every place its words occur in the transcript, inside one line of its speaker */
  occ: number[][];
}

/** The words a draft's pieces are looked for in: with their times when they are a tape's, and by recording. */
export interface Words {
  toks: readonly (Tok & { t0?: number; t1?: number })[];
  turns: Parsed["turns"];
  /** which of them are one recording's: [from, to); all of them without it */
  sources?: readonly { from: number; to: number }[];
}

/** Read a draft's kept lines into pieces and find where each sits in the transcript, word for word: of
 *  several places, the one a build would take (lib/build/choose-places.ts). None when no line around it
 *  says which. A transcript has no times, so there every word is as long, and a `{@t}` says nothing. */
export function placeDraft(old: Words, draft: string, read: LineReader = labelledLines): PlacedDraft {
  const dLines = draft.split("\n");
  const pieces: Piece[] = [];
  const perLine = new Map<number, DraftLine>();
  for (const { l, spk } of tapeLines(draft, read)) {
    if (!l.pieces.length) continue; // struck out whole: nothing kept
    const line = l.first - 1;
    const ps = l.pieces.map((p, k): Piece => ({ line, k, text: p.text, spk, norms: p.words.map((w) => w.norm), ranges: p.words.map((w) => w.range) }));
    perLine.set(line, { label: labelOf(l), pieces: ps, model: l });
    pieces.push(...ps);
  }

  // where a piece's words occur in the old transcript, inside one line of its speaker
  const starts = new Map<string, number[]>();
  old.toks.forEach((t, i) => pushTo(starts, key(t), i));
  const occurrences = (p: Piece): number[] =>
    p.norms.length === 0 ? [] : (starts.get(`${p.spk}|${p.norms[0]}`) ?? []).filter((i) => {
      const end = mustGet(old.turns, old.toks[i].turn, "words")[1];
      return i + p.norms.length <= end && p.norms.every((n, j) => old.toks[i + j].norm === n);
    });
  const occ = pieces.map(occurrences);
  const copyAt = (tok: number, words: number) => ({
    tok,
    ref: String(old.sources?.findIndex((s) => tok >= s.from && tok < s.to) ?? 0),
    start: old.toks[tok].t0 ?? tok * WORD_SECONDS,
    end: old.toks[tok + words - 1].t1 ?? (tok + words) * WORD_SECONDS,
  });
  const timed = old.toks.some((t) => t.t0 !== undefined);
  choosePlaces(pieces.map((p, i) => {
    const pin = timed && p.k === 0 ? perLine.get(p.line)?.model.anchor?.seconds : undefined;
    return { copies: occ[i].map((tok) => copyAt(tok, p.norms.length)), who: p.spk, words: p.norms.length, follows: p.k > 0, ...(pin === undefined ? {} : { pin }) };
  })).forEach(({ place, why }, i) => { if (why !== "nothing-near") pieces[i].at = place?.tok; });

  return { markdown: draft, lines: dLines, pieces, perLine, occ };
}

/** One stretch of new text for a draft line: `from` are the indexes of the line's pieces its
 *  words come from (none for words new to the draft); `whole` is set when it is exactly one of
 *  them, untouched, which then keeps its own bytes. */
export interface LinePart {
  text: string;
  from: number[];
  whole?: number;
}

/** The piece of the draft line whose join to the next piece stands between two parts too; undefined when the
 *  draft has none there: both are of one piece, or one has only words new to the draft. */
export function draftJoin(prev: LinePart, p: LinePart): number | undefined {
  const i = Math.max(...prev.from);
  return prev.from.length && p.from.length && Math.min(...p.from) > i ? i : undefined;
}

/**
 * A draft line with new text for its pieces, everything else on it as it was: the text before
 * its first piece (the label, unless `label` replaces it, and a leading `...`), after its last
 * (a trailing trim, a comment, the anchor), and between two parts that come from two different
 * pieces (a ` ... ` join, a trim, a comment) stay byte for byte. Between two parts of one piece,
 * or a part with words new to the draft, the join is ` ... `. A piece no part comes from goes
 * with what was between it and the piece before it. A part that is not a whole untouched piece
 * is new text, copied from the transcript, so a comment inside the piece it replaces goes with
 * the piece. Returns the text of the line's file lines.
 */
export function spliceLine(placed: PlacedDraft, line: number, parts: LinePart[], label?: string): string {
  const { model: l } = mustGet(placed.perLine, line, "draft line");
  const md = placed.markdown;
  const ps = l.pieces;
  const lineStart = md.lastIndexOf("\n", l.range.start - 1) + 1;
  const nl = md.indexOf("\n", l.range.end);
  const lineEnd = nl < 0 ? md.length : nl;
  // a bare line's label is the empty place at its start; a `~~` before the first piece stays a trim's
  const at = l.label?.range ?? { start: l.range.start, end: l.range.start };
  const lead = md.slice(at.end, ps[0].range.start);
  let out = label === undefined ? md.slice(lineStart, ps[0].range.start) : md.slice(lineStart, at.start) + label + lead.trimStart();
  parts.forEach((p, n) => {
    if (n > 0) {
      const i = draftJoin(parts[n - 1], p);
      out += i !== undefined ? md.slice(ps[i].range.end, ps[i + 1].range.start) : " ... ";
    }
    out += p.whole !== undefined ? md.slice(ps[p.whole].range.start, ps[p.whole].range.end) : p.text;
  });
  return out + md.slice(ps[ps.length - 1].range.end, lineEnd);
}

/** Does token i start a line of the file (or is it the end)? */
const lineStart = (p: Parsed, i: number) => i === 0 || i === p.toks.length || p.toks[i].line !== p.toks[i - 1].line;

/** Matched stretches between two diffs' hunks: old [a, a+len) ↔ new [b, b+len). */
function matchedRuns(hunks: Span[], oldLen: number): { a: number; b: number; len: number }[] {
  const runs: { a: number; b: number; len: number }[] = [];
  let a = 0, b = 0;
  for (const h of hunks) {
    runs.push({ a, b, len: h.a0 - a });
    a = h.a1;
    b = h.b1;
  }
  runs.push({ a, b, len: oldLen - a });
  return runs;
}

/** A piece no one turn has, whose speaker says it in a row all the same, others talking in between (the rule of
 *  legal-cut.ts): the words of that row in the new text. Undefined when there is no one such row. */
function rowNow(old: Parsed, neu: Parsed, map: ReturnType<typeof mapper>, p: Piece): { norms: string[]; text: string } | undefined {
  const own = old.toks.flatMap((t, i) => (t.spk === p.spk ? [i] : []));
  const rows = own.flatMap((_, k) => (p.norms.every((n, j) => old.toks[own[k + j]]?.norm === n) ? [k] : []));
  if (rows.length !== 1 || !p.norms.length) return undefined;
  const toks = neu.toks.slice(map.start(own[rows[0]]), map.end(own[rows[0] + p.norms.length - 1] + 1)).filter((t) => t.spk === p.spk);
  return { norms: toks.map((t) => t.norm), text: toks.length ? textOf({ lines: neu.lines, toks }, 0, toks.length - 1) : "" };
}

/** `reading`: how the two texts are read. `elsewhere`: the episode's other transcripts, whose words a
 *  draft line of a speaker who is in this one too may be. Lines of other sequences are not touched. */
export function syncText(oldTranscript: string, sequenceMarkdown: string, draft?: undefined, reading?: Reading, elsewhere?: readonly Parsed[]): SyncResult;
export function syncText(oldTranscript: string, sequenceMarkdown: string, draft: string, reading?: Reading, elsewhere?: readonly Parsed[]): SyncResult & { draft: string };
export function syncText(oldTranscript: string, sequenceMarkdown: string, draft?: string, reading: Reading = LABELLED, elsewhere: readonly Parsed[] = []): SyncResult {
  const old = parse(oldTranscript, reading);
  const neu = parse(sequenceMarkdown, reading);
  const hunks = diffWords(old.toks.map(key), neu.toks.map(key)) ?? [];
  // paragraph breaks: words both texts have, where one starts a line and the other does not
  let breaks = 0;
  for (const r of matchedRuns(hunks, old.toks.length)) for (let o = 1; o < r.len; o++) if (lineStart(old, r.a + o) !== lineStart(neu, r.b + o)) breaks++;
  const result: SyncResult = { transcript: oldTranscript, draft, differences: hunks.length, breaks, transcriptChanges: [], draftChanges: [], edges: [], unplaced: [], gone: [] };
  if (hunks.length === 0 && breaks === 0) return result;

  // ── transcript: swap whole lines between the nearest points where both files start a line ──
  // The diff here carries whether each word starts a line, so a paragraph break added or
  // removed between two unchanged words is a change too: the transcript takes the sequence's
  // paragraphing exactly.
  const lineKey = (p: Parsed) => p.toks.map((t, i) => `${key(t)}|${lineStart(p, i) ? 1 : 0}`);
  const tHunks = breaks === 0 ? hunks : (diffWords(lineKey(old), lineKey(neu)) ?? hunks);
  const runs = matchedRuns(tHunks, old.toks.length);
  // the last point at or before hunk k's start, and the first at or after its end, where both sides start a line
  const before = (k: number): [number, number] => {
    for (let r = k; r >= 0; r--) for (let o = runs[r].len; o >= 0; o--) if (lineStart(old, runs[r].a + o) && lineStart(neu, runs[r].b + o)) return [runs[r].a + o, runs[r].b + o];
    return [0, 0];
  };
  const after = (k: number): [number, number] => {
    for (let r = k + 1; r < runs.length; r++) for (let o = 0; o <= runs[r].len; o++) if (lineStart(old, runs[r].a + o) && lineStart(neu, runs[r].b + o)) return [runs[r].a + o, runs[r].b + o];
    return [old.toks.length, neu.toks.length];
  };
  const regions: { a0: number; a1: number; b0: number; b1: number }[] = [];
  tHunks.forEach((_, k) => {
    const [a0, b0] = before(k);
    const [a1, b1] = after(k);
    const last = regions[regions.length - 1];
    if (last && a0 < last.a1) {
      last.a1 = Math.max(last.a1, a1);
      last.b1 = Math.max(last.b1, b1);
    } else regions.push({ a0, a1, b0, b1 });
  });

  const out = [...old.lines];
  for (const r of [...regions].reverse()) {
    const newLines = r.b1 > r.b0 ? [...new Set(neu.toks.slice(r.b0, r.b1).map((t) => t.line))].map((l) => neu.lines[l]) : [];
    if (r.a1 > r.a0) {
      const first = old.toks[r.a0].line;
      const lastLine = old.toks[r.a1 - 1].line;
      const range = old.lines.slice(first, lastLine + 1).map((l, i) => ({ l, tape: old.labels.has(first + i) }));
      const kept = range.filter((x) => x.l.trim() !== "" && !x.tape).map((x) => x.l); // a heading or comment caught inside
      const block = [...kept, ...newLines].flatMap((l, i) => (i ? ["", l] : [l]));
      result.transcriptChanges.unshift({ from: first + 1, to: lastLine + 1, before: range.filter((x) => x.tape).map((x) => x.l), after: newLines });
      out.splice(first, lastLine - first + 1, ...block);
    } else if (newLines.length) {
      // only added lines: they go in front of the old line that follows them
      const at = r.a0 < old.toks.length ? old.toks[r.a0].line : old.lines.length;
      result.transcriptChanges.unshift({ from: at + 1, to: at, before: [], after: newLines });
      out.splice(at, 0, ...newLines.flatMap((l) => [l, ""]));
    }
  }
  result.transcript = out.join("\n");

  if (draft === undefined) return result;

  // ── draft: place every piece in the old transcript, then re-cut the ones a hunk touches ──
  // The words of its speakers in every transcript, this one's first: a line cut from another one stays.
  const mine = new Set(old.toks.map((t) => t.spk));
  const all = { toks: [...old.toks], turns: new Map(old.turns), sources: [{ from: 0, to: old.toks.length }] };
  for (const file of elsewhere) {
    if (!file.toks.some((t) => mine.has(t.spk))) continue;
    const from = all.toks.length, turn = Math.max(-1, ...all.turns.keys()) + 1;
    for (const t of file.toks) all.toks.push({ ...t, turn: t.turn + turn });
    all.sources.push({ from, to: all.toks.length });
    for (const [k, [a, z]] of file.turns) all.turns.set(k + turn, [a + from, z + from]);
  }
  const placed = placeDraft(all, draft, (l) => {
    const spk = labelledLines(l) ?? UNLABELLED;
    return mine.has(spk) ? spk : undefined;
  });
  const { lines: dLines, pieces, perLine, occ } = placed;

  const wordHunks: Span[] = diffWords(old.toks.map((t) => t.norm), neu.toks.map((t) => t.norm)) ?? hunks;
  const map = mapper(wordHunks);
  const overlaps = (hs: Span[], a: number, z: number) => hs.some((h) => (h.a1 > h.a0 ? h.a0 < z && h.a1 > a : a < h.a0 && h.a0 < z));
  const piecesNear = (h: DiffHunk) => (i: number) => Math.abs(i - h.a0) <= NEAR;
  const show = (ts: Tok[]) => ts.map((t) => t.norm).join(" ");
  const newPieces = new Map<Piece, { spk: string; label: string; text: string }[] | "gone">();

  for (const [i, p] of pieces.entries()) {
    if (p.at !== undefined && p.at >= old.toks.length) continue; // another sequence's
    const row = p.at === undefined && !occ[i].length ? rowNow(old, neu, map, p) : undefined;
    if (row) {
      if (!row.norms.length) {
        newPieces.set(p, "gone");
        result.gone.push({ line: p.line + 1, piece: p.text, note: "its words are no longer in the sequence (muted or removed); taken out of the draft" });
      } else if (row.norms.join(" ") !== p.norms.join(" ")) newPieces.set(p, [{ spk: p.spk, label: "", text: row.text }]);
      continue;
    }
    if (p.at === undefined) {
      if (occ[i].length && hunks.some((h) => occ[i].some(piecesNear(h)))) result.unplaced.push({ line: p.line + 1, piece: p.text, note: "could be at more than one place in the transcript; a change is near one of them" });
      continue;
    }
    const a = p.at, z = p.at + p.norms.length; // old tokens [a, z)
    for (const h of hunks) {
      if (h.a0 !== h.a1 || h.b1 === h.b0) continue;
      if (h.a0 === a) result.edges.push({ line: p.line + 1, piece: p.text, note: `just before it, the transcript now has: ${show(neu.toks.slice(h.b0, h.b1))} (${neu.toks[h.b0].spk})` });
      if (h.a0 === z) result.edges.push({ line: p.line + 1, piece: p.text, note: `just after it, the transcript now has: ${show(neu.toks.slice(h.b0, h.b1))} (${neu.toks[h.b0].spk})` });
    }
    const b0 = map.start(a), b1 = map.end(z);
    // a paragraph break now inside it (no word changed): it is re-cut, one piece per line
    const split = b1 > b0 && b1 <= neu.toks.length && neu.toks[b0].turn !== neu.toks[b1 - 1].turn;
    if (!overlaps(hunks, a, z) && !overlaps(wordHunks, a, z) && !split) continue; // untouched
    if (b1 <= b0) {
      // every word of it left this spot. Moved a little (a spread reorders a turn)?
      const from = Math.max(0, b0 - NEAR), to = Math.min(neu.toks.length, b0 + NEAR);
      let found = -1;
      for (let s = from; s + p.norms.length <= to && found < 0; s++) {
        if (neu.toks[s].turn === neu.toks[s + p.norms.length - 1].turn && p.norms.every((n, j) => neu.toks[s + j].norm === n)) found = s;
      }
      if (found < 0) {
        // Not near. Still somewhere in the sequence, said by the same speaker in one line? Then
        // the words moved, they were not muted: the piece stays as written and is reported.
        let elsewhere = false;
        for (let s = 0; s + p.norms.length <= neu.toks.length && !elsewhere; s++) {
          elsewhere = neu.toks[s].turn === neu.toks[s + p.norms.length - 1].turn && p.norms.every((n, j) => neu.toks[s + j].norm === n);
        }
        if (elsewhere) {
          result.unplaced.push({ line: p.line + 1, piece: p.text, note: "its words moved a long way in the sequence; left as written, check where it now belongs" });
          continue;
        }
        newPieces.set(p, "gone");
        result.gone.push({ line: p.line + 1, piece: p.text, note: "its words are no longer in the sequence (muted or removed); taken out of the draft" });
        continue;
      }
      const t0 = neu.toks[found];
      const text = textOf(neu, found, found + p.norms.length - 1);
      if (!text.includes(p.text) || t0.spk !== p.spk) newPieces.set(p, [{ spk: t0.spk, label: mustGet(neu.labels, t0.line, "label"), text }]);
      continue; // still a cut of the transcript as written
    }
    const parts: { spk: string; label: string; text: string }[] = [];
    for (let s = b0; s < b1; ) {
      let e = s;
      while (e + 1 < b1 && neu.toks[e + 1].turn === neu.toks[s].turn) e++;
      parts.push({ spk: neu.toks[s].spk, label: mustGet(neu.labels, neu.toks[s].line, "label"), text: textOf(neu, s, e) });
      s = e + 1;
    }
    newPieces.set(p, parts);
  }

  const dOut = [...dLines];
  for (const [line, info] of [...perLine.entries()].sort((x, y) => y[0] - x[0])) {
    if (!info.pieces.some((p) => newPieces.has(p))) continue;
    // the line's first output line keeps the draft line's own bytes around its pieces
    // (spliceLine); a re-cut piece that now crosses a speaker change starts new lines
    const made: { spk: string; label: string; parts: LinePart[] }[] = [];
    const add = (spk: string, label: string, part: LinePart, sameCut: boolean) => {
      const cur = made[made.length - 1];
      if (cur && cur.spk === spk && sameCut) cur.parts.push(part);
      else made.push({ spk, label, parts: [part] });
    };
    for (const p of info.pieces) {
      const np = newPieces.get(p);
      if (np === "gone") continue; // its words left the sequence: the draft cannot keep what is no longer there
      // an untouched piece joins the line it was on; each line of a re-cut piece is its own line
      if (!Array.isArray(np)) add(p.spk, info.label, { text: p.text, from: [p.k], whole: p.k }, true);
      else np.forEach((part, i) => add(part.spk, part.spk === p.spk ? info.label : part.label, { text: part.text, from: [p.k] }, i === 0));
    }
    const { first, last } = info.model;
    const was = dLines.slice(first - 1, last).join("\n");
    const text = made.map((m, i) =>
      i === 0 ? spliceLine(placed, line, m.parts, m.spk === info.pieces[0].spk ? undefined : m.label) : `${m.label}${m.parts.map((x) => x.text).join(" ... ")}`,
    );
    if (text.length === 1 && text[0] === was) continue; // re-cut to exactly what it was
    result.draftChanges.unshift({ line: line + 1, before: was, after: text });
    const n = last - first + 1;
    if (text.length === 0) {
      // the whole line went: take its blank separator with it
      dOut.splice(line, dOut[line + n]?.trim() === "" ? n + 1 : n);
      continue;
    }
    dOut.splice(line, n, ...text.flatMap((l, i) => (i ? ["", l] : [l])).flatMap((l) => l.split("\n")));
  }
  result.draft = dOut.join("\n");
  return result;
}
