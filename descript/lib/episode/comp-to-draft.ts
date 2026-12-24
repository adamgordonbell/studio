/**
 * lib/episode/comp-to-draft.ts — carry an edit made on the composition back into its draft.
 *
 * `build` goes draft → composition. This is the way back, for an edit made on the composition
 * itself (a clip trimmed, extended, deleted or moved in FST or the Descript app; a cut by a
 * CLI pass). It does not write a new draft: it patches the one there, only where the
 * composition no longer plays what the draft says.
 *
 * How. Each clip plays a stretch of a source (lib/episode/tape.ts), so it plays a known run of that
 * transcript's words; a draft piece is a known run of a transcript's words too (sync-text's placement).
 * Comparing the two runs in order gives the differences, and each is applied to the draft:
 *
 *   the composition no longer plays some words   they leave the piece: from an end, or from
 *                                                the middle (the piece becomes two, joined
 *                                                by ` ... `), or the whole piece, or the line
 *   the composition plays words the draft lacks  they join the piece they sit against in the
 *                                                transcript, else become a piece of their own
 *                                                (a new line when the speaker differs)
 *
 * New text is copied from the transcript, so the result is a legal cut by construction. Which place on
 * the tape a line means, when its words are said twice, is not this file's to say: takes.ts pins it.
 * Lines the differences do not touch stay byte for byte, as do headings, comments, and a bare
 * paragraph when no sequence is unlabelled.
 * A line they touch is rewritten in place (sync-text's `spliceLine`): its label, leading `...`,
 * trims, comments and anchor stay as written, and a `~~struck~~` word stays cut unless the
 * composition now plays it.
 *
 * Hesitations. A draft keeps its "um"s and `remove-fillers` cuts them from the composition; the
 * comp-vs-draft check allows exactly that. So a difference that is only hesitations missing
 * from the composition is left alone here too (`fillersLeft` counts them), or every filler pass
 * would shred the draft into two-word pieces. The caller passes the set (`HESITATIONS`): a
 * dropped "like" or "right" changes what is said, so the draft follows it.
 *
 * Pure: text and plain data in, text out. The caller reads the project.
 */

import { HESITATIONS } from "../filler-detect.js";
import { diffLines } from "../text/word-diff.js";
import { draftJoin, placeDraft, spliceLine, textOf, type LinePart, type Piece, type PlacedDraft } from "./sync-text.js";
import { labelledLines, type LineReader } from "./sources.js";
import { kindOf, type WordPlace } from "./step-words.js";
import { leavesLine, tapeOf, wordsIn, type SeqWord, type Tape } from "./tape.js";
import { wordKeys } from "../word-key.js";
import { mustGet, pushTo } from "../maps.js";

export type { SeqWord };
/** What one clip plays: a stretch of the sequence clock. In composition order. */
export interface ClipSpan {
  s0: number;
  s1: number;
}

export interface PullChange {
  /** 1-based line in the old draft */
  line: number;
  before: string;
  after: string[];
}
export interface PullResult {
  draft: string;
  /** places where the composition and the draft differ (fillers-only ones included) */
  differences: number;
  changes: PullChange[];
  /** differences left alone: only fillers missing from the composition */
  fillersLeft: number;
  /** the words of the other differences, a place each */
  places: WordPlace[];
  /** the ` ... ` joins of `draft` that this made, and that leave no word of the tape out, whoever says it: the word
   *  after each, counted among the draft's words. takes.ts `closeJoins` makes them a space. */
  joins: number[];
}

/** One word a draft says. `tok` is the tape word it is, known once it is matched to a played word. */
export interface DTok { tok: number; norm: string; piece: Piece; removed?: boolean; before?: number[]; after?: number[] }

/**
 * A draft's words against the tape words a composition plays, in order. Compared as words (speaker
 * and word): which take of a repeated phrase a piece means is not guessed here, the composition
 * settles it, so every draft word outside a difference is given the played word it is. A piece that is
 * played whole is paired whole: a cut next to it takes no word of it.
 */
