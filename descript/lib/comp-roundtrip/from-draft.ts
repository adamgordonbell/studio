/**
 * lib/comp-roundtrip/from-draft.ts — an episode's own draft as the "edited markdown" of a push.
 *
 * `comp-push` applies an edited copy of a `comp-pull` to a composition in place. That copy is a
 * second draft, with a map file that goes stale. An episode already has a draft that is held
 * to its composition word for word (`descript check`, `descript pull`), so the same push can
 * take that file instead: pull the composition in memory for the map, and read the draft as
 * what the composition should play. One draft for the composition's whole life.
 *
 * Two things differ between a draft and a pull, and this is where they are reconciled:
 *
 *   form     a draft line may hold several kept pieces joined by ` ... ` or cut apart by a
 *            `~~trim~~`, start with `... `, end in a `{@t}` anchor, and sit among comments and commented-out lines. The push reads `> Speaker: words`; only what
 *            the build plays of the draft goes through (its kept pieces, read as the build
 *            reads them: `draftModel`), so a struck word stays cut, under the composition's
 *            own spelling of the speaker's name.
 *   lines    the push matches line against line before word against word, and a draft's lines
 *            are not a pull's (a pull breaks at every splice). Handing it the draft's own lines
 *            made an unchanged draft plan a hundred deletions. So the draft is not handed over
 *            as written: its words are compared with the composition's, and only the
 *            differences are written into the PULLED markdown. An unchanged draft is then the
 *            pull itself, byte for byte, and plans nothing.
 *   moves    a plain word diff cannot see a move: a section carried to a new place reads as
 *            deleted there and typed in here, and the common words of the two sections get
 *            paired at random in between. So long runs the draft and the composition share
 *            are found first, wherever they sit (`tiles`); the ones that keep their order are
 *            the unchanged text, the others are moves and are written with the line breaks
 *            they had, so the push recognises its own lines in a new place.
 *   bare     a bare paragraph is the unlabelled speaker's, when a sequence has one (lib/episode/sources.ts).
 *   takes    a line's words may be on the tape several times, so a new line is written
 *            with the place the build would give it (`{@t}`), and so is one whose pin names another
 *            place than is played. A line that fits several places is refused.
 *   headings are the draft's alone, where the draft has them. (`planDraft` places their markers by the
 *            draft itself, which also has the lines a pull has no words for.)
 *   fillers  a draft keeps its "um"s and `remove-fillers` cuts them from the composition; the
 *            check allows exactly that. Read literally, every one would be a word to restore,
 *            and each apply would undo the filler pass. So a filler the draft has and the
 *            composition does not play, with nothing else different around it, is left out. So is one
 *            beside a new word or a cut, when the draft had it the last time the two were in step
 *            (`recorded`): it was cut from the composition then already.
 */

import { heaviestChain } from "../heaviest-chain.js";
import { diffWords } from "../text/word-diff.js";
import { pieceKey } from "../episode/takes.js";
import { tokenKey, wordKeys } from "../word-key.js";
import type { LinePart } from "../episode/apart-lines.js";
import { parseEdited } from "./push.js";
import { draftModel } from "../build/draft-model.js";
import { pushTo } from "../maps.js";

export interface DraftAsPush {
  /** the pulled markdown with the draft's differences written in, ready for planPush */
  markdown: string;
  /** places where the draft and the composition differ (fillers left cut not counted) */
  differences: number;
  /** fillers the draft keeps that the composition has cut: left that way */
  fillersLeft: number;
  /** words the draft has that the composition does not play anywhere: applying brings them
   *  back from the recording. (Words that only moved are not listed, nor a line that is text in the
   *  composition: that asks for its recording.) */
  restores: { sp: string; words: string[] }[];
  /** lines none of which the composition plays, that go in whole from the place they mean (`at`, source seconds) */
  added: { line: number; words: string[]; at: number }[];
  /** the draft lines (1-based) with a piece that goes in at the place it means */
  placed: number[];
  /** lines played from another place than their `{@t}` says */
  retakes: { line: number; words: string[]; at: number }[];
  /** new lines that no one place on the tape is meant by (1-based lines), and why */
  unplaced: { line: number; words: string[]; why: string }[];
  /** draft speakers the composition has no words from */
  unknownSpeakers: string[];
}

