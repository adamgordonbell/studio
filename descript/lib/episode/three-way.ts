/**
 * lib/episode/three-way.ts — whose change is it? A draft and a composition that differ, told apart by
 * the draft they were last in step on.
 *
 * Three texts: the draft on record (in step with the composition then), the draft now, and the record
 * made to say what the composition plays now (a pull into it). What the second has against the first is
 * the writer's (`mine`); what the third has is the composition's (`theirs`). `Moved` says it in a word,
 * and `apply`, `pull` and `check` go by that one.
 *
 * Paragraphs are compared first, for a pull writes whole lines; where both sides changed the same
 * ones, their words are. What cannot be put side by side is a conflict (`both`), never a choice:
 *
 *   the same words changed by both, or words put in where the other took some out
 *   a line one side cut and the other moved: it would come back in its new place, though it was cut
 *   a paragraph put in by both at one spot, for nothing says which is first
 *
 * Both sides with one and the same change is no change to either: it is taken in already.
 *
 * Pure: texts in, text and lists out.
 */

import { diffWords, type DiffHunk } from "../text/word-diff.js";
import { wordKeys } from "../word-key.js";

/** One stretch of paragraphs one side changed: "" where it had none, or has none. */
export interface Change {
  /** 1-based line of the draft now: where the change is, or would go */
  line: number;
  before: string;
  after: string;
}
export interface Conflict {
  line: number;
  before: string;
  mine: string;
  theirs: string;
}
export interface ThreeWay {
  /** the draft now with what is theirs written in; as it is when there is a conflict anywhere */
  draft: string;
  mine: Change[];
  theirs: Change[];
  both: Conflict[];
}

// ─── two sets of changes to one list ─────────────────────────────────────────

type Span = readonly [number, number];
/** A stretch of the base that a side changed, and what each side has there. */
interface Region { base: Span; mine: Span; theirs: Span; by: { mine: boolean; theirs: boolean } }

/** The stretches where either side differs from the base, in order. Changes that overlap are one stretch;
 *  `touching`: so are changes that only meet. */
function regionsOf(base: readonly string[], mine: readonly string[], theirs: readonly string[], touching: boolean): Region[] {
  const of = (side: "mine" | "theirs", now: readonly string[]) => (diffWords(base, now) ?? []).map((h) => ({ ...h, side }));
  const all = [...of("mine", mine), ...of("theirs", theirs)].sort((x, y) => x.a0 - y.a0 || x.a1 - y.a1);
  const groups: { a0: number; a1: number; hunks: typeof all }[] = [];
  for (const h of all) {
    const g = groups.at(-1);
    const meets = g && (touching ? h.a0 <= g.a1 : h.a0 < g.a1 || (h.a0 === g.a1 && g.a0 === g.a1 && h.a0 === h.a1));
    if (meets) { g.a1 = Math.max(g.a1, h.a1); g.hunks.push(h); } else groups.push({ a0: h.a0, a1: h.a1, hunks: [h] });
  }
  const shift = { mine: 0, theirs: 0 }; // how far each side is from the base before the group
  return groups.map(({ a0, a1, hunks }) => {
    const span = (side: "mine" | "theirs"): Span => {
      const from = a0 + shift[side];
      for (const h of hunks as (DiffHunk & { side: string })[]) if (h.side === side) shift[side] += h.b1 - h.b0 - (h.a1 - h.a0);
      return [from, a1 + shift[side]];
    };
    return { base: [a0, a1], mine: span("mine"), theirs: span("theirs"), by: { mine: hunks.some((h) => h.side === "mine"), theirs: hunks.some((h) => h.side === "theirs") } };
  });
}

// ─── paragraphs and words ────────────────────────────────────────────────────

const PIN = /\s*\{@[\d.:]+\}/g;
const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
const unpinned = (text: string): string => squash(text.replace(PIN, ""));
/** The words a paragraph says: no speaker's label, no `{@t}`. */
const said = (text: string): string[] => wordKeys(text.replace(PIN, "").replace(/^\s*>[^:\n]*:/gm, ""));

