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
 *                line stays byte for byte.
 *   draft        each kept piece covers a stretch of the transcript. A piece the change does
 *                not touch is left byte for byte. A piece it touches is re-cut over the same
 *                stretch of the new text: it takes the new words, and where the stretch now
 *                crosses a speaker change it becomes several lines. New text is copied from the
 *                transcript, so it is a legal cut by construction.
 *
 * Pure text in, text out: no project, no audio. The audio edit knows nothing of these files;
 * all that connects the two is the sequence's text.
 *
 * Words that left the sequence (a mute, a removed continuer) leave the draft too: from inside
 * a piece, or the whole piece, or the whole line when nothing of it is left (`gone` lists
 * those). The draft cannot keep what the sequence no longer plays.
 *
 * What it does not decide. Words that appear exactly at the edge of a kept piece (just before
 * its first word or after its last) are not taken into the piece: whether the cut should grow
 * is the editor's call. They are listed in the report (`edges`). A piece that cannot be placed
 * in the old transcript is left alone and listed when a change is near it (`unplaced`).
 */

import { diffWords, type DiffHunk } from "../text/word-diff.js";

export const TAPE = /^>\s*([^:\n]{1,40}):\s*/;
const JOIN = /\s+\.{3,}\s+|\s+…\s+/;
const NEAR = 60; // words: how far from its neighbours an ambiguous piece may sit (as the legal check)

export interface Tok {
  /** index into the file's lines */
  line: number;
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
}

