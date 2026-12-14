// add-cue: put `> [n]: <cue>` on a spoken word, by time.
//
// It began as one project's scratch script. Given the compiled timeline's tokens, a time
// and a word, it finds the token, anchors the word in script.md (bold; underline when the word already
// sits inside a bold range; never italic, which would also click a deck), appends the cue to the paragraph's
// cue block and renumbers every `[n]` in that paragraph so numbers follow the compiler's order.
//
// The script is read through the real parser (src/compiler/parse.ts): the AST gives each paragraph's
// segments and cues, and every rewritten paragraph is parsed again to derive the new numbering, so
// the numbers here are the ones the compiler will assign. The parser records no source positions
// for segments, so a paragraph's text is located by a line scan that follows the grammar (audio
// lines, then `>` lines), and segments are laid over it in order.

import { parse } from "../compiler/parse";
import type { AudioSegment, ScriptAST, ScriptRow } from "../compiler/ast";
import type { Token } from "../types/timeline";
import { isHeaderLine } from "../compiler/header-line";

export class AddCueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AddCueError";
  }
}

/** One cue to add: the word at (about) this time gets `> [n]: body`. */
export interface CueRequest {
  timeMs: number;
  word: string;
  body: string;
}

export interface Placement {
  request: CueRequest;
  tokenIdx: number;
  /** The token's start, ms */
  atMs: number;
  /** 1-based line of the paragraph's first text line in the result */
  line: number;
  /** The anchor number the cue got */
  anchor: number;
  /** How the word was anchored: an existing anchor, or a marker added now */
  marker: "existing" | "bold" | "italic" | "underline";
}

export interface AddCueResult {
  script: string;
  placements: Placement[];
}

/** Same normalisation as the compiler's word matching (compiler/resolve.ts). */
export function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/[^a-z0-9']/g, "");
}

/** "492.15" (seconds), "8:12.15" (m:ss.s), "1:02:03" (h:mm:ss) or "492150ms" → milliseconds. */
export function parseTimeArg(s: string): number {
  const str = s.trim();
  const ms = /^(\d+)ms$/.exec(str);
  if (ms) return parseInt(ms[1], 10);
  const parts = str.split(":");
  if (parts.length > 3 || parts.some((p) => p === "" || !/^\d+(\.\d+)?$/.test(p))) {
    throw new AddCueError(`Bad time '${s}': use seconds (492.15), m:ss.s (8:12.15) or 492150ms`);
  }
  let seconds = 0;
  for (const p of parts) seconds = seconds * 60 + parseFloat(p);
  return Math.round(seconds * 1000);
}

export const clock = (ms: number): string =>
  `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(2).padStart(5, "0")}`;

/** Window either side of the given time in which the word is looked for */
export const FIND_WINDOW_MS = 1000;
/** Two candidates whose distances from the time differ by less than this are ambiguous */
const AMBIGUOUS_MS = 200;

/**
 * The timeline token that says `word` nearest `timeMs`, within FIND_WINDOW_MS. Errors when there
 * is none (listing the words spoken around that time) or when two are about as close.
 */
export function findToken(tokens: Token[], timeMs: number, word: string): number {
  const norm = normalizeWord(word);
  if (!norm) throw new AddCueError(`'${word}' has no letters to match`);
  const candidates = tokens
    .map((t, i) => ({ i, dist: Math.abs(t.startMs - timeMs) }))
    .filter(({ i, dist }) => dist <= FIND_WINDOW_MS && normalizeWord(tokens[i].text) === norm)
    .sort((a, b) => a.dist - b.dist);
  if (candidates.length === 0) {
    const near = tokens
      .filter((t) => Math.abs(t.startMs - timeMs) <= 3000)
      .map((t) => `${clock(t.startMs)} ${t.text}`)
      .join("\n    ");
    throw new AddCueError(
      `No '${word}' within ${FIND_WINDOW_MS / 1000}s of ${clock(timeMs)}.` +
        (near ? ` Spoken around then:\n    ${near}` : ""),
    );
  }
  if (candidates.length > 1 && candidates[1].dist - candidates[0].dist < AMBIGUOUS_MS) {
    const list = candidates.map((c) => clock(tokens[c.i].startMs)).join(", ");
    throw new AddCueError(`'${word}' is spoken more than once near ${clock(timeMs)} (${list}): give a closer time`);
  }
  return candidates[0].i;
}

// ---------------------------------------------------------------------------
// Laying the parser's segments over the paragraph's source text
// ---------------------------------------------------------------------------

