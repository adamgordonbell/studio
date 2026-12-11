/**
 * chapters.ts — a composition's heading markers as podcast chapters.
 *
 * A marker's composition time IS its time in the exported file: the export renders the
 * composition clock sample for sample, and encoding to MP3 does not move anything. Measured
 * on two published episodes against word times from a transcription of the final MP3, every
 * marker landed within half a second of its section's first word across 50+ minutes, with no
 * drift. So chapter times can be read straight off the project instead of being recovered by
 * transcribing the finished audio and text-matching each heading into it.
 *
 * That holds only while the published file has the same clock as the composition. Anything
 * added in front after the export (an intro sting, a pre-roll) moves every chapter by its
 * length: `offsetS` says by how much. Audio inserted or removed in the MIDDLE after export
 * cannot be expressed as one offset; make that change in the composition, or fall back to
 * aligning against the final audio. Audio appended at the end changes nothing but the last
 * chapter's end, which comes from the file's own duration.
 *
 * PURE. Three shapes come out of the same chapter list:
 *   - Podcasting 2.0 chapters JSON (`<podcast:chapters>`, version 1.2.0)
 *   - FFMETADATA1, which ffmpeg turns into ID3v2 CHAP/CTOC frames (see chapters-mp3.ts)
 *   - a heading TOC for a Hugo page: one entry per chapter with the heading's anchor id
 */

import type { MarkerAt } from "./markers.js";

export interface Chapter {
  title: string;
  /** seconds from the start of the published file */
  startTime: number;
  /** markdown heading level the marker carried (`### x` → 3); 2 when it carried none */
  level: number;
}

export interface ChapterOptions {
  /** seconds added to every marker: the length of whatever was put in front after export */
  offsetS?: number;
}

export interface ChapterSet {
  chapters: Chapter[];
  /** markers left out, and why — shown to the operator, never silently lost */
  dropped: { title: string; reason: string }[];
  /** titles whose time is an estimate (the anchor sits inside a clip, not at its start) */
  estimated: string[];
}

const ms = (t: number) => Math.round(t * 1000);
const round3 = (t: number) => ms(t) / 1000;