/** Does a change only say which place on the tape a line means? */
export const onlyPins = ({ before, after }: Pick<Change, "before" | "after">): boolean => unpinned(before) === unpinned(after);

/** The composition's changes an apply of the draft would undo. A `{@t}` a pull would write is none: a line
 *  without one is left playing the place it plays. */
export const byHand = (s: Pick<ThreeWay, "theirs">): Change[] => s.theirs.filter((c) => !onlyPins(c));

/** Which side was edited since the two were last in step: both of them in different places, or some place in
 *  both (a conflict), or nobody can say, for want of a record. */
export type Moved = "neither" | "draft" | "composition" | "both" | "conflict" | "unknown";

export function movedOf(s: Pick<ThreeWay, "mine" | "theirs" | "both">): Exclude<Moved, "unknown"> {
  if (s.both.length) return "conflict";
  const draft = s.mine.length > 0, composition = byHand(s).length > 0;
  return draft && composition ? "both" : draft ? "draft" : composition ? "composition" : "neither";
}

const NEEDS_PULL: Record<Moved, boolean> = { neither: false, draft: false, composition: true, both: true, conflict: true, unknown: false };
/** Has the composition a change the draft has not taken in? Then an apply would undo it. */
export const needsPull = (moved: Moved): boolean => NEEDS_PULL[moved];

/** The words a change took out and put in, as they are written, a stretch each. */
export function wordsChanged({ before, after }: Pick<Change, "before" | "after">): { gone: string[]; added: string[] } {
  const [a, b] = [before, after].map((t) => t.split(/\s+/).filter((w) => w && w !== ">"));
  const key = (w: string) => wordKeys(w).join(" ") || w;
  const hunks = diffWords(a.map(key), b.map(key)) ?? [];
  const of = (ws: string[], spans: Span[]) => spans.filter(([x, y]) => y > x).map(([x, y]) => ws.slice(x, y).join(" "));
  return { gone: of(a, hunks.map((h) => [h.a0, h.a1])), added: of(b, hunks.map((h) => [h.b0, h.b1])) };
}