export function alignDraft(tape: Tape, placed: PlacedDraft, played: readonly number[]) {
  const said: DTok[] = placed.pieces.flatMap((piece) => piece.norms.map((norm): DTok => ({ tok: -1, norm, piece })));
  const hunks = diffLines(said.map((d) => `${d.piece.spk}|${d.norm}`), played.map((t) => `${tape.toks[t].spk}|${tape.toks[t].norm}`), said.map((d) => (HESITATIONS.has(d.norm) ? undefined : d.piece)));
  let a = 0, b = 0;
  for (const h of [...hunks, { a0: said.length, a1: said.length, b0: played.length, b1: played.length }]) {
    for (; a < h.a0; a++, b++) said[a].tok = played[b];
    a = h.a1;
    b = h.b1;
  }
  return { said, hunks };
}

/** The draft of one sequence, from plain words and spans (`patchDraft` with the tape made here). */
export function compToDraft(transcript: string, draft: string, seqWords: readonly SeqWord[], clips: readonly ClipSpan[], fillers: ReadonlySet<string> = new Set()): PullResult {
  const tape = tapeOf([{ source: { transcript }, words: seqWords }]);
  return patchDraft(tape, draft, clips.flatMap((c) => wordsIn(tape, tape.sources[0], c.s0, c.s1)), labelledLines, fillers);
}

/** One difference as `check` and `build` tell it: `gone` of the draft's, `added` of the tape's, between two words both have. */
function placeOf(tr: Tape, gone: readonly DTok[], added: readonly number[], prev: DTok | undefined, next: DTok | undefined): WordPlace {
  const words = (norms: readonly string[]) => norms.join(" ");
  // words that run straight into the next line's are that line's
  const leads = next && added[0] === next.tok - added.length && tr.toks[added[0]].turn === tr.toks[next.tok].turn;
  const on = gone[0] ?? (leads ? next : prev ?? next);
  return {
    line: on ? on.piece.line + 1 : 1,
    kind: kindOf(gone.length, added.map((t) => tr.toks[t].spk), [prev?.piece.spk, next?.piece.spk]),
    draft: words(gone.map((d) => d.norm)),
    plays: words(added.map((t) => tr.toks[t].norm)),
    words: Math.max(gone.length, added.length),
  };
}

/** The draft patched to say `played`: tape words (indexes into `tr.toks`) in playing order. `read`
 *  says which of its lines are tape. */