/** What the composition has beside clips of the episode's sources. */
export interface Beside {
  /** the pull's words they play, by index: written back where they are, never taken out */
  words: ReadonlySet<number>;
  /** the draft's words they are heard saying: not looked for on the tape. The rest of such a line is */
  said: readonly LinePart[];
  /** the draft lines (1-based) that are text in the composition */
  asText: ReadonlySet<number>;
}

/** Which places on the tape a draft's lines mean (takes.ts). */
export interface MeantPlaces {
  /** the unlabelled speaker's voice as the pull writes it, when a sequence has one */
  unlabelled?: string;
  /** where each piece (`pieceKey`) is meant to play from, source seconds (`meantTakes`) */
  at: ReadonlyMap<string, number>;
  /** why a piece has no such place */
  why: ReadonlyMap<string, string>;
  /** the pieces the composition plays from another place than a `{@t}` in the draft names */
  retake: ReadonlySet<string>;
}

export interface Tok {
  sp: string;
  t: string;
  n: string;
  /** which draft line the word is on (index among the draft's lines), and which kept piece
   *  (counted across the draft): a ` ... ` or a `~~trim~~` between two words starts a new one */
  dl?: number;
  pc?: number;
  /** the piece it is in, by its place in the file (`pieceKey`), and the 1-based line */
  piece?: string;
  line?: number;
  /** its piece's index among the draft's segments: what a heading stands before */
  seg?: number;
  /** its piece is the one a `{@t}` names the place of */
  pinned?: boolean;
}

/** A draft's tape words in order, under the composition's spelling of each speaker: what the
 *  build plays of it (`draftModel`'s kept pieces), so a `~~struck~~` word, a comment, an anchor
 *  and a commented-out line are not words. */
export function draftWords(draft: string, name: Map<string, string>, unknown: Set<string>, voice?: string): Tok[] {
  const out: Tok[] = [];
  let pc = 0;
  for (const [dl, l] of draftModel(draft).lines.entries()) {
    const label = l.kind === "quote" ? l.speaker : voice;
    if (label === undefined) continue; // a bare paragraph, with no sequence unlabelled: text, not tape
    const sp = l.kind === "quote" ? name.get(label.toLowerCase()) : label;
    if (!sp) unknown.add(label);
    for (const [k, p] of l.pieces.entries()) {
      pc++;
      for (const t of p.text.split(/\s+/).filter(Boolean)) {
        const n = tokenKey(t);
        if (n) out.push({ sp: sp ?? label, t, n, dl, pc, piece: pieceKey(l.first - 1, k), line: l.first, seg: p.seg, pinned: k === 0 && !!l.anchor });
      }
    }
  }
  return out;
}

/** Shortest shared run that counts as "the same passage" wherever it sits. */
const TILE = 6;

/**
 * For each draft word, the composition word it is (or -1: the composition does not play it).
 * The lines played whole first, so no neighbour takes a word of one; then long shared runs, in any
 * order; then, between the runs that kept their order, the short matches a plain diff finds.
 * `line`: per draft word, the line it is on.
 */
