/**
 * lib/episode/headings.ts — a draft's headings beside its composition's markers, and the draft with
 * the composition's.
 *
 * A heading stands before a line of the draft, a marker on a word of a clip. The two are compared by the
 * words the draft and the composition share: these are paired word for word, and a heading's place is
 * how many of the pairs come before it. So nothing only one side has can move a heading: a clip
 * the draft does not say, a paragraph still to be recorded, a line of which part is a patch. A hesitation
 * is no place either: a draft may keep one that the composition has cut.
 *
 *   nothing after it   a marker has to be on a clip, so the build puts a heading that ends the draft on
 *                      the last clip. Such a heading and a marker there stand at one place.
 *   inside a line      a marker can be on a word in the middle of a draft line. A heading cannot, so the
 *                      line is split at that word into two lines of the same speaker.
 */

import { draftModel, type DraftModelLine } from "../build/draft-model.js";
import { headingText, matchHeadings, type Anchor, type HeadingDiff, type HeadingSides, type Mark, type Written } from "../comp-roundtrip/headings.js";
import { markersByTau, refWordsFor, tauWords, wordLocations } from "../comp-roundtrip/pull.js";
import { HESITATIONS } from "../filler-detect.js";
import { mustGet } from "../maps.js";
import { diffLines } from "../text/word-diff.js";
import type { ResolvedComposition, ResolvedProject, Tau } from "../types.js";
import { wordKeys } from "../word-key.js";
import type { LineReader } from "./sources.js";

/** A word of the composition that the draft says, on tape or in a clip apart from it. */
export interface SaidWord {
  tau: string;
  spk: string;
  norm: string;
  /** when it is said on its recording; undefined for a word of a clip apart from the tape */
  t0?: number;
}

/** Who says a line, for pairing its words: a paragraph with no recording is no one's. */
export const speakerOfLine = (read: LineReader, l: DraftModelLine): string => read(l) ?? "";

/** Where each of a clip's said words is in its text: first character, and one past the last. */
function charsOf(project: ResolvedProject, tau: Tau, said: readonly SaidWord[]): [number, number][] {
  if (said[0].t0 !== undefined) {
    const words = tauWords(tau, refWordsFor(project)), at = wordLocations(tau, words);
    return said.map(({ t0 = 0 }) => {
      const k = Math.max(0, words.findIndex((w) => w.startTime >= t0 - 1e-6));
      return [at[k] ?? 0, (at[k] ?? 0) + (words[k]?.formatted.length ?? 0)];
    });
  }
  const all = [...(tau.text?.string ?? "").matchAll(/[^\s\-–—]+/g)].filter((m) => wordKeys(m[0]).length);
  return all.slice(-said.length).map((m) => [m.index, m.index + m[0].length]); // a speaker's name may come first
}

interface DWord { norm: string; line: DraftModelLine; k: number; w: number }

/** The two sides on common ground. */
export interface HeadingPlaces extends HeadingSides {
  draft: string;
  words: DWord[];
  /** per marker: the draft word it stands before, or undefined at the end */
  wordAfter: (number | undefined)[];
  /** the draft words the composition has, hesitations left out */
  shared: Set<number>;
}