export function patchDraft(tr: Tape, draft: string, played: readonly number[], read: LineReader, fillers: ReadonlySet<string> = new Set()): PullResult {
  const placed = placeDraft(tr, draft, read);
  const result: PullResult = { draft, differences: 0, changes: [], fillersLeft: 0, places: [], joins: [] };
  const { said, hunks } = alignDraft(tr, placed, played);
  const lineOf = new Map<number, DTok[]>();
  for (const d of said) pushTo(lineOf, d.piece.line, d);
  result.differences = hunks.length;
  const before: number[] = []; // words the composition plays ahead of the draft's first word
  for (const h of hunks) {
    const gone = said.slice(h.a0, h.a1);
    const added = played.slice(h.b0, h.b1);
    if (!added.length && gone.every((d) => fillers.has(d.norm))) {
      result.fillersLeft++;
      // They stay in the draft, so they need their place in the transcript too: straight
      // after the word before them, else straight before the word after, else the nearest
      // place the piece's own text is found.
      gone.forEach((d, n) => {
        const prev = said[h.a0 + n - 1] as DTok | undefined;
        const next = said[h.a1] as DTok | undefined;
        const tries = [prev && prev.tok >= 0 ? prev.tok + 1 : -1, next ? next.tok - (gone.length - n) : -1, d.piece.at !== undefined ? d.piece.at + d.piece.norms.indexOf(d.norm) : -1];
        d.tok = tries.find((t) => t >= 0 && tr.toks[t]?.norm === d.norm && tr.toks[t].spk === d.piece.spk) ?? -1;
        if (d.tok < 0) d.removed = true; // cannot be copied from the transcript: it cannot stay
      });
      continue;
    }
    result.places.push(placeOf(tr, gone, added, said[h.a0 - 1], said[h.a1]));
    for (const d of gone) d.removed = true;
    if (!added.length) continue;
    // New words belong with the draft word they sit against in the transcript: the tail of
    // them that runs straight into the next draft word leads that word's piece (a clip
    // extended backwards); the rest follow the draft word before them.
    const next = said[h.a1] as DTok | undefined;
    let cut = added.length;
    if (next && !next.removed) {
      while (cut > 0 && added[cut - 1] === next.tok - (added.length - cut + 1) && tr.toks[added[cut - 1]].turn === tr.toks[next.tok].turn) cut--;
      if (cut < added.length) (next.before ??= []).push(...added.slice(cut));
    }
    const rest = added.slice(0, cut);
    // Words said in place of others go where those were: on their line, not at the end of the one
    // before it (which may be another section's). Only what runs straight on from the word before stays with it.
    const prev = said[h.a0 - 1] as DTok | undefined;
    if (gone.length) {
      let on = 0;
      if (prev && prev.tok >= 0) while (on < rest.length && rest[on] === prev.tok + on + 1 && tr.toks[rest[on]].turn === tr.toks[prev.tok].turn) on++;
      if (prev && on) (prev.after ??= []).push(...rest.slice(0, on));
      if (on < rest.length) (gone[0].before ??= []).push(...rest.slice(on));
      continue;
    }
    if (!rest.length) continue;
    if (!prev) before.push(...rest);
    else (prev.after ??= []).push(...rest);
  }
  if (!hunks.length || result.fillersLeft === hunks.length) return result;

  // Words as lines: runs of adjacent transcript words on one transcript line, a line per speaker.
  // `own`: the draft line they are for, whose label its speaker keeps.
  const linesFrom = (now: readonly { tok: number; from?: Piece }[], own?: { spk: string | undefined; label: string }) => {
    // two of the draft's own pieces stay two
    const runs: { toks: number[]; fresh: boolean; whole?: Piece; from: Set<number> }[] = [];
    for (const [i, w] of now.entries()) {
      const p = now[i - 1];
      const joins = p && w.tok === p.tok + 1 && tr.toks[w.tok].turn === tr.toks[p.tok].turn && !(p.from && w.from && p.from !== w.from);
      if (joins) {
        const r = runs[runs.length - 1];
        r.toks.push(w.tok);
        r.fresh ||= !w.from;
        if (r.whole !== w.from) r.whole = undefined;
        if (w.from) r.from.add(w.from.k);
      } else runs.push({ toks: [w.tok], fresh: !w.from, whole: w.from, from: new Set(w.from ? [w.from.k] : []) });
    }
    // `end`: the last tape word of the line so far, and whether the draft had that run as it is
    const made: { spk: string; label: string; parts: LinePart[]; end: number; kept: boolean }[] = [];
    const joins: number[] = []; // as `PullResult.joins`, counted from the first of these words
    let words = 0;
    for (const r of runs) {
      const a = tr.toks[r.toks[0]];
      // a piece nothing touched keeps its own bytes
      const untouched = r.whole && !r.fresh && r.toks.length === r.whole.norms.length ? r.whole : undefined;
      const text = untouched ? untouched.text : textOf(tr, r.toks[0], r.toks[r.toks.length - 1]);
      const part: LinePart = { text, from: [...r.from], ...(untouched ? { whole: untouched.k } : {}) };
      const label = own && a.spk === own.spk ? own.label : mustGet(tr.labels, a.line, "label");
      const cur = made[made.length - 1];
      const end = r.toks[r.toks.length - 1];
      // a run from earlier than the one before it, or from another recording, is a line of its own: joined by
      // ` ... ` it would be a reorder packed into one line, which is no legal cut
      const back = cur && leavesLine(tr, r.toks[0], cur.end) && !(untouched && cur.kept);
      if (cur && cur.spk === a.spk && !back) {
        if (r.toks[0] === cur.end + 1 && draftJoin(cur.parts[cur.parts.length - 1], part) === undefined) joins.push(words);
        Object.assign(cur, { end, kept: !!untouched }).parts.push(part);
      } else made.push({ spk: a.spk, label, parts: [part], end, kept: !!untouched });
      words += r.toks.length;
    }
    return { made, joins };
  };
  const written = (m: { label: string; parts: LinePart[] }) => `${m.label}${m.parts.map((x) => x.text).join(" ... ")}`;

  // A draft with no line of the tape's has no line for the words to join: they are written after
  // what it has, each run a line of its own. So a pull into an empty file writes the whole draft.
  if (!lineOf.size) {
    const kept = draft.trimEnd();
    const at = kept ? kept.split("\n").length + 1 : 0;
    const { made, joins } = linesFrom(before.map((tok) => ({ tok })));
    const text = made.map(written);
    result.joins = joins;
    result.changes.push({ line: at + 1, before: "", after: text });
    result.draft = [...(kept ? [kept] : []), ...text].join("\n\n") + "\n";
    return result;
  }

  const out = [...placed.lines];
  const wordsOn = new Map([...lineOf].map(([line, toks]) => [line, { words: toks.length, joins: [] as number[] }]));
  const firstLine = Math.min(...lineOf.keys());
  for (const [line, toks] of [...lineOf.entries()].sort((x, y) => y[0] - x[0])) {
    const lead = line === firstLine ? before : [];
    if (!lead.length && !toks.some((d) => d.removed || d.after || d.before)) continue;
    const info = mustGet(placed.perLine, line, "draft line");
    // the line's words now: [token, the draft piece it came from (undefined = new)]
    const now: { tok: number; from?: Piece }[] = lead.map((tok) => ({ tok }));
    for (const d of toks) {
      for (const tok of d.before ?? []) now.push({ tok });
      if (!d.removed) now.push({ tok: d.tok, from: d.piece });
      for (const tok of d.after ?? []) now.push({ tok });
    }
    const { made, joins } = linesFrom(now, { spk: info.pieces[0]?.spk, label: info.label });
    wordsOn.set(line, { words: now.length, joins });
    const text = made.map((m, i) =>
      i === 0 ? spliceLine(placed, line, m.parts, m.spk === info.pieces[0].spk ? undefined : m.label) : written(m),
    );
    const { first, last } = info.model;
    const n = last - first + 1;
    result.changes.unshift({ line: line + 1, before: placed.lines.slice(first - 1, last).join("\n"), after: text });
    if (text.length === 0) out.splice(line, out[line + n]?.trim() === "" ? n + 1 : n);
    else out.splice(line, n, ...text.flatMap((l, i) => (i ? ["", l] : [l])).flatMap((l) => l.split("\n")));
  }
  result.draft = out.join("\n");
  let first = 0;
  for (const [, { words, joins }] of [...wordsOn].sort(([x], [y]) => x - y)) {
    result.joins.push(...joins.map((n) => first + n));
    first += words;
  }
  return result;
}

/** Do the changes only say which place a line means? A `{@t}` added, changed or taken off a line
 *  whose words stay as they are takes nothing a writer put in the draft. */
export const onlyPins = (changes: readonly PullChange[]): boolean => {
  const words = (text: string) => wordKeys(text.replace(/\s*\{@[\d.:]+\}/g, "")).join(" ");
  return changes.every(({ before, after }) => words(before) === words(after.join(" ")));
};