function mapWords(dk: string[], ck: string[], line: readonly unknown[], lineStart: boolean[]): Int32Array {
  const m = new Int32Array(dk.length).fill(-1);
  const usedC = new Uint8Array(ck.length);
  // every maximal shared run of TILE or more words
  const where = new Map<string, number[]>();
  for (let p = 0; p + TILE <= ck.length; p++) {
    const g = ck.slice(p, p + TILE).join(" ");
    pushTo(where, g, p);
  }
  const placesOf = (i: number) => where.get(dk.slice(i, i + TILE).join(" ")) ?? [];
  type Run = { d: number; c: number; len: number };
  const tiles: Run[] = [];
  /** the stretches of a run that are free on both sides */
  const claim = (r: Run) => {
    for (let a = 0, b: number; a < r.len; a = b + 1) {
      for (b = a; b < r.len && m[r.d + b] < 0 && !usedC[r.c + b]; b++);
      if (b - a < TILE) continue;
      for (let k = a; k < b; k++) {
        m[r.d + k] = r.c + k;
        usedC[r.c + k] = 1;
      }
      tiles.push({ d: r.d + a, c: r.c + a, len: b - a });
    }
  };
  // a line played whole, in one place; one the draft has twice is told apart by what is around it
  const whole = new Map<number, Run[]>();
  for (let i = 0, end: number; i < dk.length; i = end) {
    for (end = i + 1; end < dk.length && line[end] === line[i]; end++);
    const len = end - i, at = len < TILE ? [] : placesOf(i).filter((p) => dk.slice(i, end).every((w, k) => ck[p + k] === w));
    if (at.length === 1) pushTo(whole, at[0], { d: i, c: at[0], len });
  }
  for (const [r, twin] of whole.values()) if (!twin) claim(r);
  const runs: Run[] = [];
  for (let i = 0; i + TILE <= dk.length; i++) {
    for (const p of placesOf(i)) {
      if (i > 0 && p > 0 && dk[i - 1] === ck[p - 1]) continue; // not where this run starts
      let len = TILE;
      while (i + len < dk.length && p + len < ck.length && dk[i + len] === ck[p + len]) len++;
      runs.push({ d: i, c: p, len });
    }
  }
  // longest first; on a tie the one that stays nearest its place
  runs.sort((x, y) => y.len - x.len || Math.abs(x.d - x.c) - Math.abs(y.d - y.c));
  runs.forEach(claim);
  // the tiles that keep their order are the text in place
  tiles.sort((x, y) => x.d - y.d);
  const chain = heaviestChain(tiles, (t, before) => before.c + before.len <= t.c, (t) => t.len).map((i) => tiles[i]);
  // the short matches, by a plain diff over what no tile claimed, inside a window of each side
  const fill = (d0: number, d1: number, c0: number, c1: number, atMost = Infinity) => {
    const di: number[] = [], ci: number[] = [];
    for (let i = d0; i < d1; i++) if (m[i] < 0) di.push(i);
    for (let p = c0; p < c1; p++) if (!usedC[p]) ci.push(p);
    if (!di.length || !ci.length || ci.length > atMost) return; // a wide window of loose words is not "between neighbours"
    const hunks = diffWords(di.map((i) => dk[i]), ci.map((p) => ck[p])) ?? [{ a0: 0, a1: di.length, b0: 0, b1: ci.length }];
    let x = 0, y = 0;
    const pair = (n: number) => { for (let k = 0; k < n; k++) { m[di[x + k]] = ci[y + k]; usedC[ci[y + k]] = 1; } };
    for (const h of hunks) {
      pair(h.a0 - x);
      x = h.a1;
      y = h.b1;
    }
    pair(di.length - x);
  };
  // first between neighbours that are neighbours on both sides (so the odd word between two
  // lines of a passage that moved travels with it), then between the tiles that kept their order
  const ends = [{ d: 0, c: 0, len: 0 }, ...tiles, { d: dk.length, c: ck.length, len: 0 }];
  for (let i = 0; i + 1 < ends.length; i++) {
    const a = ends[i], b = ends[i + 1];
    if (b.c >= a.c + a.len) fill(a.d + a.len, b.d, a.c + a.len, b.c, 40);
  }
  let d0 = 0, c0 = 0;
  for (const t of [...chain, { d: dk.length, c: ck.length, len: 0 }]) {
    fill(d0, t.d, c0, t.c);
    d0 = t.d + t.len;
    c0 = t.c + t.len;
  }
  // A tile runs on for as long as the words agree, which can be one word too far: two
  // passages that both open "So …" and the tile before them takes the wrong "So". Where a
  // word sits at the end of its run, and the composition has the same word free right in
  // front of what follows it in the draft, at the start of a pulled line, it belongs there. Only
  // within a draft line: one that ends in a played "right?" keeps it, though the clip of the next
  // line was dragged back onto another "right?".
  for (let changed = true; changed; ) {
    changed = false;
    for (let j = 0; j + 1 < dk.length; j++) {
      const next = m[j + 1];
      if (next <= 0 || usedC[next - 1] || ck[next - 1] !== dk[j] || !lineStart[next - 1]) continue;
      if (m[j] >= 0 && (m[j] + 1 === next || line[j] !== line[j + 1])) continue;
      if (m[j] >= 0) usedC[m[j]] = 0;
      m[j] = next - 1;
      usedC[next - 1] = 1;
      changed = true;
    }
  }
  return m;
}