export const normWord = (s: string) => s.toLowerCase().replace(/[’‘]/g, "'").replace(/[^a-z0-9']+/g, "").replace(/^'+|'+$/g, "");

function words(text: string, base: number): { c0: number; c1: number; norm: string }[] {
  const out: { c0: number; c1: number; norm: string }[] = [];
  for (const m of text.matchAll(/\S+/g)) {
    const norm = normWord(m[0]);
    if (norm) out.push({ c0: base + m.index, c1: base + m.index + m[0].length, norm });
  }
  return out;
}

/** Lines that start inside an HTML comment. A commented-out tape line is not content: the
 *  build and the legal check both skip it, so nothing here may read or rewrite it. */
export function commentedLines(lines: string[]): Set<number> {
  const out = new Set<number>();
  let open = false;
  lines.forEach((text, i) => {
    if (open) out.add(i);
    for (let s = 0; ; ) {
      const k = text.indexOf(open ? "-->" : "<!--", s);
      if (k < 0) break;
      open = !open;
      s = k + 3;
    }
  });
  return out;
}

export function parse(markdown: string): Parsed {
  const lines = markdown.split("\n");
  const hidden = commentedLines(lines);
  const toks: Tok[] = [];
  const span = new Map<number, [number, number]>();
  lines.forEach((text, line) => {
    const m = hidden.has(line) ? null : TAPE.exec(text);
    if (!m) return;
    const spk = m[1].trim().toLowerCase();
    const first = toks.length;
    for (const w of words(text.slice(m[0].length), m[0].length)) toks.push({ line, spk, ...w });
    if (toks.length > first) span.set(line, [first, toks.length]);
  });
  return { lines, toks, span };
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

/** One kept piece of a draft line: the text between two ` ... ` joins. */
export interface Piece {
  /** index into the draft's lines */
  line: number;
  k: number;
  text: string;
  spk: string;
  norms: string[];
  /** its first word's index in the transcript's tokens; undefined when it cannot be placed */
  at?: number;
}
export interface DraftLine {
  label: string;
  /** a leading `... ` */
  lead: string;
  /** a trailing `{@t}` */
  tail: string;
  pieces: Piece[];
}
export interface PlacedDraft {
  lines: string[];
  pieces: Piece[];
  perLine: Map<number, DraftLine>;
  /** per piece: every place its words occur in the transcript, inside one line of its speaker */
  occ: number[][];
}

/** Read a draft's kept lines into pieces and find where each sits in the transcript: a piece
 *  that occurs once is there; any other is taken at the occurrence nearest its neighbours
 *  (the legal check's rule). */
export function placeDraft(old: Parsed, draft: string): PlacedDraft {
  const dLines = draft.split("\n");
  const pieces: Piece[] = [];
  const perLine = new Map<number, DraftLine>();
  const hidden = commentedLines(dLines);
  dLines.forEach((text, line) => {
    const m = hidden.has(line) ? null : TAPE.exec(text);
    if (!m) return;
    let body = text.slice(m[0].length);
    const tail = /\s*\{@[^}]*\}\s*$/.exec(body)?.[0] ?? "";
    if (tail) body = body.slice(0, body.length - tail.length);
    const lead = /^(?:\.{3,}|…)\s+/.exec(body)?.[0] ?? "";
    body = body.slice(lead.length);
    const ps = body.split(JOIN).map((s) => s.trim()).filter(Boolean).map((s, k): Piece => ({ line, k, text: s, spk: m[1].trim().toLowerCase(), norms: s.split(/\s+/).map(normWord).filter(Boolean) }));
    perLine.set(line, { label: m[0].replace(/\s*$/, " "), lead, tail, pieces: ps });
    pieces.push(...ps);
  });

  // where a piece's words occur in the old transcript, inside one line of its speaker
  const starts = new Map<string, number[]>();
  old.toks.forEach((t, i) => (starts.get(key(t)) ?? starts.set(key(t), []).get(key(t))!).push(i));
  const occurrences = (p: Piece): number[] =>
    p.norms.length === 0 ? [] : (starts.get(`${p.spk}|${p.norms[0]}`) ?? []).filter((i) => {
      const end = old.span.get(old.toks[i].line)![1];
      return i + p.norms.length <= end && p.norms.every((n, j) => old.toks[i + j].norm === n);
    });
  const occ = pieces.map(occurrences);
  occ.forEach((o, i) => { if (o.length === 1) pieces[i].at = o[0]; });
  pieces.forEach((p, i) => {
    if (p.at !== undefined || occ[i].length === 0) return;
    let prev: number | undefined, next: number | undefined;
    for (let j = i - 1; j >= 0 && prev === undefined; j--) if (occ[j].length === 1) prev = occ[j][0] + pieces[j].norms.length;
    for (let j = i + 1; j < pieces.length && next === undefined; j++) if (occ[j].length === 1) next = occ[j][0];
    const afterPrev = prev === undefined ? [] : occ[i].filter((s) => s - prev >= -5 && s - prev <= NEAR).sort((x, y) => x - y);
    const beforeNext = next === undefined ? [] : occ[i].filter((s) => next - (s + p.norms.length) >= -5 && next - (s + p.norms.length) <= NEAR).sort((x, y) => y - x);
    p.at = afterPrev[0] ?? beforeNext[0];
  });

  return { lines: dLines, pieces, perLine, occ };
}

export function syncText(oldTranscript: string, sequenceMarkdown: string, draft?: string): SyncResult {
  const old = parse(oldTranscript);
  const neu = parse(sequenceMarkdown);
  const hunks = diffWords(old.toks.map(key), neu.toks.map(key)) ?? [];
  const result: SyncResult = { transcript: oldTranscript, draft, differences: hunks.length, transcriptChanges: [], draftChanges: [], edges: [], unplaced: [], gone: [] };
  if (hunks.length === 0) return result;

  // ── transcript: swap whole lines between the nearest points where both files start a line ──
  const lineStart = (p: Parsed, i: number) => i === 0 || i === p.toks.length || p.toks[i].line !== p.toks[i - 1].line;
  // matched stretches: old [a, a+len) ↔ new [b, b+len)
  const runs: { a: number; b: number; len: number }[] = [];
  {
    let a = 0, b = 0;
    for (const h of hunks) {
      runs.push({ a, b, len: h.a0 - a });
      a = h.a1;
      b = h.b1;
    }
    runs.push({ a, b, len: old.toks.length - a });
  }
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
  hunks.forEach((_, k) => {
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
      const kept = old.lines.slice(first, lastLine + 1).filter((l) => l.trim() !== "" && !TAPE.test(l)); // a heading or comment caught inside
      const block = [...kept, ...newLines].flatMap((l, i) => (i ? ["", l] : [l]));
      result.transcriptChanges.unshift({ from: first + 1, to: lastLine + 1, before: old.lines.slice(first, lastLine + 1).filter((l) => TAPE.test(l)), after: newLines });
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
  const { lines: dLines, pieces, perLine, occ } = placeDraft(old, draft);

  const wordHunks: Span[] = diffWords(old.toks.map((t) => t.norm), neu.toks.map((t) => t.norm)) ?? hunks;
  const map = mapper(wordHunks);
  const overlaps = (hs: Span[], a: number, z: number) => hs.some((h) => (h.a1 > h.a0 ? h.a0 < z && h.a1 > a : a < h.a0 && h.a0 < z));
  const piecesNear = (h: DiffHunk) => (i: number) => Math.abs(i - h.a0) <= NEAR;
  const show = (ts: Tok[]) => ts.map((t) => t.norm).join(" ");
  const newPieces = new Map<Piece, { spk: string; label: string; text: string }[] | "gone">();

  for (const [i, p] of pieces.entries()) {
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
    if (!overlaps(hunks, a, z) && !overlaps(wordHunks, a, z)) continue; // untouched
    const b0 = map.start(a), b1 = map.end(z);
    if (b1 <= b0) {
      // every word of it left this spot. Moved a little (a spread reorders a turn)?
      const from = Math.max(0, b0 - NEAR), to = Math.min(neu.toks.length, b0 + NEAR);
      let found = -1;
      for (let s = from; s + p.norms.length <= to && found < 0; s++) {
        if (neu.toks[s].line === neu.toks[s + p.norms.length - 1].line && p.norms.every((n, j) => neu.toks[s + j].norm === n)) found = s;
      }
      if (found < 0) {
        // Not near. Still somewhere in the sequence, said by the same speaker in one line? Then
        // the words moved, they were not muted: the piece stays as written and is reported.
        let elsewhere = false;
        for (let s = 0; s + p.norms.length <= neu.toks.length && !elsewhere; s++) {
          elsewhere = neu.toks[s].line === neu.toks[s + p.norms.length - 1].line && p.norms.every((n, j) => neu.toks[s + j].norm === n);
        }
        if (elsewhere) {
          result.unplaced.push({ line: p.line + 1, piece: p.text, note: "its words moved a long way in the sequence; left as written, check where it now belongs" });
          continue;
        }
        newPieces.set(p, "gone");
        result.gone.push({ line: p.line + 1, piece: p.text, note: "its words are no longer in the sequence (muted or removed); taken out of the draft" });
        continue;
      }
      const t0 = neu.toks[found], t1 = neu.toks[found + p.norms.length - 1];
      const line = neu.lines[t0.line];
      if (!line.includes(p.text) || t0.spk !== p.spk) newPieces.set(p, [{ spk: t0.spk, label: TAPE.exec(line)![0].replace(/\s*$/, " "), text: line.slice(t0.c0, t1.c1) }]);
      continue; // still a cut of the transcript as written
    }
    const parts: { spk: string; label: string; text: string }[] = [];
    for (let s = b0; s < b1; ) {
      let e = s;
      while (e + 1 < b1 && neu.toks[e + 1].line === neu.toks[s].line) e++;
      const line = neu.lines[neu.toks[s].line];
      parts.push({ spk: neu.toks[s].spk, label: TAPE.exec(line)![0].replace(/\s*$/, " "), text: line.slice(neu.toks[s].c0, neu.toks[e].c1) });
      s = e + 1;
    }
    newPieces.set(p, parts);
  }

  const dOut = [...dLines];
  for (const [line, info] of [...perLine.entries()].sort((x, y) => y[0] - x[0])) {
    if (!info.pieces.some((p) => newPieces.has(p))) continue;
    const made: { spk: string; label: string; parts: string[] }[] = [];
    const add = (spk: string, label: string, text: string, sameCut: boolean) => {
      const cur = made[made.length - 1];
      if (cur && cur.spk === spk && sameCut) cur.parts.push(text);
      else made.push({ spk, label, parts: [text] });
    };
    for (const p of info.pieces) {
      const np = newPieces.get(p);
      if (np === "gone") continue; // its words left the sequence: the draft cannot keep what is no longer there
      // an untouched piece joins the line it was on; each line of a re-cut piece is its own line
      if (!Array.isArray(np)) add(p.spk, info.label, p.text, true);
      else np.forEach((part, i) => add(part.spk, part.spk === p.spk ? info.label : part.label, part.text, i === 0));
    }
    const text = made.map((m, i) => `${m.label}${i === 0 ? info.lead : ""}${m.parts.join(" ... ")}${i === 0 ? info.tail : ""}`);
    if (text.length === 1 && text[0] === dLines[line]) continue; // re-cut to exactly what it was
    result.draftChanges.unshift({ line: line + 1, before: dLines[line], after: text });
    if (text.length === 0) {
      // the whole line went: take its blank separator with it
      dOut.splice(line, dOut[line + 1]?.trim() === "" ? 2 : 1);
      continue;
    }
    dOut.splice(line, 1, ...text.flatMap((l, i) => (i ? ["", l] : [l])));
  }
  result.draft = dOut.join("\n");
  return result;
}
