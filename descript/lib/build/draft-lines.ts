/**
 * draft-lines.ts — find ONE draft line by file line number or text fragment, rewrite its `{@t}`
 * anchor, and list the takes of a line in a speaker's alignment. Shared by `descript pin` and
 * `descript swap`.
 *
 * A "line" is what the build calls a speech segment before the ellipsis split: one paragraph
 * (blank-line separated) or one `> Speaker:` line inside a paragraph. Its pieces are the segments
 * `buildSegments` makes of it (one, or N for a mid-line ` ... ` or `~~trim~~`), addressed by their
 * index in `buildSegments(markdown)` — the same objects build matches — so swap can pick them out
 * of a build.
 *
 * Pure except `lineTakes`, which reads the project's speaker routing (no network with --speakers).
 */

import {
  buildSegments,
  ANCHOR_RE,
  parseAnchorTime,
  discoverSpeakerMapping,
  getActiveWindows,
  filterAlignmentByWindows,
  splitHyphenatedWords,
} from "./build-composition.js";
import { passageToTimestamps, splitHyphens, NEXT_LINE_FUZZY_THRESHOLD } from "./match-quote.js";
import { buildAlignmentBySpeaker } from "./match-cascade.js";
import { SPEAKER_LINE_RE, type ScriptSegment } from "../script.js";
import { asSpeakerAlignment, type AlignmentWord, type ResolvedProject, type SpeakerRoute } from "../types.js";

export interface DraftLine {
  /** 1-based file lines the line occupies (inclusive). The anchor lives on `last`. */
  first: number;
  last: number;
  speaker?: string;
  /** Indices into buildSegments(markdown) of this line's pieces, in order. */
  segIdx: number[];
  /** The line's text as matched (pieces joined with " ... "), anchor stripped. */
  text: string;
  anchor?: number;
}

const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

/**
 * Every speech line of a draft, with its file lines and its pieces' indices in buildSegments(markdown)
 * (or in `parse(markdown)`, for a caller that wants the draft as written: `parseDraft`).
 * HTML comments are blanked in place (newlines kept) so line numbers stay true; each paragraph is
 * then parsed alone, and the concatenation must equal the whole-draft parse piece for piece
 * (type, speaker, text up to whitespace) — otherwise this throws rather than guess an index.
 */
export function draftLines(markdown: string, parse: (markdown: string) => ScriptSegment[] = buildSegments): DraftLine[] {
  const all = parse(markdown);
  const blanked = markdown.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "));
  const fileLines = blanked.split("\n");

  // Units the parser splits on: a blank line ends a paragraph; a heading or `> Speaker:` line
  // starts a new segment inside one. Parse each unit alone and line its pieces up with `all`.
  // Mirrors markdownToScript's line rules: a heading is its own unit; `> Speaker:` starts a quote
  // that bare `>` lines continue; a plain line continues narration but ends a quote.
  type Unit = { first: number; last: number; kind: "quote" | "narr" };
  const units: Unit[] = [];
  let cur: Unit | null = null;
  fileLines.forEach((raw, i) => {
    const t = raw.trim();
    const n = i + 1;
    if (!t) {
      cur = null;
      return;
    }
    if (/^#{1,6}\s+/.test(t)) {
      units.push({ first: n, last: n, kind: "narr" });
      cur = null;
      return;
    }
    // A line struck out whole (`~~> Name: text~~`) is still the quote it was.
    const line = t.replace(/^~~\s*(?=>)/, "");
    const labelled = SPEAKER_LINE_RE.test(line);
    const kind: Unit["kind"] = labelled ? "quote" : "narr";
    const continues = cur !== null && !labelled && (line.startsWith(">") ? cur.kind === "quote" : cur.kind === "narr");
    if (continues && cur) cur.last = n;
    else {
      cur = { first: n, last: n, kind };
      units.push(cur);
    }
  });

  const out: DraftLine[] = [];
  let k = 0;
  for (const u of units) {
    const segs = parse(fileLines.slice(u.first - 1, u.last).join("\n"));
    const idx: number[] = [];
    for (const s of segs) {
      const want = all[k];
      if (!want || want.type !== s.type || (want.speaker ?? "") !== (s.speaker ?? "") || collapse(want.text) !== collapse(s.text)) {
        throw new Error(`draft line ${u.first}: can't line it up with the build's parse (got "${collapse(s.text).slice(0, 50)}") — report this`);
      }
      idx.push(k++);
    }
    const speech = idx.filter((i) => all[i].type === "speech");
    if (speech.length === 0) continue;
    out.push({
      first: u.first,
      last: u.last,
      speaker: all[speech[0]].speaker,
      segIdx: speech,
      text: speech.map((i, n) => (n === 0 ? all[i].text : all[i].text.replace(/^\s*(?:\.{3,}|…)\s+/, ""))).join(" ... "),
      anchor: all[speech[0]].anchor,
    });
  }
  if (k !== all.length) throw new Error(`draft: ${all.length - k} parsed segment(s) not lined up with file lines — report this`);
  return out;
}

const norm = (s: string): string => collapse(s.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " "));

/** The one line `sel` names: a file line number (any line of the paragraph), or a text fragment
 *  (case/punctuation-insensitive, must hit exactly one line). Throws listing candidates otherwise. */