/** `pulled` is the composition's own markdown (pullComp(...).markdown). `recorded`: the draft the two were
 *  last in step with, when it is known (lib/episode/step-record.ts). */
export function draftAsPush(draft: string, pulled: string, fillers: ReadonlySet<string>, meant?: MeantPlaces, apart: Beside = { words: new Set(), said: [], asText: new Set() }, recorded?: string): DraftAsPush {
  // the pull: its words in order, each knowing its line
  const comp: (Tok & { line: number; first: boolean })[] = [];
  const name = new Map<string, string>();
  parseEdited(pulled).forEach((l, line) => {
    if (l.kind === "h") return;
    if (!name.has(l.sp.toLowerCase())) name.set(l.sp.toLowerCase(), l.sp);
    l.toks.forEach((t, k) => comp.push({ sp: l.sp, t: t.t, n: t.n, line, first: k === 0 }));
  });

  const unknown = new Set<string>();
  const inLine = new Map<number, number>(); // line → how many of its words are read
  const dw = draftWords(draft, name, unknown, meant?.unlabelled).filter(({ line = 0, t }) => {
    const at = inLine.get(line) ?? 0;
    inLine.set(line, at + wordKeys(t).length);
    return !apart.said.some((p) => p.line === line && at >= p.from && at < p.to);
  });
  const key = (w: Tok) => `${w.sp.toLowerCase()}|${w.n}`;
  /** `but`: draft words that are none of the composition's. */
  const mapped = (but?: ReadonlySet<number>) =>
    mapWords(dw.map((w, i) => (but?.has(i) ? "-" : key(w))), comp.map((w, i) => (apart.words.has(i) ? "" : key(w))), dw.map((w) => w.dl), comp.map((w) => w.first));
  let m = mapped();

  // the draft's headings, by the word each stands before
  const headAt = new Map<number, string[]>();
  draftModel(draft).segments.forEach((s, i) => {
    if (s.type !== "heading") return;
    const at = dw.findIndex((w) => (w.seg ?? 0) > i);
    pushTo(headAt, at < 0 ? dw.length : at, s.text);
  });
  const between = (a: number, b: number) => { for (let i = a; i < b; i++) if (headAt.has(i)) return true; return false; };

  // Pieces that name a place and are not played, or not from there: each goes in whole, from that place.
  // A few of its words found loose elsewhere in the composition are not it.
  const wanted = new Map<string, { from: number; to: number; at: number | undefined; missing: boolean }>();
  if (meant) {
    for (let i = 0; i < dw.length; ) {
      const { piece = "" } = dw[i];
      let e = i;
      while (e + 1 < dw.length && dw[e + 1].piece === piece) e++;
      const played = m.subarray(i, e + 1).filter((c) => c >= 0).length;
      const missing = played * 2 <= e + 1 - i;
      const names = meant.at.has(piece) || meant.why.has(piece);
      if (missing ? names : meant.retake.has(piece)) {
        if (!dw.slice(i, e + 1).every((w) => fillers.has(w.n))) {
          wanted.set(piece, { from: i, to: e, at: meant.at.get(piece), missing });
        }
      }
      i = e + 1;
    }
    // the words found for such a piece are the other lines' to have
    if (wanted.size) m = mapped(new Set([...wanted.values()].flatMap((w) => Array.from({ length: w.to - w.from + 1 }, (_, k) => w.from + k))));
  }
  const lineIsNew = (i: number) => dw.every((w, k) => w.dl !== dw[i].dl || m[k] < 0);
  const added: DraftAsPush["added"] = [], retakes: DraftAsPush["retakes"] = [], unplaced: DraftAsPush["unplaced"] = [];
  const placed = new Set<number>();
  const asked = new Set<number>(); // words that are asked about, as any the composition does not play
  for (const [piece, w] of wanted) {
    const { line = 0 } = dw[w.from];
    const words = dw.slice(w.from, w.to + 1).map((x) => x.t);
    if (w.at === undefined) {
      unplaced.push({ line, words, why: meant?.why.get(piece) ?? "not on the tape" });
      continue;
    }
    if (!w.missing) {
      retakes.push({ line, words, at: w.at });
      continue;
    }
    placed.add(line);
    if (lineIsNew(w.from)) added.push({ line, words, at: w.at });
    if (!apart.asText.has(line)) for (let i = w.from; i <= w.to; i++) asked.add(i);
  }

  // the draft's words that it had when the two were last in step
  const had = recorded === undefined ? undefined : (() => {
    const was = draftWords(recorded, name, new Set(), meant?.unlabelled);
    return mapWords(dw.map(key), was.map(key), dw.map((w) => w.dl), was.map((w, i) => w.dl !== was[i - 1]?.dl));
  })();
  const cutBefore = (i: number) => !!had && had[i] >= 0 && fillers.has(dw[i].n) && !wanted.has(dw[i].piece ?? "");

  // stretches of draft words the composition does not play: fillers it cut, or words to bring back
  const restores: { sp: string; words: string[] }[] = [];
  const skip = new Uint8Array(dw.length);
  let fillersLeft = 0;
  for (let i = 0; i < dw.length; ) {
    if (m[i] >= 0) { i++; continue; }
    let e = i;
    while (e + 1 < dw.length && m[e + 1] < 0) e++;
    const before = i > 0 ? m[i - 1] : -1, after = e + 1 < dw.length ? m[e + 1] : comp.length;
    // fillers the composition cut on purpose, with nothing else gone at that spot: not words to restore
    if (dw.slice(i, e + 1).every((w) => fillers.has(w.n)) && after === before + 1) {
      fillersLeft++;
      for (let k = i; k <= e; k++) skip[k] = 1;
    } else {
      let from = i, to = e;
      while (from <= to && cutBefore(from)) skip[from++] = 1;
      while (to >= from && cutBefore(to)) skip[to--] = 1;
      if (from > i || to < e) fillersLeft++;
      for (let a = from; a <= to; ) {
        let b = a;
        while (b + 1 <= to && dw[b + 1].sp === dw[a].sp) b++;
        const back = dw.slice(a, b + 1).filter((w, k) => !wanted.has(w.piece ?? "") || asked.has(a + k));
        if (back.length) restores.push({ sp: dw[a].sp, words: back.map((w) => w.t) });
        a = b + 1;
      }
    }
    i = e + 1;
  }

  // Write the draft's words out in the draft's order, as the pull would have written them: a
  // word the composition plays keeps the pull's spelling and its line (a later word of the
  // same pulled line carries on that line; anything else starts one); words coming back sit
  // inside a line when both neighbours are of that line, and on their own line otherwise.
  const out: string[] = [];
  let cur: { sp: string; words: string[] } | null = null;
  const flush = () => {
    if (cur?.words.length) out.push(`> ${cur.sp}: ${cur.words.join(" ")}`, "");
    cur = null;
  };
  // A restored word and its neighbour on one line, from two kept pieces of one draft line: the
  // draft cuts between them, so the line says so with ` ... ` (the push reads it as a cut and
  // does not join the restored words to the clip across it). A draft line break is not a cut.
  let lastDi = -1;
  const say = (sp: string, t: string, brk: boolean, di: number, restoredNow: boolean) => {
    if (brk || cur?.sp !== sp) {
      flush();
      cur = { sp, words: [] };
    } else if (lastDi >= 0 && (restoredNow || m[lastDi] < 0) && dw[lastDi].dl === dw[di].dl && dw[lastDi].pc !== dw[di].pc) cur.words.push("...");
    cur.words.push(t);
    lastDi = di;
  };
  const heads = (i: number) => {
    const at = headAt.get(i);
    if (!at) return;
    flush();
    joinedNext = false;
    for (const text of at) out.push(`## ${text}`, "");
  };
  // Words of clips that are not the draft's, by the word played before them that stays (-1: none does).
  const kept = new Map<number, number[]>();
  {
    const stays = new Set(m);
    let before = -1;
    comp.forEach((_, i) => {
      if (apart.words.has(i)) pushTo(kept, before, i);
      else if (stays.has(i)) before = i;
    });
  }
  const sayKept = (after: number) => {
    const at = kept.get(after);
    if (!at) return;
    flush();
    joinedNext = false;
    at.forEach((i, k) => {
      if (k && comp[i].line !== comp[at[k - 1]].line) flush();
      cur ??= { sp: comp[i].sp, words: [] };
      cur.words.push(comp[i].t);
    });
    flush();
    last = -1;
    if (at[0] === expect) expect = at[at.length - 1] + 1;
  };
  let last = -1; // the composition word written last (-1: none, or a restored word on its own line)
  let differences = 0, expect = 0;
  let joinedNext = false; // the restored words just written begin the next played word's line
  sayKept(-1);
  for (let i = 0; i < dw.length; i++) {
    heads(i);
    if (skip[i]) continue;
    const c = m[i];
    const take = wanted.get(dw[i].piece ?? "");
    if (take) {
      // a line of its own that names its take: the push looks nowhere else for it
      flush();
      if (take.at !== undefined) out.push(`> ${dw[i].sp}: ${dw.slice(take.from, take.to + 1).map((w) => w.t).join(" ")} {@${take.at.toFixed(3)}}`, "");
      differences++;
      joinedNext = false;
      last = -1;
      i = take.to;
      continue;
    }
    if (c >= 0) {
      if (c !== expect) differences++;
      const carriesOn = !headAt.has(i) && (last >= 0 && comp[last].line === comp[c].line && c > last || joinedNext);
      joinedNext = false;
      say(comp[c].sp, comp[c].t, !carriesOn, i, false);
      last = c;
      expect = c + 1;
      sayKept(c);
    } else {
      let e = i;
      while (e + 1 < dw.length && m[e + 1] < 0 && !skip[e + 1] && !headAt.has(e + 1) && !wanted.has(dw[e + 1].piece ?? "")) e++;
      let next = e + 1; // the word written after them
      while (next < dw.length && skip[next]) next++;
      const after = next < dw.length ? m[next] : -1;
      const inside = !between(i, next + 1) && last >= 0 && after > last && comp[last].line === comp[after].line && dw.slice(i, e + 1).every((w) => w.sp === comp[last].sp);
      // Words added at the edge of a line go on the line of the played word they touch, when it
      // is the same speaker's: on a line of their own they lose their neighbour, and the push
      // then places them as free text (a "Yeah," taken from another minute, or a whole pulled
      // line "Yeah," moved in from elsewhere). With the neighbour on their line, the push takes
      // them from right against its clip (push.ts: adjacentSpan). The neighbour on the same
      // draft line wins; otherwise the word after them.
      const sp = dw[i].sp;
      const one = dw.slice(i, e + 1).every((w) => w.sp === sp);
      const canNext = !inside && !between(e + 1, next + 1) && one && after >= 0 && comp[after].sp === sp;
      const canPrev = !inside && !headAt.has(i) && one && last >= 0 && comp[last].sp === sp && (cur as { sp: string } | null)?.sp === sp;
      const prevSameLine = canPrev && i > 0 && dw[i - 1].dl === dw[i].dl;
      const nextSameLine = canNext && dw[next].dl === dw[e].dl;
      const joinNext = canNext && (nextSameLine || !prevSameLine || !canPrev);
      const joinPrev = canPrev && !joinNext;
      differences++;
      dw.slice(i, e + 1).forEach((w, k) => say(w.sp, w.t, !inside && !joinPrev && k === 0, i + k, true));
      if (joinNext) joinedNext = true;
      if (!inside) last = -1;
      i = e;
    }
  }
  if (expect !== comp.length) differences++;
  flush();
  heads(dw.length);
  return { markdown: out.join("\n"), differences, fillersLeft, restores, added, placed: [...placed], retakes, unplaced, unknownSpeakers: [...unknown] };
}
