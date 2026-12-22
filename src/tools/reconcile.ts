// reconcile: carry a script's anchors and cues across a re-cut (script.md, or <script>.md in a new-layout project).
//
// It began as one project's reconcile script. After a new cut (words removed in
// Descript, a few said differently) and a fresh transcript, the old words still carry everything:
// every `**anchor**` and the `> [n]:` cues under it. This lines the script's words up with the new
// transcript's (LCS over normalised words, like sync) and rewrites each paragraph in place:
//   - a word that survived stays, with the script's spelling where the transcript heard it
//     differently ("Docker" / "Dakar", "Gordon Bell" / "Gord-Bell.");
//   - a cut word goes, and with it the markers of an anchor whose every word was cut and the cues
//     that pointed at that anchor — reported, never moved onto whatever is said there now;
//   - a range anchor that lost its first or last word survives on its surviving words (reported);
//   - new words are written in plain, where they are said, outside the anchors around them;
//   - the paragraph's `[n]` numbers follow the compiler's numbering of the rewritten text.
// Paragraphs whose words are unchanged are left byte for byte, so reconciling a script against the
// transcript it already matches is a no-op.
//
// The new transcript is the composition transcript (out/source-transcript.json through edits=/cuts=,
// as compile reads it), not out/transcript.json: that one is sync's output, the OLD script's words
// laid onto the timings, so after a re-cut it still says what the old script said.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parse } from "../compiler/parse";
import { loadCompositionTranscript, normalizeWord } from "../compiler/sync";
import { isDeckSrc } from "../deck/materialize";
import { clockHundredths } from "../lib/clock";
import { astRows, layoutRow, scanRows, type RowAnchor, type RowLayout } from "./add-cue";
import { getOutDir } from "../paths";
import { isNewLayout, loadScript, scriptFor } from "../project";
import { syncWordsSidecar } from "../sidecars";

export class ReconcileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReconcileError";
  }
}

/** A spoken word with its time: a transcript caption or a timeline token. */
export interface TimedWord {
  text: string;
  startMs: number;
}

/**
 * The words of a parsed timeline.json (`{tokens: [...]}`) or transcript.json (an array of captions),
 * trimmed, without the entries that normalise to nothing (the compiler skips those too).
 */
export function timedWords(json: unknown): TimedWord[] {
  let list: unknown;
  if (Array.isArray(json)) list = json;
  else if (json && typeof json === "object" && Array.isArray((json as { tokens?: unknown }).tokens)) {
    list = (json as { tokens: unknown }).tokens;
  } else throw new ReconcileError("Expected a timeline.json ({tokens: […]}) or a transcript.json (an array of words)");
  const out: TimedWord[] = [];
  for (const item of list as unknown[]) {
    if (!item || typeof item !== "object") continue;
    const { text, startMs } = item as { text?: unknown; startMs?: unknown };
    if (typeof text !== "string" || typeof startMs !== "number") continue;
    const t = text.trim();
    if (normalizeWord(t)) out.push({ text: t, startMs });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Aligning the old words with the new
// ---------------------------------------------------------------------------

/** old[a, b) against new[c, d) */
export interface Block {
  /** equal: the same words. same: heard differently, the old words stand. replace: old cut, new said instead. */
  type: "equal" | "same" | "delete" | "insert" | "replace";
  a: number;
  b: number;
  c: number;
  d: number;
}

/** Two word runs whose joined letters share at least this much (2·LCS / total) were heard, not edited */
export const SAME_RATIO = 0.6;
/** A one-for-one replacement of this many words or fewer is a hearing difference at a lower bar
 *  ("Docker"/"Dakar" 0.55) — but not whatever the letters: a re-recorded
 *  take swaps words outright ("page"/"app" 0.29, "the approval is"/"then I have" 0.43), and keeping
 *  the script's word there leaves a script compile can't line up with what was said. */
export const SAME_SHORT = 3;
export const SAME_SHORT_RATIO = 0.5;

/** Longest common subsequence table, as a flat (m+1)×(n+1) array */
function lcsTable<T>(xs: T[], ys: T[], eq: (x: T, y: T) => boolean): Uint16Array {
  const m = xs.length;
  const n = ys.length;
  if (m >= 65535 || n >= 65535) throw new ReconcileError("Too many words to align");
  const w = n + 1;
  const dp = new Uint16Array((m + 1) * w);
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i * w + j] = eq(xs[i - 1], ys[j - 1])
        ? dp[(i - 1) * w + j - 1] + 1
        : Math.max(dp[(i - 1) * w + j], dp[i * w + j - 1]);
    }
  }
  return dp;
}