export type AnchorKind = "bold" | "italic" | "underline" | "rewrite";
const KIND_RANK: Record<AnchorKind, number> = { bold: 0, italic: 1, underline: 2, rewrite: 0 };
const MARKER: Record<Exclude<AnchorKind, "rewrite">, string> = { bold: "**", italic: "_", underline: "__" };

export interface RowWord {
  /** Index among the paragraph's spoken words (the ones that become tokens) */
  idx: number;
  text: string;
  /** Offsets into the paragraph's text */
  start: number;
  end: number;
  /** The word is inside a [spoken|shown] rewrite: it can't be marked up */
  inRewrite: boolean;
}

export interface RowAnchor {
  kind: AnchorKind;
  firstWord: number;
  lastWord: number;
  /** Offset of the opening marker (or the rewrite's `[`) in the paragraph's text */
  markerStart: number;
  /** Offset just past the closing marker (or the rewrite's `]`) */
  markerEnd: number;
}

export interface RowLayout {
  words: RowWord[];
  /** In the compiler's numbering order: anchors[n - 1] is `[n]` */
  anchors: RowAnchor[];
  hasExplicitIndex: boolean;
}

function segmentSource(seg: AudioSegment): string {
  switch (seg.type) {
    case "text":
      return seg.value;
    case "bold-marker":
      return "**";
    case "italic-marker":
      return "_";
    case "underline-marker":
      return "__";
    case "code-marker":
      return "`";
    case "rewrite":
      return `[${seg.spoken}|${seg.shown}]`;
    case "explicit-index":
      return `[${seg.index}]`;
  }
}

/**
 * Words and anchors of one paragraph, with offsets into `text` (its source lines joined by "\n").
 * Mirrors compiler/resolve.ts extractWordsFromSegments: a word is a whitespace-separated run of a
 * text segment (or a rewrite's spoken words); words that normalise to nothing are not spoken; an
 * anchor is a marker pair or a rewrite, numbered by first word, then bold < italic < underline.
 */
export function layoutRow(row: ScriptRow, text: string): RowLayout {
  const words: RowWord[] = [];
  const open: Partial<Record<AnchorKind, RowAnchor>> = {};
  const anchors: RowAnchor[] = [];
  let hasExplicitIndex = false;
  let pos = 0;
  let idx = 0;

  const seen = (kind: AnchorKind, wordIdx: number) => {
    const a = open[kind];
    if (!a) return;
    if (a.firstWord < 0) a.firstWord = wordIdx;
    a.lastWord = wordIdx;
  };

  for (const seg of row.segments) {
    const src = segmentSource(seg);
    // the parser drops the newline between audio lines
    while (text[pos] === "\n" && !text.startsWith(src, pos)) pos++;
    if (!text.startsWith(src, pos)) {
      throw new AddCueError(`Internal: could not lay the parsed paragraph over its text at offset ${pos}: ${text}`);
    }
    switch (seg.type) {
      case "bold-marker":
      case "italic-marker":
      case "underline-marker": {
        const kind: AnchorKind =
          seg.type === "bold-marker" ? "bold" : seg.type === "italic-marker" ? "italic" : "underline";
        const a = open[kind];
        if (a) {
          a.markerEnd = pos + src.length;
          if (a.firstWord >= 0) anchors.push(a);
          open[kind] = undefined;
        } else {
          open[kind] = { kind, firstWord: -1, lastWord: -1, markerStart: pos, markerEnd: -1 };
        }
        break;
      }
      case "explicit-index":
        hasExplicitIndex = true;
        break;
      case "text": {
        const re = /\S+/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(seg.value)) !== null) {
          if (!normalizeWord(m[0])) continue;
          const w: RowWord = {
            idx,
            text: m[0],
            start: pos + m.index,
            end: pos + m.index + m[0].length,
            inRewrite: false,
          };
          words.push(w);
          for (const kind of ["bold", "italic", "underline"] as const) seen(kind, idx);
          idx++;
        }
        break;
      }
      case "rewrite": {
        const spoken = seg.spoken.split(/\s+/).filter((w) => normalizeWord(w));
        if (spoken.length > 0) {
          const first = idx;
          for (const w of spoken) {
            words.push({ idx, text: w, start: pos, end: pos + src.length, inRewrite: true });
            for (const kind of ["bold", "italic", "underline"] as const) seen(kind, idx);
            idx++;
          }
          anchors.push({
            kind: "rewrite",
            firstWord: first,
            lastWord: idx - 1,
            markerStart: pos,
            markerEnd: pos + src.length,
          });
        }
        break;
      }
      case "code-marker":
        break;
    }
    pos += src.length;
  }
  anchors.sort((a, b) => a.firstWord - b.firstWord || KIND_RANK[a.kind] - KIND_RANK[b.kind]);
  return { words, anchors, hasExplicitIndex };
}