/** A marker's text is either bare or carries markdown hashes; the hashes are the level. */
function splitHeading(text: string): { title: string; level: number } {
  const m = /^(#{1,6})\s+(.*)$/.exec(text.trim());
  return m ? { title: m[2].trim(), level: m[1].length } : { title: text.trim(), level: 2 };
}

/**
 * Markers → chapters, in playback order.
 *
 * Two markers on the same instant cannot both be chapters (the second would have no
 * length, and players show whichever they read last). The first one stored is kept and the
 * other is reported: a composition that still carries the draft's working section names
 * beside the published headings has exactly this shape, and the fix is to rewrite the
 * marker set (`descript markers --set-from`), not to guess here.
 */
export function chaptersFromMarkers(markers: Pick<MarkerAt, "text" | "compTime" | "inTauS">[], opts: ChapterOptions = {}): ChapterSet {
  const offsetS = opts.offsetS ?? 0;
  const out: ChapterSet = { chapters: [], dropped: [], estimated: [] };
  const placed = markers
    .map((m, i) => ({ ...splitHeading(m.text), startTime: round3(m.compTime + (m.inTauS ?? 0) + offsetS), estimated: (m.inTauS ?? 0) > 0, i }))
    .sort((a, b) => a.startTime - b.startTime || a.i - b.i);
  for (const m of placed) {
    if (m.title === "") {
      out.dropped.push({ title: "(empty)", reason: "marker has no text" });
      continue;
    }
    if (m.startTime < 0) {
      out.dropped.push({ title: m.title, reason: "starts before the file does (negative offset)" });
      continue;
    }
    const prev = out.chapters[out.chapters.length - 1];
    if (prev && prev.startTime === m.startTime) {
      out.dropped.push({ title: m.title, reason: `same start as "${prev.title}"` });
      continue;
    }
    out.chapters.push({ title: m.title, startTime: m.startTime, level: m.level });
    if (m.estimated) out.estimated.push(m.title);
  }
  return out;
}

// ─── Podcasting 2.0 chapters JSON ───────────────────────────────────────────

export interface PodcastChapters {
  version: "1.2.0";
  chapters: { startTime: number; title: string }[];
}

/** The JSON a feed's `<podcast:chapters url=… type="application/json+chapters">` points at. */
export function toPodcastChapters(chapters: Chapter[]): PodcastChapters {
  return { version: "1.2.0", chapters: chapters.map((c) => ({ startTime: c.startTime, title: c.title })) };
}

/**
 * Read chapters back from JSON: either a Podcasting 2.0 chapters file or a bare array of
 * `{title, startTime}` (also accepted: `{text, compTime}`, the shape of a marker listing).
 * This is the input for writing chapters into a file without a Descript project at hand.
 */
export function chaptersFromJson(json: unknown, opts: ChapterOptions = {}): ChapterSet {
  const list: unknown = Array.isArray(json) ? json : (json as { chapters?: unknown } | null)?.chapters;
  if (!Array.isArray(list)) throw new Error("chapters JSON: expected an array, or an object with a `chapters` array");
  const markers = list.map((raw, i) => {
    const e = raw as Record<string, unknown>;
    const text = e.title ?? e.text;
    const t = e.startTime ?? e.compTime;
    if (typeof text !== "string" || typeof t !== "number" || !Number.isFinite(t)) {
      throw new Error(`chapters JSON: entry ${i + 1} needs a string title and a numeric startTime (seconds)`);
    }
    return { text, compTime: t, inTauS: 0 };
  });
  return chaptersFromMarkers(markers, opts);
}

// ─── FFMETADATA1 (→ ID3v2 CHAP/CTOC through ffmpeg) ─────────────────────────

/** ffmetadata escapes `=`, `;`, `#`, `\` and newline with a backslash. */
const ffEscape = (s: string) => s.replace(/([=;#\\\n])/g, "\\$1");

/**
 * Chapters as an ffmpeg metadata file. Every chapter needs an END, which is the next
 * chapter's start and, for the last one, `durationS`: the length of the file the chapters
 * are going into. Chapters starting at or past that length are an error, not a clamp: they
 * mean the chapters and the file are on different clocks.
 */
export function toFfmetadata(chapters: Chapter[], durationS: number): string {
  const late = chapters.filter((c) => c.startTime >= durationS);
  if (late.length > 0) {
    throw new Error(
      `${late.length} chapter(s) start at or after the end of the audio (${durationS.toFixed(1)}s), first: "${late[0].title}" at ${late[0].startTime.toFixed(1)}s. ` +
        `The chapters and the file are on different clocks.`,
    );
  }
  const lines = [";FFMETADATA1"];
  chapters.forEach((c, i) => {
    const end = i + 1 < chapters.length ? chapters[i + 1].startTime : durationS;
    lines.push("", "[CHAPTER]", "TIMEBASE=1/1000", `START=${ms(c.startTime)}`, `END=${ms(end)}`, `title=${ffEscape(c.title)}`);
  });
  return lines.join("\n") + "\n";
}

// ─── heading TOC for a Hugo page ────────────────────────────────────────────

export interface TocEntry {
  /** the anchor id Hugo gives the heading with this title */
  id: string;
  title: string;
  /** MM:SS (minutes run past 59 rather than rolling into hours) */
  time: string;
  /** whole seconds, for a player's seek */
  seconds: number;
  level: number;
}

/**
 * The id Hugo's Goldmark renderer gives a heading: inline markdown dropped, typographer
 * substitutions applied first (`--` is one dash by the time the id is made), lowercased,
 * letters/digits/hyphen/underscore kept, each whitespace character turned into a hyphen and
 * everything else removed. Runs are NOT collapsed ("a & b" → "a--b") and trailing hyphens stay.
 */
export function headingAnchor(title: string): string {
  const text = title
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/---/g, "—")
    .replace(/--/g, "–")
    .replace(/\.\.\./g, "…")
    .toLowerCase();
  let slug = "";
  for (const ch of text) {
    if (/[\p{L}\p{N}_-]/u.test(ch)) slug += ch;
    else if (ch === " " || ch === "\t" || ch === "\n") slug += "-";
  }
  return slug.replace(/^-+/, "");
}

/** One TOC entry per chapter. Seconds are floored: a seek should land just before the section, not inside it. */
export function toToc(chapters: Chapter[]): TocEntry[] {
  return chapters.map((c) => {
    const seconds = Math.floor(c.startTime);
    const time = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
    return { id: headingAnchor(c.title), title: c.title, time, seconds, level: c.level };
  });
}
