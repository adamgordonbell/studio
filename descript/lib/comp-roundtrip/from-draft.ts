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
 *            `~~trim~~`, start with `... `, end in a `{@t}` anchor, and sit among narration,
 *            comments and commented-out lines. The push reads `> Speaker: words`; only what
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
 *   narration a bare paragraph is the narration's, once it is recorded (lib/episode/sources.ts).
 *            Its words may be on the tape several times, so a new one is written with the take the
 *            draft means (`{@t}`).
 *   pins     a line of any source whose pin names another place than is played, or that is new and has
 *            a pin, is written with that place. A new interview line with none goes in as the push finds
 *            it: beside its neighbours, else at the place nearest the line before.
 *   headings stand where the draft has them (one only the composition has stays put). The push
 *            moves and rewords markers; it adds none.
 *   fillers  a draft keeps its "um"s and `remove-fillers` cuts them from the composition; the
 *            check allows exactly that. Read literally, every one would be a word to restore,
 *            and each apply would undo the filler pass. So a filler the draft has and the
 *            composition does not play, with nothing else different around it, is left out.
 */

import { diffWords } from "../text/word-diff.js";
import { pieceKey } from "../episode/takes.js";
import { tokenKey } from "../word-key.js";
import { pairHeadings, parseEdited } from "./push.js";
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
   *  back from the recording. (Words that only moved are not listed.) */
  restores: { sp: string; words: string[] }[];
  /** narration paragraphs none of which the composition plays: new lines, whose take the draft says
   *  (`at`, source seconds). Not `restores`: a paragraph recorded and written is how narration arrives. */
  added: { line: number; words: string[]; at: number }[];
  /** lines played from another place than their `{@t}` says */
  retakes: { line: number; words: string[]; at: number }[];
  /** new narration, or a new line with a `{@t}`, that no one place on the tape is meant by (1-based
   *  lines), and why */
  unplaced: { line: number; words: string[]; why: string }[];
  /** draft speakers the composition has no words from */
  unknownSpeakers: string[];
}

/** What in the composition is not the draft's to change: clips of no source of the episode. */
export interface NotTheDrafts {
  /** the pull's words they play, by index: written back where they are, never taken out */
  words: ReadonlySet<number>;
  /** the draft lines (1-based) they are heard saying: not looked for on the tape */
  lines: ReadonlySet<number>;
}