/** A paragraph's words and anchors from its parse alone (offsets are into its markup rebuilt from the segments). */
export function rowLayout(row: ScriptRow): RowLayout {
  return layoutRow(row, row.segments.map(segmentSource).join(""));
}

const anchorKey = (a: RowAnchor) => `${a.kind}@${a.firstWord}`;

// ---------------------------------------------------------------------------
// Finding paragraphs in the source lines
// ---------------------------------------------------------------------------

interface RowLines {
  /** First and last (inclusive) line index of the paragraph's text */
  textStart: number;
  textEnd: number;
  /** Line indices of the `>` lines directly under it (its cue block) */
  cueLines: number[];
}

/**
 * The paragraphs of a script as line ranges, following the grammar: after the VIDEO header, a run
 * of lines that start with neither `>` nor `//` and aren't blank is a paragraph's text, and the `>`
 * lines directly after it are its cues.
 */
export function scanRows(lines: string[]): RowLines[] {
  const rows: RowLines[] = [];
  let i = 0;
  // the header: VIDEO, KIT, OUTPUT and FRAME lines (msm.peggy HeaderLine), and the blank lines around them
  while (i < lines.length && (lines[i].trim() === "" || isHeaderLine(lines[i]))) i++;
  while (i < lines.length) {
    const l = lines[i];
    if (l.trim() === "" || l.startsWith(">") || l.startsWith("//")) {
      i++;
      continue;
    }
    const row: RowLines = { textStart: i, textEnd: i, cueLines: [] };
    while (
      i + 1 < lines.length &&
      lines[i + 1].trim() !== "" &&
      !lines[i + 1].startsWith(">") &&
      !lines[i + 1].startsWith("//")
    ) {
      i++;
    }
    row.textEnd = i;
    i++;
    while (i < lines.length && lines[i].startsWith(">")) {
      row.cueLines.push(i);
      i++;
    }
    rows.push(row);
  }
  return rows;
}

export function astRows(ast: ScriptAST): ScriptRow[] {
  const rows: ScriptRow[] = [];
  for (const block of ast.blocks) for (const item of block.items) if (item.type === "row") rows.push(item);
  return rows;
}

/** The word's core, without the trailing punctuation a marker should stay outside of. */
function wordCore(w: RowWord): { start: number; end: number } {
  const trail = /[.,!?;:]*$/.exec(w.text)?.[0].length ?? 0;
  return { start: w.start, end: w.end - trail };
}

// ---------------------------------------------------------------------------
// The edit
// ---------------------------------------------------------------------------

interface TokenCue {
  tokenIdx: number;
  body: string;
  request: CueRequest;
}

/**
 * Add cues to a script. `tokens` are the compiled timeline's tokens for this script (out/timeline.json);
 * the script's spoken words must still line up with them, or the edit is refused.
 */
export function addCues(scriptText: string, tokens: Token[], requests: CueRequest[]): AddCueResult {
  const wanted: TokenCue[] = requests.map((r) => ({
    tokenIdx: findToken(tokens, r.timeMs, r.word),
    body: r.body.trim(),
    request: r,
  }));
  return addCuesAtTokens(scriptText, tokens, wanted);
}