/** A text as paragraphs, each with the blank lines after it. A label or a heading starts one too. */
function paragraphs(text: string): string[] {
  const out: string[] = [];
  let open = false;
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const blank = !line.trim();
    if (out.length && (blank || (open && !/^\s*[>#]/.test(line)))) out[out.length - 1] += line;
    else out.push(line);
    open = !blank && !/^\s*#/.test(line);
  }
  return out;
}

/** So many words in a row in two paragraphs are the same passage. */
const PASSAGE = 6;

/** Is what one side took out of `before` (it has `after` there) in a paragraph the other side put in? */
function cutAndCarried(before: string[], after: string[], put: string[]): boolean {
  const words = before.flatMap(said), whole = before.map((p) => said(p).join(" "));
  const runs = (diffWords(words, after.flatMap(said)) ?? []).filter((h) => h.a1 > h.a0).map((h) => words.slice(h.a0, h.a1));
  return put.map(said).some((to) => runs.some((run) => {
    if (run.length < PASSAGE) return whole.includes(run.join(" ")) && to.join(" ") === run.join(" ");
    const text = ` ${to.join(" ")} `;
    return run.some((_, i) => i + PASSAGE <= run.length && text.includes(` ${run.slice(i, i + PASSAGE).join(" ")} `));
  }));
}

/** One stretch with the word changes of both sides; undefined when they meet. */
function mergeWords(base: string, mine: string, theirs: string): string | undefined {
  const tokens = (t: string) => t.match(/\S+\s*/g) ?? [];
  // a word that ends a paragraph is not the same word inside one
  const key = (t: string) => t.trim() + (/\n\s*\n/.test(t) ? "¶" : "");
  const [b, m, t] = [base.trimEnd(), mine.trimEnd(), theirs.trimEnd()].map(tokens);
  const regions = regionsOf(b.map(key), m.map(key), t.map(key), true);
  if (regions.some((r) => r.by.mine && r.by.theirs)) return undefined;
  let out = "", at = 0;
  const add = (words: string[]) => { for (const w of words) out += out && !/\s$/.test(out) ? ` ${w}` : w; };
  for (const r of regions) {
    add(m.slice(at, r.mine[0]));
    add(r.by.theirs ? t.slice(...r.theirs) : m.slice(...r.mine));
    [, at] = r.mine;
  }
  add(m.slice(at));
  return out.trimEnd();
}

// ─── the three ───────────────────────────────────────────────────────────────

/** `recorded`: the draft when the two were last in step. `draft`: as it is now. `played`: `recorded` with
 *  what the composition plays now pulled into it. */
export function threeWay(recorded: string, draft: string, played: string): ThreeWay {
  const [base, mine, theirs] = [recorded, draft, played].map(paragraphs);
  const [bk, mk, tk] = [base, mine, theirs].map((ps) => ps.map((p) => p.trimEnd()));
  const lineAt = (i: number) => mine.slice(0, i).join("").split("\n").length;
  const text = (keys: readonly string[]) => keys.join("\n\n");

  const regions = regionsOf(bk, mk, tk, false).map((r) => {
    const [b, m, t] = [bk.slice(...r.base), mk.slice(...r.mine), tk.slice(...r.theirs)];
    const agreed = r.by.mine && r.by.theirs && unpinned(text(m)) === unpinned(text(t));
    return { ...r, b, m, t, agreed, line: lineAt(r.mine[0]) };
  });

  const out: ThreeWay = { draft, mine: [], theirs: [], both: [] };
  const conflict = new Set<(typeof regions)[number]>();
  // cut by one and carried off by the other
  for (const r of regions) {
    for (const q of regions) {
      if (q === r || q.agreed) continue;
      const mineCarried = r.by.theirs && q.by.mine && cutAndCarried(r.b, r.t, q.m.filter((p) => !q.b.includes(p)));
      const theirsCarried = r.by.mine && q.by.theirs && cutAndCarried(r.b, r.m, q.t.filter((p) => !q.b.includes(p)));
      if (!mineCarried && !theirsCarried) continue;
      conflict.add(r).add(q);
      out.both.push({ line: mineCarried ? q.line : r.line, before: text(r.b), mine: text(mineCarried ? q.m : r.m), theirs: text(mineCarried ? r.t : q.t) });
    }
  }

  /** what goes in place of the draft's paragraphs from one to another */
  const writes: { at: Span; put: string }[] = [];
  for (const r of regions) {
    if (conflict.has(r) || r.agreed) continue;
    const change = (side: string[]): Change => ({ line: r.line, before: text(r.b), after: text(side) });
    if (!r.by.theirs || (r.by.mine && onlyPins(change(r.t)))) out.mine.push(change(r.m));
    else if (!r.by.mine) {
      out.theirs.push(change(r.t));
      writes.push({ at: r.mine, put: text(r.t) });
    } else {
      const put = mergeWords(text(r.b), text(r.m), text(r.t));
      if (put === undefined) {
        out.both.push({ line: r.line, before: text(r.b), mine: text(r.m), theirs: text(r.t) });
        continue;
      }
      out.mine.push(change(r.m));
      out.theirs.push(change(r.t));
      writes.push({ at: r.mine, put });
    }
  }
  if (draft === recorded) return { ...out, draft: played };
  if (!writes.length || out.both.length) return out;

  let now = "", at = 0;
  const add = (part: string, apart: boolean) => { if (part) now = now && apart ? `${now.trimEnd()}\n\n${part}` : now + part; };
  let written = false;
  for (const w of writes) {
    add(mine.slice(at, w.at[0]).join(""), written);
    add(w.put, true);
    written = true;
    [, at] = w.at;
  }
  add(mine.slice(at).join(""), true);
  return { ...out, draft: at < mine.length ? now : `${now.trimEnd()}\n` };
}