/** Which places on the tape a draft's lines mean (takes.ts). */
export interface MeantPlaces {
  /** the narration's voice as the pull writes it, once there is a narration: a bare paragraph's */
  narrator?: string;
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
    if (label === undefined) continue; // narration with no recording: text, not tape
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
 * Long shared runs first, in any order; then, between the runs that kept their order, the
 * short matches a plain diff finds.
 */
function mapWords(dk: string[], ck: string[], lineStart: boolean[]): Int32Array {
  const m = new Int32Array(dk.length).fill(-1);
  const usedC = new Uint8Array(ck.length);
  // every maximal shared run of TILE or more words
  const where = new Map<string, number[]>();
  for (let p = 0; p + TILE <= ck.length; p++) {
    const g = ck.slice(p, p + TILE).join(" ");
    pushTo(where, g, p);
  }
  const runs: { d: number; c: number; len: number }[] = [];
  for (let i = 0; i + TILE <= dk.length; i++) {
    for (const p of where.get(dk.slice(i, i + TILE).join(" ")) ?? []) {
      if (i > 0 && p > 0 && dk[i - 1] === ck[p - 1]) continue; // not where this run starts
      let len = TILE;
      while (i + len < dk.length && p + len < ck.length && dk[i + len] === ck[p + len]) len++;
      runs.push({ d: i, c: p, len });
    }
  }
  // longest first; on a tie the one that stays nearest its place
  runs.sort((x, y) => y.len - x.len || Math.abs(x.d - x.c) - Math.abs(y.d - y.c));
  const tiles: { d: number; c: number; len: number }[] = [];
  for (const r of runs) {
    // trim to what is still free on both sides
    let a = 0, b = r.len;
    while (a < b && (m[r.d + a] >= 0 || usedC[r.c + a])) a++;
    while (b > a && (m[r.d + b - 1] >= 0 || usedC[r.c + b - 1])) b--;
    let free = true;
    for (let k = a; k < b && free; k++) free = m[r.d + k] < 0 && !usedC[r.c + k];
    if (!free || b - a < TILE) continue;
    for (let k = a; k < b; k++) {
      m[r.d + k] = r.c + k;
      usedC[r.c + k] = 1;
    }
    tiles.push({ d: r.d + a, c: r.c + a, len: b - a });
  }
  // the tiles that keep their order (the heaviest increasing chain) are the text in place
  tiles.sort((x, y) => x.d - y.d);
  const best = tiles.map((t) => t.len), prev = tiles.map(() => -1);
  let end = -1;
  tiles.forEach((t, i) => {
    for (let j = 0; j < i; j++) if (tiles[j].c + tiles[j].len <= t.c && best[j] + t.len > best[i]) { best[i] = best[j] + t.len; prev[i] = j; }
    if (end < 0 || best[i] > best[end]) end = i;
  });
  const chain: { d: number; c: number; len: number }[] = [];
  for (let i = end; i >= 0; i = prev[i]) chain.unshift(tiles[i]);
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
  // front of what follows it in the draft, at the start of a pulled line, it belongs there.
  for (let changed = true; changed; ) {
    changed = false;
    for (let j = 0; j + 1 < dk.length; j++) {
      const next = m[j + 1];
      if (next <= 0 || usedC[next - 1] || ck[next - 1] !== dk[j] || !lineStart[next - 1]) continue;
      if (m[j] >= 0 && m[j] + 1 === next) continue;
      if (m[j] >= 0) usedC[m[j]] = 0;
      m[j] = next - 1;
      usedC[next - 1] = 1;
      changed = true;
    }
  }
  return m;
}

/** `pulled` is the composition's own markdown (pullComp(...).markdown). */
export function draftAsPush(draft: string, pulled: string, fillers: ReadonlySet<string>, meant?: MeantPlaces, apart: NotTheDrafts = { words: new Set(), lines: new Set() }): DraftAsPush {
  // the pull: its words in order, each knowing its line, and its headings by the word they precede
  const pulledHeads: { text: string; at: number }[] = [];
  const comp: (Tok & { line: number; first: boolean })[] = [];
  const name = new Map<string, string>();
  parseEdited(pulled).forEach((l, line) => {
    if (l.kind === "h") pulledHeads.push({ text: l.text, at: comp.length });
    else {
      if (!name.has(l.sp.toLowerCase())) name.set(l.sp.toLowerCase(), l.sp);
      l.toks.forEach((t, k) => comp.push({ sp: l.sp, t: t.t, n: t.n, line, first: k === 0 }));
    }
  });

  const unknown = new Set<string>();
  const dw = draftWords(draft, name, unknown, meant?.narrator).filter((w) => !apart.lines.has(w.line ?? 0));
  const key = (w: Tok) => `${w.sp.toLowerCase()}|${w.n}`;
  const m = mapWords(dw.map(key), comp.map((w, i) => (apart.words.has(i) ? "" : key(w))), comp.map((w) => w.first));

  // the draft's headings, by the word each stands before
  const headAt = new Map<number, string[]>();
  draftModel(draft).segments.forEach((s, i) => {
    if (s.type !== "heading") return;
    const at = dw.findIndex((w) => (w.seg ?? 0) > i);
    pushTo(headAt, at < 0 ? dw.length : at, s.text);
  });
  // …and those of the composition that the draft has not: they stay where they are, before the first
  // word still played after them
  {
    const inDraft = [...headAt.values()].flat();
    const paired = new Set(pairHeadings(pulledHeads.map((h) => h.text), inDraft).map(([i]) => i));
    for (const [i, h] of [...pulledHeads.entries()].reverse()) {
      if (paired.has(i)) continue;
      let next = h.at;
      while (next < comp.length && !m.includes(next)) next++;
      const at = next < comp.length ? m.indexOf(next) : dw.length;
      headAt.set(at, [h.text, ...(headAt.get(at) ?? [])]);
    }
  }
  const between = (a: number, b: number) => { for (let i = a; i < b; i++) if (headAt.has(i)) return true; return false; };

  // Pieces that name a place and are not played, or not from there: each goes in whole, from that place.
  // A few of its words found loose elsewhere in the composition are not it. All narration names one.
  const narrated = (w: Tok) => w.sp === meant?.narrator;
  const wanted = new Map<string, { from: number; to: number; at: number | undefined; missing: boolean }>();
  if (meant) {
    for (let i = 0; i < dw.length; ) {
      const { piece = "" } = dw[i];
      let e = i;
      while (e + 1 < dw.length && dw[e + 1].piece === piece) e++;
      const played = m.subarray(i, e + 1).filter((c) => c >= 0).length;
      const missing = played * 2 < e + 1 - i;
      const names = narrated(dw[i]) || (dw[i].pinned && (meant.at.has(piece) || meant.why.has(piece)));
      if (missing ? names : meant.retake.has(piece)) {
        if (!dw.slice(i, e + 1).every((w) => fillers.has(w.n))) {
          m.fill(-1, i, e + 1);
          wanted.set(piece, { from: i, to: e, at: meant.at.get(piece), missing });
        }
      }
      i = e + 1;
    }
  }
  const lineIsNew = (i: number) => dw.every((w, k) => w.dl !== dw[i].dl || m[k] < 0);
  const added: DraftAsPush["added"] = [], retakes: DraftAsPush["retakes"] = [], unplaced: DraftAsPush["unplaced"] = [];
  const asked = new Set<number>(); // words that are asked about, as any the composition does not play
  for (const [piece, w] of wanted) {
    const { line = 0 } = dw[w.from];
    const words = dw.slice(w.from, w.to + 1).map((x) => x.t);
    if (w.at === undefined) unplaced.push({ line, words, why: meant?.why.get(piece) ?? "not on the tape" });
    else if (!w.missing) retakes.push({ line, words, at: w.at });
    else if (narrated(dw[w.from]) && lineIsNew(w.from)) added.push({ line, words, at: w.at });
    else for (let i = w.from; i <= w.to; i++) asked.add(i);
  }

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
      for (let a = i; a <= e; ) {
        let b = a;
        while (b + 1 <= e && dw[b + 1].sp === dw[a].sp) b++;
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
      const after = e + 1 < dw.length ? m[e + 1] : -1;
      const inside = !between(i, e + 2) && last >= 0 && after > last && comp[last].line === comp[after].line && dw.slice(i, e + 1).every((w) => w.sp === comp[last].sp);
      // Words added at the edge of a line go on the line of the played word they touch, when it
      // is the same speaker's: on a line of their own they lose their neighbour, and the push
      // then places them as free text (a "Yeah," taken from another minute, or a whole pulled
      // line "Yeah," moved in from elsewhere). With the neighbour on their line, the push takes
      // them from right against its clip (push.ts: adjacentSpan). The neighbour on the same
      // draft line wins; otherwise the word after them.
      const sp = dw[i].sp;
      const one = dw.slice(i, e + 1).every((w) => w.sp === sp);
      const canNext = !inside && !headAt.has(e + 1) && one && after >= 0 && comp[after].sp === sp;
      const canPrev = !inside && !headAt.has(i) && one && last >= 0 && comp[last].sp === sp && (cur as { sp: string } | null)?.sp === sp;
      const prevSameLine = canPrev && i > 0 && dw[i - 1].dl === dw[i].dl;
      const nextSameLine = canNext && dw[e + 1].dl === dw[e].dl;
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
  return { markdown: out.join("\n"), differences, fillersLeft, restores, added, retakes, unplaced, unknownSpeakers: [...unknown] };
}