/** difflib-style ratio of two strings: 2·LCS / (|a| + |b|), 1 when both are empty */
export function charRatio(a: string, b: string): number {
  if (a.length + b.length === 0) return 1;
  const dp = lcsTable(Array.from(a), Array.from(b), (x, y) => x === y);
  return (2 * dp[dp.length - 1]) / (a.length + b.length);
}

/**
 * Align two word lists. Words are compared normalised (case and punctuation ignored). Runs of
 * unmatched words are grouped: a run with words on both sides is a `replace`, unless it is a
 * one-for-one swap of a few words or the letters mostly agree — then it is `same`, the transcript
 * hearing the old words differently, and the old words stand.
 */
export function alignWords(oldWords: string[], newWords: string[]): Block[] {
  const O = oldWords.map(normalizeWord);
  const N = newWords.map(normalizeWord);
  const m = O.length;
  const n = N.length;
  const w = n + 1;
  const dp = lcsTable(O, N, (x, y) => x === y);

  // Backtrack into runs of matched / unmatched words
  type Op = { type: "match"; i: number; j: number } | { type: "del"; i: number } | { type: "ins"; j: number };
  const ops: Op[] = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && O[i - 1] === N[j - 1]) {
      ops.push({ type: "match", i: i - 1, j: j - 1 });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i * w + j - 1] >= dp[(i - 1) * w + j])) {
      ops.push({ type: "ins", j: j - 1 });
      j--;
    } else {
      ops.push({ type: "del", i: i - 1 });
      i--;
    }
  }
  ops.reverse();

  const blocks: Block[] = [];
  let k = 0;
  let oi = 0;
  let nj = 0;
  while (k < ops.length) {
    if (ops[k].type === "match") {
      const a = oi;
      const c = nj;
      while (k < ops.length && ops[k].type === "match") {
        k++;
        oi++;
        nj++;
      }
      blocks.push({ type: "equal", a, b: oi, c, d: nj });
      continue;
    }
    const a = oi;
    const c = nj;
    while (k < ops.length && ops[k].type !== "match") {
      if (ops[k].type === "del") oi++;
      else nj++;
      k++;
    }
    const b = oi;
    const d = nj;
    let type: Block["type"];
    if (b === a) type = "insert";
    else if (d === c) type = "delete";
    else {
      const ratio = charRatio(O.slice(a, b).join(""), N.slice(c, d).join(""));
      const oneForOne = b - a === d - c;
      type =
        ratio >= SAME_RATIO || (oneForOne && b - a <= SAME_SHORT && ratio >= SAME_SHORT_RATIO) ? "same" : "replace";
    }
    blocks.push({ type, a, b, c, d });
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// The script rewrite
// ---------------------------------------------------------------------------

export interface Note {
  kind: "anchor-cut" | "anchor-moved" | "new-words" | "paragraph-cut" | "heard" | "skipped";
  /** 1-based line of the paragraph in the OLD script */
  line: number;
  text: string;
}

export interface ReconcileResult {
  /** The rewritten script (the input when nothing changed) */
  script: string;
  changed: boolean;
  notes: Note[];
  stats: { oldWords: number; newWords: number; cut: number; added: number; heard: number };
}

/** A new word as script text: letters, digits, apostrophes and hyphens only */
export function cleanWord(w: string): string {
  return w.replace(/[^\p{L}\p{N}'-]/gu, "");
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

/** Apply non-overlapping edits from the end of the text; deletions at an offset go before insertions there */
function applyEdits(text: string, edits: Edit[]): string {
  // Deletions that touch or overlap (two cut neighbours sharing a space) become one
  const deletions = edits.filter((e) => e.end > e.start).sort((x, y) => x.start - y.start);
  const merged: Edit[] = [];
  for (const d of deletions) {
    const last = merged[merged.length - 1];
    if (last && d.start <= last.end) last.end = Math.max(last.end, d.end);
    else merged.push({ ...d });
  }
  const sorted = [...merged, ...edits.filter((e) => e.end === e.start)].sort(
    (x, y) => y.start - x.start || y.end - x.end,
  );
  let out = text;
  let floor = Infinity;
  for (const e of sorted) {
    if (e.end > floor) throw new ReconcileError("Internal: overlapping edits");
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
    floor = e.start;
  }
  return out;
}

const MARKER_LEN: Record<RowAnchor["kind"], number> = { bold: 2, italic: 1, underline: 2, rewrite: 0 };

function isSpace(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch);
}

/** The word's span plus one adjacent whitespace run: after it if more text follows, else before */
function spanWithSpace(text: string, start: number, end: number): [number, number] {
  let e = end;
  while (isSpace(text[e])) e++;
  if (e > end && e < text.length) return [start, e];
  let s = start;
  while (s > 0 && isSpace(text[s - 1])) s--;
  return [s, end];
}

function tidy(text: string): string {
  return text
    .split("\n")
    .map((l) => l.replace(/[ \t]{2,}/g, " ").trim())
    .filter((l) => l.length > 0)
    .join("\n");
}

interface RowPlan {
  /** kept[wi] — the word survives */
  kept: boolean[];
  /** new words to write before word p (p = words.length: at the end), in order */
  inserts: Map<number, { words: string[]; startMs?: number }[]>;
}

/**
 * Reconcile a script with the words of a new transcript. `newWords` are the transcript's words in
 * order (timedWords); `oldWords`, when given, are the words the script was written against and are
 * checked against it and used for the times in the report.
 */
export function reconcileScript(scriptText: string, newWords: TimedWord[], oldWords?: TimedWord[]): ReconcileResult {
  const ast = parse(scriptText);
  const rows = astRows(ast);
  const lines = scriptText.split("\n");
  const rowLines = scanRows(lines);
  if (rowLines.length !== rows.length) {
    throw new ReconcileError(
      `Internal: found ${rowLines.length} paragraphs in the text but the parser sees ${rows.length}`,
    );
  }

  // Every paragraph's words, laid over its text; and the script's words end to end
  const layouts: RowLayout[] = [];
  const firstWord: number[] = [];
  const rowOfWord: number[] = [];
  const scriptWords: string[] = [];
  for (const [r, row] of rows.entries()) {
    const text = lines.slice(rowLines[r].textStart, rowLines[r].textEnd + 1).join("\n");
    const layout = layoutRow(row, text);
    layouts.push(layout);
    firstWord.push(scriptWords.length);
    for (const w of layout.words) {
      rowOfWord.push(r);
      scriptWords.push(w.text);
    }
  }

  if (oldWords) {
    const n = Math.max(scriptWords.length, oldWords.length);
    for (let i = 0; i < n; i++) {
      const s = scriptWords[i];
      const o = oldWords[i];
      if (s === undefined || o === undefined || normalizeWord(s) !== normalizeWord(o.text)) {
        const where = s === undefined ? "" : ` (line ${rowLines[rowOfWord[i]].textStart + 1})`;
        throw new ReconcileError(
          `The script doesn't match the old transcript at word ${i}: script says '${s ?? "<end>"}'${where}, ` +
            `old transcript says '${o?.text ?? "<end>"}' — give the transcript the anchors were written against`,
        );
      }
    }
  }

  const blocks = alignWords(
    scriptWords,
    newWords.map((w) => w.text),
  );
  const notes: Note[] = [];
  const stats = { oldWords: scriptWords.length, newWords: newWords.length, cut: 0, added: 0, heard: 0 };
  const lineOf = (r: number) => rowLines[r].textStart + 1;
  const wasAt = (i: number) => (oldWords ? `, was ${clockHundredths(oldWords[i].startMs)}` : "");

  // Per paragraph: which words go, and what is said where
  const plans: RowPlan[] = layouts.map((l) => ({ kept: l.words.map(() => true), inserts: new Map() }));
  for (const blk of blocks) {
    if (blk.type === "equal") continue;
    if (blk.type === "same") {
      stats.heard += blk.b - blk.a;
      const r = rowOfWord[blk.a];
      notes.push({
        kind: "heard",
        line: lineOf(r),
        text:
          `≈ heard "${newWords
            .slice(blk.c, blk.d)
            .map((w) => w.text)
            .join(" ")}", ` + `kept "${scriptWords.slice(blk.a, blk.b).join(" ")}" (line ${lineOf(r)})`,
      });
      continue;
    }
    for (let i = blk.a; i < blk.b; i++) {
      plans[rowOfWord[i]].kept[i - firstWord[rowOfWord[i]]] = false;
      stats.cut++;
    }
    if (blk.d > blk.c) {
      const words = newWords
        .slice(blk.c, blk.d)
        .map((w) => cleanWord(w.text))
        .filter((w) => normalizeWord(w));
      if (words.length === 0) continue;
      stats.added += words.length;
      // Replaced words join the paragraph of the first cut word; a pure insertion follows the word before it
      const r = blk.b > blk.a ? rowOfWord[blk.a] : blk.a > 0 ? rowOfWord[blk.a - 1] : 0;
      const p = Math.min(Math.max(blk.a - firstWord[r], 0), layouts[r].words.length);
      const list = plans[r].inserts.get(p) ?? [];
      list.push({ words, startMs: newWords[blk.c].startMs });
      plans[r].inserts.set(p, list);
      notes.push({
        kind: "new-words",
        line: lineOf(r),
        text: `＋ new words at ${clockHundredths(newWords[blk.c].startMs)} (line ${lineOf(r)}): "${words.join(" ")}"`,
      });
    }
  }

  // Rewrite the changed paragraphs, bottom-up so earlier line indices stay valid
  let changed = false;
  for (let r = rows.length - 1; r >= 0; r--) {
    const plan = plans[r];
    const layout = layouts[r];
    const rl = rowLines[r];
    const text = lines.slice(rl.textStart, rl.textEnd + 1).join("\n");
    // A word inside a [spoken|shown] rewrite can't be cut on its own: a rewrite that lost some of
    // its words stays whole (reported); one that lost them all goes below with its anchor
    for (const a of layout.anchors) {
      if (a.kind !== "rewrite") continue;
      const lost = [];
      for (let wi = a.firstWord; wi <= a.lastWord; wi++) if (!plan.kept[wi]) lost.push(wi);
      if (lost.length === 0 || lost.length === a.lastWord - a.firstWord + 1) continue;
      for (const wi of lost) plan.kept[wi] = true;
      stats.cut -= lost.length;
      notes.push({
        kind: "skipped",
        line: lineOf(r),
        text: `⚠ rewrite "${text.slice(a.markerStart, a.markerEnd)}" partly cut (line ${lineOf(r)}); kept whole — edit it by hand`,
      });
    }
    const cutAny = plan.kept.some((k) => !k);
    if (!cutAny && plan.inserts.size === 0) continue;
    changed = true;
    const cueEnd = rl.cueLines.length > 0 ? rl.cueLines[rl.cueLines.length - 1] : rl.textEnd;

    // Surviving words of each anchor
    const survivors = layout.anchors.map((a) => {
      const kept: number[] = [];
      for (let wi = a.firstWord; wi <= a.lastWord; wi++) if (plan.kept[wi]) kept.push(wi);
      return kept;
    });
    const anchorText = (a: RowAnchor) =>
      layout.words
        .slice(a.firstWord, a.lastWord + 1)
        .map((w) => w.text)
        .join(" ");
    const cueLinesOf = (n: number) =>
      rl.cueLines.map((li) => lines[li]).filter((l) => new RegExp(`^>\\s*\\[${n}\\]:`).test(l));

    if (layout.hasExplicitIndex && survivors.some((s) => s.length === 0)) {
      notes.push({
        kind: "skipped",
        line: lineOf(r),
        text: `⚠ line ${lineOf(r)} uses explicit [N] indices and loses an anchor; not reconciled — edit it by hand`,
      });
      changed = false;
      continue;
    }

    // The whole paragraph cut, nothing said in its place: drop it and its numbered cues
    if (plan.kept.every((k) => !k) && plan.inserts.size === 0) {
      const dropped = rl.cueLines.map((li) => lines[li]).filter((l) => /^>\s*\[\d+\]:/.test(l));
      const other = rl.cueLines.map((li) => lines[li]).filter((l) => !/^>\s*\[\d+\]:/.test(l));
      const preview = layout.words.map((w) => w.text).join(" ");
      notes.push({
        kind: "paragraph-cut",
        line: lineOf(r),
        text:
          `✂ paragraph cut entirely (line ${lineOf(r)}${wasAt(firstWord[r])}): ` +
          `"${preview.length > 60 ? preview.slice(0, 60) + "…" : preview}"` +
          (dropped.length > 0 ? `\n    dropped: ${dropped.join("\n    dropped: ")}` : "") +
          (other.length > 0 ? `\n    kept: ${other.join("\n    kept: ")}` : ""),
      });
      lines.splice(rl.textStart, cueEnd - rl.textStart + 1, ...other);
      continue;
    }

    const edits: Edit[] = [];
    // Cut words (a rewrite's words go with the rewrite, below)
    for (const [wi, w] of layout.words.entries()) {
      if (plan.kept[wi] || w.inRewrite) continue;
      const [s, e] = spanWithSpace(text, w.start, w.end);
      edits.push({ start: s, end: e, text: "" });
    }
    // Anchors whose every word was cut: their markers go, and the cues on them
    for (const [ai, a] of layout.anchors.entries()) {
      if (survivors[ai].length > 0) continue;
      if (a.kind === "rewrite") {
        const [s, e] = spanWithSpace(text, a.markerStart, a.markerEnd);
        edits.push({ start: s, end: e, text: "" });
      } else {
        const len = MARKER_LEN[a.kind];
        edits.push({ start: a.markerStart, end: a.markerStart + len, text: "" });
        edits.push({ start: a.markerEnd - len, end: a.markerEnd, text: "" });
      }
      const cues = cueLinesOf(ai + 1);
      const saidAgain = [...plan.inserts.values()]
        .flat()
        .find((ins) => ins.words.some((w) => normalizeWord(w) === normalizeWord(layout.words[a.firstWord].text)));
      notes.push({
        kind: "anchor-cut",
        line: lineOf(r),
        text:
          `✂ anchor "${anchorText(a)}" cut (line ${lineOf(r)}${wasAt(firstWord[r] + a.firstWord)})` +
          (a.kind === "italic" ? "\n    dropped: its deck click (an _italic_ phrase clicks)" : "") +
          (cues.length > 0
            ? `\n    dropped: ${cues.join("\n    dropped: ")}`
            : a.kind === "italic"
              ? ""
              : "\n    (no cues on it)") +
          (saidAgain?.startMs !== undefined
            ? `\n    "${layout.words[a.firstWord].text}" is said at ${clockHundredths(saidAgain.startMs)} now — re-add with add-cue if wanted`
            : ""),
      });
    }
    // New words: after the word before them and the closing markers of anchors that end there,
    // before whatever opens next — never inside an anchor they weren't part of
    for (const [p, list] of plan.inserts) {
      const words = list.flatMap((ins) => ins.words);
      let L = p - 1;
      while (L >= 0 && !plan.kept[L]) L--;
      if (L < 0) {
        edits.push({ start: 0, end: 0, text: words.join(" ") + " " });
        continue;
      }
      let at = layout.words[L].end;
      for (const [ai, a] of layout.anchors.entries()) {
        const s = survivors[ai];
        if (s.length > 0 && s[s.length - 1] === L && a.kind !== "rewrite") at = Math.max(at, a.markerEnd);
      }
      edits.push({ start: at, end: at, text: " " + words.join(" ") });
    }

    const newText = tidy(applyEdits(text, edits));
    const reparsed = astRows(parse(`VIDEO x.mp4\n\n${newText}\n`));
    if (reparsed.length !== 1)
      throw new ReconcileError(
        `Internal: the rewritten paragraph at line ${lineOf(r)} no longer parses as one paragraph:\n${newText}`,
      );
    const after = layoutRow(reparsed[0], newText);
    const expectWords =
      plan.kept.filter(Boolean).length + [...plan.inserts.values()].flat().reduce((n, i) => n + i.words.length, 0);
    if (after.words.length !== expectWords) {
      throw new ReconcileError(
        `Internal: the rewritten paragraph at line ${lineOf(r)} has ${after.words.length} words, expected ${expectWords}:\n${newText}`,
      );
    }

    // Old anchor → new number: the k-th surviving anchor of a kind is the k-th of that kind in the new text
    const byKind = new Map<RowAnchor["kind"], RowAnchor[]>();
    for (const a of after.anchors) byKind.set(a.kind, [...(byKind.get(a.kind) ?? []), a]);
    const seen = new Map<RowAnchor["kind"], number>();
    const newNumber = new Map<number, number>();
    for (const [ai, a] of layout.anchors.entries()) {
      if (survivors[ai].length === 0) continue;
      const k = seen.get(a.kind) ?? 0;
      seen.set(a.kind, k + 1);
      const target = byKind.get(a.kind)?.[k];
      if (!target)
        throw new ReconcileError(`Internal: lost a ${a.kind} anchor rewriting line ${lineOf(r)}:\n${newText}`);
      newNumber.set(ai, after.anchors.indexOf(target) + 1);
      const before = anchorText(a);
      const now = after.words
        .slice(target.firstWord, target.lastWord + 1)
        .map((w) => w.text)
        .join(" ");
      if (normalizeWord(before) !== normalizeWord(now)) {
        notes.push({
          kind: "anchor-moved",
          line: lineOf(r),
          text: `→ anchor "${before}" now "${now}" (line ${lineOf(r)}${wasAt(firstWord[r] + a.firstWord)})`,
        });
      }
    }
    for (const [kind, list] of byKind) {
      if ((seen.get(kind) ?? 0) !== list.length)
        throw new ReconcileError(`Internal: ${kind} anchors don't add up rewriting line ${lineOf(r)}:\n${newText}`);
    }

    // Cue lines: renumber by the anchor each pointed at; drop the ones on cut anchors; keep the rest
    interface Line {
      n: number;
      text: string;
      order: number;
    }
    const numbered: Line[] = [];
    const other: string[] = [];
    for (const [order, li] of rl.cueLines.entries()) {
      const line = lines[li];
      const m = /^(>\s*)\[(\d+)\](:.*)$/.exec(line);
      if (!m) {
        other.push(line);
        continue;
      }
      const ai = parseInt(m[2], 10) - 1;
      if (ai < 0 || ai >= layout.anchors.length) {
        other.push(line);
        continue;
      }
      if (survivors[ai].length === 0) continue;
      const n = newNumber.get(ai)!;
      numbered.push({ n, text: `${m[1]}[${n}]${m[3]}`, order });
    }
    numbered.sort((a, b) => a.n - b.n || a.order - b.order);
    lines.splice(
      rl.textStart,
      cueEnd - rl.textStart + 1,
      ...newText.split("\n"),
      ...numbered.map((l) => l.text),
      ...other,
    );
  }

  const script = changed ? lines.join("\n") : scriptText;
  if (changed) parse(script); // the result must still be a valid script
  notes.sort((x, y) => x.line - y.line);
  return { script, changed: script !== scriptText, notes, stats };
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

/** A unified diff of two texts (line LCS), `context` unchanged lines around each change */
export function lineDiff(oldText: string, newText: string, context = 2): string {
  const A = oldText.split("\n");
  const B = newText.split("\n");
  const dp = lcsTable(A, B, (x, y) => x === y);
  const w = B.length + 1;
  interface Row {
    tag: " " | "-" | "+";
    text: string;
    a: number;
    b: number;
  }
  const rows: Row[] = [];
  let i = A.length;
  let j = B.length;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && A[i - 1] === B[j - 1]) rows.push({ tag: " ", text: A[--i], b: --j, a: i });
    else if (j > 0 && (i === 0 || dp[i * w + j - 1] >= dp[(i - 1) * w + j]))
      rows.push({ tag: "+", text: B[--j], a: i, b: j });
    else rows.push({ tag: "-", text: A[--i], a: i, b: j });
  }
  rows.reverse();
  const keep = new Array<boolean>(rows.length).fill(false);
  for (const [k, r] of rows.entries()) {
    if (r.tag === " ") continue;
    for (let x = Math.max(0, k - context); x <= Math.min(rows.length - 1, k + context); x++) keep[x] = true;
  }
  const out: string[] = [];
  let k = 0;
  while (k < rows.length) {
    if (!keep[k]) {
      k++;
      continue;
    }
    let e = k;
    while (e < rows.length && keep[e]) e++;
    const first = rows[k];
    const aCount = rows.slice(k, e).filter((r) => r.tag !== "+").length;
    const bCount = rows.slice(k, e).filter((r) => r.tag !== "-").length;
    out.push(`@@ -${first.a + 1},${aCount} +${first.b + 1},${bCount} @@`);
    for (let x = k; x < e; x++) out.push(`${rows[x].tag}${rows[x].text}`);
    k = e;
  }
  return out.join("\n");
}

export function formatReport(result: ReconcileResult, scriptText: string, name = "script.md"): string {
  const { stats, notes } = result;
  const out: string[] = [];
  const edits = notes.filter((n) => n.kind !== "heard");
  const heard = notes.filter((n) => n.kind === "heard");
  out.push(
    `${name}: ${stats.oldWords} words → ${stats.oldWords - stats.cut + stats.added} ` +
      `(transcript ${stats.newWords}; ${stats.cut} cut, ${stats.added} added, ${stats.heard} heard differently)`,
  );
  if (heard.length > 0) {
    out.push("");
    out.push("Heard differently — the script's spelling stands:");
    for (const n of heard) out.push(`  ${n.text}`);
  }
  if (edits.length > 0) {
    out.push("");
    out.push("Changes:");
    for (const n of edits) out.push(`  ${n.text.replace(/\n/g, "\n  ")}`);
  }
  if (result.changed) {
    out.push("");
    out.push(lineDiff(scriptText, result.script));
  } else {
    out.push("");
    out.push(`→ ${name} already matches the transcript; nothing to change`);
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

export interface ReconcileArgs {
  example?: string;
  /** timeline.json or transcript.json the script's anchors were written against */
  oldPath?: string;
  /** A transcript to reconcile against instead of the example's composition transcript */
  transcriptPath?: string;
  write: boolean;
}

/** `<example> [<old timeline.json|transcript.json>] [--transcript <file>] [--write]` */
export function parseReconcileArgs(args: string[]): ReconcileArgs {
  const out: ReconcileArgs = { write: false };
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--write") out.write = true;
    else if (a === "--transcript") {
      const v = args[++i];
      if (!v) throw new ReconcileError("--transcript takes a file");
      out.transcriptPath = v;
    } else if (a.startsWith("--")) throw new ReconcileError(`Unknown option ${a}`);
    else positional.push(a);
  }
  if (positional.length > 2) throw new ReconcileError(`Unexpected argument '${positional[2]}'`);
  [out.example, out.oldPath] = positional;
  return out;
}

function readJson(file: string): unknown {
  if (!existsSync(file)) throw new ReconcileError(`Missing ${file}`);
  return JSON.parse(readFileSync(file, "utf-8")) as unknown;
}

/**
 * The composition transcript a script is reconciled against, read the way compile reads it: the project's word
 * timings (media/<script>/<video>.words.json) are restored into the script's cache first (src/sidecars.ts), so a
 * words file swapped since the last compile, or a cleared cache, is what is read, not the cache's old copy.
 * Throws a ReconcileError that says how to get word timings when there are none.
 */
export function compositionWords(projectDir: string): TimedWord[] {
  const outDir = getOutDir(projectDir);
  try {
    const recordings = loadScript(projectDir)
      .ast.videos.filter((v) => !isDeckSrc(v.src))
      .map((v) => path.join(projectDir, v.src));
    syncWordsSidecar(recordings, outDir);
  } catch (err) {
    throw new ReconcileError((err as Error).message);
  }
  try {
    return timedWords(loadCompositionTranscript(projectDir));
  } catch (err) {
    const how = isNewLayout(projectDir)
      ? "studio pull brings Descript's word timings (media/<script>/<video>.words.json)"
      : "run 'just init <example>' on the new cut";
    throw new ReconcileError(`${(err as Error).message}\n  ${how}`);
  }
}

/** The command that reconciles this project's current script, for messages. */
export function reconcileCommand(projectDir: string): string {
  return isNewLayout(projectDir)
    ? `studio reconcile ${path.basename(scriptFor(projectDir), ".md")}`
    : `just motion reconcile ${path.basename(projectDir)}`;
}

export interface ReconcileDeps {
  /** example name → project dir (exits when there is none) */
  resolveExample: (example: string) => string;
  /** the pipeline's compile, run on the written script */
  recompile: (scriptPath: string) => void;
  /** print the CLI usage and exit */
  usage: () => never;
  /** bring the project's Descript cut (its .edits.msm) up to date first, as compile does */
  syncCut?: (projectDir: string) => void;
}

/**
 * The command: `motion reconcile <example> [<old timeline|transcript>] [--transcript <file>] [--write]`.
 * Reconciles the project's script (script.md, or the named <script>.md of a new-layout project: `studio reconcile
 * <script>` sets STUDIO_SCRIPT) with its current transcript. A dry run prints the report and
 * diff; `--write` saves the script and re-compiles it, so the timeline is rebuilt from the new words.
 * Exits 1 on a ReconcileError.
 */
export function runReconcile(argv: string[], deps: ReconcileDeps): void {
  try {
    const args = parseReconcileArgs(argv);
    if (!args.example) deps.usage();
    const projectDir = deps.resolveExample(args.example);
    let scriptPath: string;
    try {
      scriptPath = scriptFor(projectDir); // a project of several scripts: the one named (STUDIO_SCRIPT)
    } catch (err) {
      throw new ReconcileError((err as Error).message);
    }
    if (!existsSync(scriptPath)) throw new ReconcileError(`Missing ${scriptPath}`);
    const name = path.basename(scriptPath);
    const scriptText = readFileSync(scriptPath, "utf-8");
    let newWords: TimedWord[];
    if (args.transcriptPath) newWords = timedWords(readJson(path.resolve(args.transcriptPath)));
    else {
      deps.syncCut?.(projectDir);
      newWords = compositionWords(projectDir);
    }
    const oldWords = args.oldPath ? timedWords(readJson(path.resolve(args.oldPath))) : undefined;
    const result = reconcileScript(scriptText, newWords, oldWords);
    console.log(formatReport(result, scriptText, name));
    if (!result.changed) return;
    if (!args.write) {
      console.log(`\nDry run — pass --write to update ${name}`);
      return;
    }
    writeFileSyncAtomic(scriptPath, result.script);
    console.log(`\n→ Wrote ${scriptPath}`);
    deps.recompile(scriptPath);
    console.log("→ Re-compiled successfully after reconcile");
  } catch (err) {
    if (err instanceof ReconcileError) {
      console.error(`✗ ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

function writeFileSyncAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}