function addCuesAtTokens(scriptText: string, tokens: Token[], wanted: TokenCue[]): AddCueResult {
  const ast = parse(scriptText);
  const rows = astRows(ast);
  const lines = scriptText.split("\n");
  const rowLines = scanRows(lines);
  if (rowLines.length !== rows.length) {
    throw new AddCueError(
      `Internal: found ${rowLines.length} paragraphs in the text but the parser sees ${rows.length}`,
    );
  }

  // Lay every paragraph out and line its words up with the tokens
  const layouts: RowLayout[] = [];
  const firstToken: number[] = [];
  let t = 0;
  for (const [r, row] of rows.entries()) {
    const text = lines.slice(rowLines[r].textStart, rowLines[r].textEnd + 1).join("\n");
    const layout = layoutRow(row, text);
    layouts.push(layout);
    firstToken.push(t);
    for (const w of layout.words) {
      const tok = tokens[t];
      if (!tok || normalizeWord(tok.text) !== normalizeWord(w.text)) {
        throw new AddCueError(
          `script.md and the timeline disagree at line ${rowLines[r].textStart + 1}: script says '${w.text}', ` +
            `timeline token ${t} is '${tok?.text ?? "<end>"}' — run \`just motion compile\` first`,
        );
      }
      t++;
    }
  }
  if (t !== tokens.length) {
    throw new AddCueError(
      `script.md covers ${t} of the timeline's ${tokens.length} tokens — run \`just motion compile\` first`,
    );
  }

  // Group the wanted cues by paragraph
  const byRow = new Map<number, TokenCue[]>();
  for (const w of wanted) {
    let r = rows.length - 1;
    while (r > 0 && firstToken[r] > w.tokenIdx) r--;
    byRow.set(r, [...(byRow.get(r) ?? []), w]);
  }

  const placements: Placement[] = [];
  const pendingLine = new Map<Placement, number>(); // the paragraph's original textStart
  // Rewrite paragraphs bottom-up so earlier line indices stay valid
  for (const r of [...byRow.keys()].sort((a, b) => b - a)) {
    const layout = layouts[r];
    const rl = rowLines[r];
    if (layout.hasExplicitIndex) {
      throw new AddCueError(
        `Paragraph at line ${rl.textStart + 1} uses explicit anchor indices (**word**[N]); add-cue can't renumber it`,
      );
    }
    let text = lines.slice(rl.textStart, rl.textEnd + 1).join("\n");

    // Which word each cue lands on, and what marker (if any) it needs
    const cues = byRow.get(r)!;
    const perWord = new Map<number, TokenCue[]>();
    for (const c of cues) {
      const wi = c.tokenIdx - firstToken[r];
      perWord.set(wi, [...(perWord.get(wi) ?? []), c]);
    }
    const newAnchorKind = new Map<number, "bold" | "underline">();
    const keyForWord = new Map<number, string>();
    const markerUsed = new Map<number, Placement["marker"]>();
    for (const wi of perWord.keys()) {
      const w = layout.words[wi];
      const existing = layout.anchors.filter((a) => a.firstWord === wi);
      if (existing.length > 0) {
        keyForWord.set(wi, anchorKey(existing[0]));
        markerUsed.set(wi, "existing");
        continue;
      }
      if (w.inRewrite) {
        throw new AddCueError(
          `'${w.text}' (line ${rl.textStart + 1}) is inside a [spoken|shown] rewrite; anchor the rewrite's first word`,
        );
      }
      // a marker whose range already covers the word (first < w <= last) can't be reused: choose another
      const covering = new Set(
        layout.anchors.filter((a) => a.kind !== "rewrite" && a.firstWord < wi && wi <= a.lastWord).map((a) => a.kind),
      );
      // never italic: an italic phrase is a deck click (src/deck/scene-defaults.ts)
      const kind = (["bold", "underline"] as const).find((k) => !covering.has(k));
      if (!kind)
        throw new AddCueError(`'${w.text}' (line ${rl.textStart + 1}) is inside bold and underline ranges already`);
      newAnchorKind.set(wi, kind);
      keyForWord.set(wi, `${kind}@${wi}`);
      markerUsed.set(wi, kind);
    }

    // Insert the markers, last word first so earlier offsets hold
    for (const wi of [...newAnchorKind.keys()].sort((a, b) => b - a)) {
      const m = MARKER[newAnchorKind.get(wi)!];
      const { start, end } = wordCore(layout.words[wi]);
      text = text.slice(0, start) + m + text.slice(start, end) + m + text.slice(end);
    }

    // The compiler's numbering of the rewritten paragraph: parse it again
    const reparsed = astRows(parse(`VIDEO x.mp4\n\n${text}\n`));
    const after = layoutRow(reparsed[0], text);
    const number = new Map(after.anchors.map((a, n) => [anchorKey(a), n + 1]));

    // Existing cue lines: renumber `[n]` by the anchor it pointed at; new cues after them
    interface Line {
      n: number;
      text: string;
      order: number;
    }
    const numbered: Line[] = [];
    const other: string[] = [];
    let order = 0;
    for (const li of rl.cueLines) {
      const line = lines[li];
      const m = /^(>\s*)\[(\d+)\](:.*)$/.exec(line);
      if (!m) {
        other.push(line);
        continue;
      }
      const oldN = parseInt(m[2], 10);
      const anchor = layout.anchors[oldN - 1];
      const n = anchor ? number.get(anchorKey(anchor)) : undefined;
      if (n === undefined) throw new AddCueError(`Cue '${line}' points at an anchor the paragraph doesn't have`);
      numbered.push({ n, text: `${m[1]}[${n}]${m[3]}`, order: order++ });
    }
    for (const [wi, list] of [...perWord.entries()].sort((a, b) => a[0] - b[0])) {
      const n = number.get(keyForWord.get(wi)!);
      if (n === undefined) throw new AddCueError(`Internal: no number for the anchor on '${layout.words[wi].text}'`);
      for (const c of list) {
        numbered.push({ n, text: `> [${n}]: ${c.body}`, order: order++ });
        const p: Placement = {
          request: c.request,
          tokenIdx: c.tokenIdx,
          atMs: tokens[c.tokenIdx].startMs,
          line: 0,
          anchor: n,
          marker: markerUsed.get(wi)!,
        };
        placements.push(p);
        pendingLine.set(p, rl.textStart);
      }
    }
    numbered.sort((a, b) => a.n - b.n || a.order - b.order);

    const cueEnd = rl.cueLines.length > 0 ? rl.cueLines[rl.cueLines.length - 1] : rl.textEnd;
    lines.splice(
      rl.textStart,
      cueEnd - rl.textStart + 1,
      ...text.split("\n"),
      ...numbered.map((l) => l.text),
      ...other,
    );
  }

  const script = lines.join("\n");
  parse(script); // the result must still be a valid script
  // Paragraph lines in the result: each rewrite above only added lines below its own paragraph, so a
  // paragraph's first line moved by the lines added to paragraphs before it.
  for (const p of placements) {
    const original = pendingLine.get(p)!;
    const added = [...byRow.keys()]
      .filter((r) => rowLines[r].textStart < original)
      .reduce((n, r) => n + byRow.get(r)!.length, 0);
    p.line = original + added + 1;
  }
  placements.sort((a, b) => a.tokenIdx - b.tokenIdx);
  return { script, placements };
}