export function placeHeadings(project: ResolvedProject, rc: ResolvedComposition, draft: string, read: LineReader, said: readonly SaidWord[]): HeadingPlaces {
  const model = draftModel(draft);
  const words = model.lines.flatMap((line) => line.pieces.flatMap((p, k) => p.words.map((x, w): DWord & { seg: number } => ({ norm: x.norm, line, k, w, seg: p.seg }))));

  // pair the words
  const toComp = new Map<number, number>(), toDraft = new Map<number, number>();
  let d = 0, c = 0;
  const hunks = diffLines(words.map((x) => `${speakerOfLine(read, x.line)}|${x.norm}`), said.map((x) => `${x.spk}|${x.norm}`), words.map((x) => (HESITATIONS.has(x.norm) ? undefined : x.seg)));
  for (const h of [...hunks, { a0: words.length, a1: words.length, b1: said.length }]) {
    for (; d < h.a0; d++, c++) { toComp.set(d, c); toDraft.set(c, d); }
    d = h.a1;
    c = h.b1;
  }
  const shared = new Set([...toComp.keys()].filter((i) => !HESITATIONS.has(words[i].norm)));
  /** How many shared words come before each word of a side, and before its end. */
  const counted = (size: number, isShared: (i: number) => boolean): number[] => {
    const out = [0];
    for (let i = 0; i < size; i++) out.push(out[i] + (isShared(i) ? 1 : 0));
    return out;
  };
  const inDraft = counted(words.length, (i) => shared.has(i));
  const inComp = counted(said.length, (i) => shared.has(toDraft.get(i) ?? -1));
  const lastClip = said.findIndex((x) => x.tau === said[said.length - 1].tau);
  const place = (n: number) => (n === shared.size ? inComp[Math.max(0, lastClip)] : n);
  const next = (pairs: ReadonlyMap<number, number>, from: number, size: number) => {
    for (let i = from; i < size; i++) if (pairs.has(i)) return i;
    return undefined;
  };

  const starts = model.headings.map((h) => {
    const i = words.findIndex((x) => x.seg > h.seg);
    return i < 0 ? words.length : i;
  });
  const before = (i: number | undefined) => (i === undefined ? "" : words.slice(i, i + 6).map((x) => x.line.pieces[x.k].words[x.w].text).join(" "));
  const written = model.headings.map((h, i): Written => ({ text: h.text, line: h.line, n: place(inDraft[starts[i]]), before: before(starts[i]) }));

  const marks: Mark[] = [];
  const wordAfter: HeadingPlaces["wordAfter"] = [];
  const byTau = markersByTau(rc);
  let at = 0;
  for (const tau of rc.taus) {
    let end = at;
    while (end < said.length && said[end].tau === tau.id) end++;
    const own = said.slice(at, end);
    const chars = byTau.has(tau.id) && own.length ? charsOf(project, tau, own) : [];
    for (const m of byTau.get(tau.id) ?? []) {
      const text = headingText(m.text);
      if (text === undefined) continue;
      const k = chars.findIndex(([, z]) => m.location < z);
      const i = k < 0 ? end : at + k;
      const on = next(toDraft, i, said.length);
      const after = on === undefined || inComp[i] === shared.size ? undefined : toDraft.get(on);
      marks.push({ id: m.id, text, n: place(inComp[i]), before: before(after) });
      wordAfter.push(after);
    }
    at = end;
  }

  const anchorOf = (h: number): Anchor => {
    const on = next(toComp, starts[h], words.length);
    if (on === undefined) return { tauId: rc.taus[rc.taus.length - 1].id, location: 0 };
    const i = mustGet(toComp, on, "word"), { tau } = said[i];
    const first = said.findIndex((x) => x.tau === tau);
    if (i === first) return { tauId: tau, location: 0 };
    const clip = mustGet(new Map(rc.taus.map((t) => [t.id, t])), tau, "clip");
    return { tauId: tau, location: charsOf(project, clip, said.filter((x) => x.tau === tau))[i - first][0] };
  };
  return { draft, words, shared, wordAfter, written, marks, anchorOf };
}

/** Where the file line an offset is on starts; before a comment that runs over that start. */
function fileLineStart(md: string, l: DraftModelLine): number {
  const start = (at: number) => md.lastIndexOf("\n", at - 1) + 1;
  let at = start(l.range.start);
  for (const c of [...l.comments].reverse()) if (c.start < at && c.end > at) at = start(c.start);
  return at;
}
const fileLineEnd = (md: string, at: number): number => (md.indexOf("\n", at) < 0 ? md.length : md.indexOf("\n", at));

/** What stands between two words, as the end of the line before a split: trims, comments and dashes
 *  stay; a ` ... ` join and the `>` of a wrapped line go. */
const endOfHalf = (between: string): string => {
  const kept = between.split(/(<!--[\s\S]*?-->|~~[\s\S]*?~~)/).map((s, i) => (i % 2 ? s : s.replace(/\n[ \t]*>?/g, " ").replace(/(^|\s)(?:\.{3,}|…)(?=\s|$)/g, " "))).join("");
  return kept.replace(/[ \t]+/g, " ").trim();
};

/**
 * The draft with the composition's headings: one it lacks is written, one worded otherwise is reworded,
 * one elsewhere is moved as it is written, one the composition has not is taken out. Everything else stays byte
 * for byte, but a line with a marker inside it, which becomes two.
 */