export function findDraftLine(lines: DraftLine[], sel: string): DraftLine {
  const show = (l: DraftLine) => `  L${l.first}${l.speaker ? ` ${l.speaker}:` : ""} ${l.text.length > 70 ? l.text.slice(0, 69) + "…" : l.text}`;
  if (/^\d+$/.test(sel)) {
    const n = Number(sel);
    const hit = lines.find((l) => n >= l.first && n <= l.last);
    if (!hit) throw new Error(`draft line ${n} is not a speech line (blank, heading or comment)`);
    return hit;
  }
  const q = norm(sel);
  if (!q) throw new Error(`empty line selector`);
  const hits = lines.filter((l) => norm(l.text).includes(q));
  if (hits.length === 1) return hits[0];
  if (hits.length === 0) throw new Error(`no draft line contains "${sel}"`);
  throw new Error(`"${sel}" is in ${hits.length} lines — give a longer fragment or a line number:\n${hits.slice(0, 10).map(show).join("\n")}`);
}

/** Seconds as an anchor writes them: plain seconds, two decimals, trailing zeros dropped. */
export function formatAnchor(t: number): string {
  return String(Math.round(t * 100) / 100);
}

/** Parse a time argument: seconds, m:ss(.s) or h:mm:ss(.s). Null when it isn't one. */
export function parseTimeArg(s: string): number | null {
  if (!/^(?:\d+:)?(?:\d+:)?\d+(?:\.\d+)?$/.test(s)) return null;
  return parseAnchorTime(s);
}

/**
 * The draft with `line`'s anchor set to `t` (seconds), or removed when `t` is null. Only the
 * line's last file line changes: an existing trailing `{@…}` is replaced, else one is appended.
 */
export function setAnchor(markdown: string, line: DraftLine, t: number | null): string {
  const rows = markdown.split("\n");
  const i = line.last - 1;
  const bare = rows[i].replace(ANCHOR_RE, "").replace(/\s+$/, "");
  rows[i] = t === null ? bare : `${bare} {@${formatAnchor(t)}}`;
  return rows.join("\n");
}

// ─── Takes ────────────────────────────────────────────────────────────────────

export interface Take {
  start: number;
  end: number;
  confidence: number;
}

/**
 * Every take of `text` in `alignment` (one speaker's words, source clock), in time order: the
 * matcher's own passage search (`passageToTimestamps`: exact substring, else Smith-Waterman), kept
 * at the Tier 0 / time-anchor threshold (0.95), then searched again either side of each hit until
 * no more clear it. Takes never overlap. A broken-off retake that doesn't reach 0.95 isn't a take.
 */
export function findTakes(text: string, alignment: AlignmentWord[], threshold = NEXT_LINE_FUZZY_THRESHOLD): Take[] {
  const out: Take[] = [];
  const nWords = text.split(/\s+/).filter(Boolean).length;
  const search = (words: AlignmentWord[], depth: number): void => {
    if (words.length === 0 || depth > 64) return;
    const r = passageToTimestamps(text, asSpeakerAlignment(words));
    if (!r || r.confidence < threshold) return;
    out.push({ start: r.startTime, end: r.endTime, confidence: r.confidence });
    const before = words.filter((w) => w.endTime <= r.startTime + 1e-3);
    const after = words.filter((w) => w.startTime >= r.endTime - 1e-3);
    // Only recurse where a whole line could still fit.
    if (before.length >= nWords * 0.5) search(before, depth + 1);
    if (after.length >= nWords * 0.5) search(after, depth + 1);
  };
  search(alignment, 0);
  return out.sort((a, b) => a.start - b.start);
}

/** The pieces' segments of a line, from the whole-draft parse. */
export function lineSegments(all: ScriptSegment[], line: DraftLine): ScriptSegment[] {
  return line.segIdx.map((i) => all[i]);
}

/** The words a route's line is matched against — the build's corpus for that speaker: the route's
 *  alignment filtered to its speakerId (whole with `oneSpeaker`), hyphens split. */
export function routeAlignment(route: SpeakerRoute, oneSpeaker?: boolean): AlignmentWord[] {
  const own = route.speakerId ? buildAlignmentBySpeaker([route], { oneSpeaker }).get(route.speakerId) : undefined;
  return splitHyphenatedWords(own ?? route.alignment);
}

/** The text a line's takes are searched with: its first piece (the one an anchor pins), the way
 *  the build's matcher sees it (hyphens as word breaks). */
export function takeText(seg: ScriptSegment): string {
  return splitHyphens(seg.text.replace(/^\s*(?:\.{3,}|…)\s+/, ""));
}

/**
 * The takes of a line straight from the project: the build's speaker routing (with `--speakers`
 * overrides no embedding call is made) and its retake-window filter, then findTakes on the first
 * piece. Read-only, no matching of other lines.
 */
export async function lineTakes(
  project: ResolvedProject,
  segs: ScriptSegment[],
  speakerOverrides?: Map<string, string>,
  oneSpeaker?: boolean,
): Promise<{ speaker: string; takes: Take[] }> {
  const speaker = segs[0].speaker ? segs[0].speaker.toLowerCase() : "narrator";
  const mapping = await discoverSpeakerMapping(project.sequences, project.tracks, segs, project.voiceMap, speakerOverrides);
  const route = mapping.get(speaker);
  if (!route) throw new Error(`no recording mapped for speaker "${speaker}" — pass --speakers like the build`);
  const windows = getActiveWindows(route.mediaRefId, project.compositions);
  const routed = windows ? { ...route, alignment: filterAlignmentByWindows(route.alignment, windows) } : route;
  return { speaker, takes: findTakes(takeText(segs[0]), routeAlignment(routed, oneSpeaker)) };
}