// ---------------------------------------------------------------------------
// Command-line arguments
// ---------------------------------------------------------------------------

/**
 * `<time> <word> <body>` once as positionals, `--cue <time> <word> <body>` any number of times, and
 * `--json '[[time, word, body], …]'` (times as numbers are seconds; strings as parseTimeArg).
 * Returns the requests and the remaining positionals (the example).
 */
export function parseAddCueArgs(args: string[]): { requests: CueRequest[]; positional: string[] } {
  const requests: CueRequest[] = [];
  const positional: string[] = [];
  const toTime = (v: unknown): number => {
    if (typeof v === "number") return Math.round(v * 1000);
    if (typeof v === "string") return parseTimeArg(v);
    throw new AddCueError(`Bad time in --json: ${JSON.stringify(v)}`);
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--cue") {
      const [time, word, body] = args.slice(i + 1, i + 4);
      if (!time || !word || body === undefined) throw new AddCueError("--cue takes <time> <word> <body>");
      requests.push({ timeMs: parseTimeArg(time), word, body });
      i += 3;
    } else if (a === "--json") {
      const raw = args[i + 1];
      if (!raw) throw new AddCueError("--json takes a JSON array of [time, word, body]");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new AddCueError(`--json is not valid JSON: ${raw}`);
      }
      if (!Array.isArray(parsed)) throw new AddCueError("--json must be an array");
      for (const item of parsed as unknown[]) {
        if (Array.isArray(item) && item.length === 3) {
          const [time, word, body] = item as unknown[];
          requests.push({ timeMs: toTime(time), word: String(word), body: String(body) });
        } else if (item && typeof item === "object" && "time" in item && "word" in item && "body" in item) {
          const o = item as { time: unknown; word: unknown; body: unknown };
          requests.push({ timeMs: toTime(o.time), word: String(o.word), body: String(o.body) });
        } else {
          throw new AddCueError(
            `--json item must be [time, word, body] or {time, word, body}: ${JSON.stringify(item)}`,
          );
        }
      }
      i += 1;
    } else {
      positional.push(a);
    }
  }
  // `<example> <time> <word> <body>` as bare positionals
  if (positional.length === 4) {
    const [example, time, word, body] = positional;
    requests.push({ timeMs: parseTimeArg(time), word, body });
    return { requests, positional: [example] };
  }
  return { requests, positional };
}