export function followHeadings(p: HeadingPlaces): { draft: string; diffs: HeadingDiff[] } {
  const { draft: md, words, marks, written, wordAfter, shared } = p;
  const { pairs, diffs } = matchHeadings(written, marks);
  if (!diffs.length) return { draft: md, diffs };
  const { headings } = draftModel(md);
  const lineStart = (h: number) => md.lastIndexOf("\n", headings[h].range.start - 1) + 1;
  const lineEnd = (h: number) => fileLineEnd(md, headings[h].range.end);

  const cuts: [number, number][] = [];
  const puts: { at: number; text: string }[] = [];
  const stays = new Map<number, number>(); // marker → the draft heading that is it, where it is
  const text = marks.map((m) => `## ${m.text}`);
  const goes = new Set(headings.keys());
  for (const { written: h, mark, kind } of pairs) {
    if (kind === "moved") { text[mark] = md.slice(lineStart(h), lineEnd(h)).trim(); continue; }
    stays.set(mark, h);
    goes.delete(h);
    if (kind === "same") continue;
    const { start, end } = headings[h].range;
    cuts.push([start, end]);
    puts.push({ at: start, text: marks[mark].text });
  }
  for (const h of goes) {
    const [a, b] = [lineStart(h), lineEnd(h)];
    const blankAfter = /^\n[ \t]*\n/.exec(md.slice(b));
    if (!md.slice(b).trim()) cuts.push([md.slice(0, a).trimEnd().length, b]);
    else if (blankAfter) cuts.push([a, b + blankAfter[0].length]);
    else cuts.push([a, /\n[ \t]*\n$/.test(md.slice(0, a)) || a === 0 ? b + 1 : b]);
  }

  const splits = new Map<number, string[]>(); // the draft word a line is split at → the headings that go there
  marks.forEach((m, j) => {
    if (stays.has(j)) return;
    const word = wordAfter[j];
    const line = word === undefined ? undefined : words[word].line;
    const lineAt = line && fileLineStart(md, line);
    const beside = [...stays].filter(([k]) => marks[k].n === m.n).sort(([a], [b]) => a - b);
    const prev = beside.filter(([k]) => k < j).at(-1)?.[1], following = beside.find(([k]) => k > j)?.[1];
    if (prev !== undefined && (lineAt === undefined || lineStart(prev) > lineAt)) return void puts.push({ at: lineEnd(prev), text: `\n\n${text[j]}` });
    if (word === undefined || line === undefined || lineAt === undefined) return void puts.push({ at: md.trimEnd().length, text: `\n\n${text[j]}` });
    if (following !== undefined && lineStart(following) < lineAt) return void puts.push({ at: lineStart(following), text: `${text[j]}\n\n` });
    let starts = true;
    for (let i = word - 1; i >= 0 && words[i].line === line; i--) if (shared.has(i)) starts = false;
    if (starts) puts.push({ at: lineAt, text: `${text[j]}\n\n` });
    else splits.set(word, [...(splits.get(word) ?? []), text[j]]);
  });

  const pinned = new Set<DraftModelLine>();
  for (const [word, heads] of [...splits].sort(([a], [b]) => a - b)) {
    const { line, k, w } = words[word], b = words[word - 1];
    const start = line.pieces[k].words[w].range.start, end = b.line.pieces[b.k].words[b.w].range.end;
    const tail = endOfHalf(md.slice(end, start));
    // the `{@t}` says where the line's first piece is from, so it stays with it
    let pin = "";
    if (line.anchor && !pinned.has(line)) {
      const { range } = line.anchor;
      pin = ` ${md.slice(range.start, range.end)}`;
      cuts.push([md.slice(0, range.start).trimEnd().length, range.end]);
      pinned.add(line);
    }
    cuts.push([end, start]);
    puts.push({ at: end, text: `${tail && ` ${tail}`}${pin}\n\n${heads.join("\n\n")}\n\n${line.label ? `${line.label.text} ` : ""}` });
  }

  cuts.sort((a, b) => a[0] - b[0]);
  const order = puts.map((x, i) => ({ ...x, i })).sort((a, b) => a.at - b.at || a.i - b.i);
  let out = "", pos = 0;
  const copy = (to: number) => {
    for (const [a, z] of cuts) {
      if (z <= pos || a >= to) continue;
      out += md.slice(pos, Math.max(pos, a));
      pos = Math.min(to, z);
    }
    if (to > pos) out += md.slice(pos, to);
    pos = Math.max(pos, to);
  };
  for (const { at, text: put } of order) { copy(at); out += put; }
  copy(md.length);
  return { draft: out, diffs };
}
