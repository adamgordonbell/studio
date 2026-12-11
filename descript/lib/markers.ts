/**
 * markers.ts — reading and rewriting a composition's heading markers.
 *
 * `build-composition.ts` writes one `markerComponent` per `##` heading in the draft,
 * anchored as `{tauId, location}` on the composition's `noAudioTrack`. Anchors are
 * TAU-RELATIVE, not absolute time, which is why they survive every ripple the edit
 * pipeline does: draft2 went 749 → 795 taus through a five-op batch and kept all 31
 * markers in the right places.
 *
 * That makes the marker set the composition's own record of WHERE the sections start —
 * strictly better than recovering the same positions by matching heading text against a
 * re-transcription of the exported audio, which is what the older route did (and why it
 * needed a glossary prompt to fight mishearings). `descript chapters` (lib/chapters.ts)
 * turns the set into chapters.
 *
 * What markers do NOT carry is the PUBLISHED heading text: build wrote the draft's
 * working section names ("Cold open - neighbor and the side gig text (A)"), while what
 * ships is a rewritten 51-char curiosity hook. `setMarkerTextEdits` closes that gap by
 * rewriting the text in place, leaving every anchor untouched — so positions stay
 * exactly where editing put them and only the labels change.
 *
 * PURE. Comp times are the composition clock (cumulative rendered duration in timeline
 * order), the same clock tau-suspect-sliver reports and the FST viewer draws. No source
 * or sequence times appear here — mixing those clocks is the standing bug in this area.
 */

import type { ResolvedProject, Composition, MarkerComponent } from "./types.js";
import { isMarkerComponent } from "./types.js";
import type { Edit } from "./store/types.js";
import { toMappedSegments } from "./script-convert.js";
import { markdownToScript } from "./script.js";

export interface MarkerAt {
  /** the marker's own id — stable across edits, the handle for a rewrite */
  id: string;
  /** current label (build writes "## Heading"; the hashes are part of the text) */
  text: string;
  /** the tau it hangs off */
  tauId: string;
  /** composition playback time of that tau's start, in seconds */
  compTime: number;
  /** seconds until the next marker (or the end of the composition) */
  spanS: number;
  /**
   * Estimated seconds from the tau's start to the anchor, for an anchor that sits INSIDE the
   * tau (`location` > 0 — a contiguous merge leaves markers there). Proportional to the
   * anchor's character position in the tau's text, so an estimate. 0 for the usual
   * start-of-tau anchor. `compTime` and `spanS` do not include it.
   */
  inTauS: number;
}

const mss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
export const markerTime = mss;

/** Rendered length of a tau on the composition clock (source duration ÷ speed). */
function rendered(tau: { audioSegment?: { duration?: number; speed?: number } }): number {
  const a = tau.audioSegment;
  if (!a) return 0;
  return (a.duration ?? 0) / (a.speed || 1);
}

function markersOf(comp: Composition): MarkerComponent[] {
  const components = comp.timeline?.noAudioTrack?.components ?? [];
  return components.filter(isMarkerComponent);
}

/**
 * Every marker in a composition, in timeline order, with its playback time.
 *
 * Ordered by WHERE THE ANCHOR SITS, not by the order the components happen to be stored
 * in — an edit that splits or removes taus can leave the stored order stale, and a TOC
 * built from a stale order would put chapters out of sequence. A marker whose anchor tau
 * no longer exists is dropped rather than guessed at: reporting it at time 0 would put a
 * phantom chapter at the top of the episode.
 */
export function listMarkers(project: ResolvedProject, compositionName?: string): MarkerAt[] {
  const rc = compositionName
    ? project.compositions.find((c) => c.composition.name === compositionName)
    : project.compositions[0];
  if (!rc) return [];
  const comp = rc.composition;

  const startOf = new Map<string, number>();
  const tauOf = new Map<string, { lengthS: number; chars: number }>();
  let at = 0;
  for (const tau of comp.timeline?.superTau?.taus ?? []) {
    startOf.set(tau.id, at);
    tauOf.set(tau.id, { lengthS: rendered(tau), chars: tau.text?.string?.length ?? 0 });
    at += rendered(tau);
  }
  const total = at;

  const out: MarkerAt[] = [];
  for (const m of markersOf(comp)) {
    const compTime = startOf.get(m.tauAnchor?.tauId ?? "");
    if (compTime == null) continue; // anchor tau is gone — drop, never assume 0
    const tau = tauOf.get(m.tauAnchor.tauId);
    const location = m.tauAnchor.location ?? 0;
    const inTauS = tau && tau.chars > 0 && location > 0 ? (Math.min(location, tau.chars) / tau.chars) * tau.lengthS : 0;
    out.push({ id: m.id, text: m.text, tauId: m.tauAnchor.tauId, compTime, spanS: 0, inTauS });
  }
  out.sort((a, b) => a.compTime - b.compTime);
  for (let i = 0; i < out.length; i++) {
    out[i].spanS = (i + 1 < out.length ? out[i + 1].compTime : total) - out[i].compTime;
  }
  return out;
}

/**
 * Rewrite marker labels in place, matched BY ID.
 *
 * By id and not by position, because the caller has to have listed the markers to decide
 * what to call them, and between that list and this edit the set could have changed. An
 * id that is no longer present is an error rather than a skip — silently dropping one
 * would relabel every OTHER section correctly and leave one stale, which reads as a
 * content mistake rather than a failed edit.
 */
export function setMarkerTextEdits(
  project: ResolvedProject,
  compositionName: string,
  texts: { id: string; text: string }[],
): Edit[] {
  const rc = project.compositions.find((c) => c.composition.name === compositionName);
  if (!rc) throw new Error(`setMarkerTextEdits: composition "${compositionName}" not found`);
  const present = new Set(markersOf(rc.composition).map((m) => m.id));
  const missing = texts.filter((t) => !present.has(t.id)).map((t) => t.id);
  if (missing.length > 0) {
    throw new Error(
      `setMarkerTextEdits: ${missing.length} marker(s) no longer in "${compositionName}" (${missing.slice(0, 3).join(", ")}) — re-list and rebuild the rewrite`,
    );
  }
  const changed = texts.filter((t) => {
    const cur = markersOf(rc.composition).find((m) => m.id === t.id);
    return cur && cur.text !== t.text;
  });
  if (changed.length === 0) return [];
  return [{ type: "setMarkerTexts", compositionId: rc.composition.id, texts: changed }];
}

/**
 * Parse a heading list back out of markdown — the `##` lines, in document order.
 *
 * Used to take the rewritten headings from a transcript (or a scratch list) and pair them
 * positionally with the marker list. Positional pairing is only safe when the counts
 * match, which the caller checks: headings-clean is allowed to ADD and MERGE headings, and
 * a silent off-by-one there would shift every subsequent chapter title by one section.
 */
export function headingsFromMarkdown(md: string): string[] {
  const out: string[] = [];
  for (const line of md.split("\n")) {
    const m = /^(#{1,6})\s+(.*\S)\s*$/.exec(line);
    if (m) out.push(m[2]);
  }
  return out;
}

// ─── replace the whole heading set from an edited transcript ────────────────

export interface SetMarkersStats {
  compositionName: string;
  /** headings found in the submitted file */
  headings: number;
  /** markers the composition carried before */
  before: number;
  added: number;
  /** markers the file did not ask for — scaffolding, cut sections, mid-paragraph anchors */
  dropped: number;
  droppedTitles: string[];
  unchanged: number;
}

/** Words only, case- and punctuation-insensitive — the comparison that decides whether
 *  the file still describes THIS composition. Formatting churn (line wrapping, smart
 *  quotes) must not read as drift; a changed word must. */
function wordsOf(s: string): string[] {
  return s.toLowerCase().replace(/[^a-z0-9'\s]/g, " ").split(/\s+/).filter(Boolean);
}

/**
 * Rebuild a composition's headings from a transcript that carries them.
 *
 * The workflow this serves: dump the composition, hand the markdown to whatever writes
 * good headings, hand it back. That pass ADDS headings in long stretches, MERGES ones
 * sitting too close, and rewords the rest — so relabelling in place cannot express it.
 * Here the file's `##` lines ARE the heading set: whatever it contains is what the
 * composition ends up with, and markers it does not mention are removed.
 *
 * A heading anchors to the tau of the paragraph that FOLLOWS it — what "this heading
 * introduces this section" means, and the same anchor build chose. Trailing headings with
 * no paragraph after them are dropped; an anchor past the end would render as a chapter
 * sitting on the outro.
 *
 * THE GUARD. Anchoring is positional: the Nth paragraph in the file is the Nth tau. That
 * holds only while the file's speech is untouched, so the speech is compared word-for-word
 * against the composition and any drift is refused outright. Same contract as
 * apply-strikes ("add markers only, change no other words"), and the same reasoning:
 * silently mapping a drifted file puts every later heading in the wrong place, which reads
 * as an editorial mistake rather than a failed import.
 */
export function computeSetMarkersEdits(
  project: ResolvedProject,
  compositionName: string,
  markdown: string,
): { edits: Edit[]; stats: SetMarkersStats } {
  const rc = project.compositions.find((c) => c.composition.name === compositionName);
  if (!rc) throw new Error(`computeSetMarkersEdits: composition "${compositionName}" not found`);

  // MATCH ON THE WORD STREAM, not on paragraph indices. `dump` runs its script through
  // `coalesceScript` (adjacent same-speaker taus merge into one paragraph) and then
  // `flattenInternalParagraphs` (an in-tau newline becomes its own block), so the file's
  // paragraph count has no fixed relationship to the tau count — draft2 renders 986 taus
  // as 459 paragraphs. Word ORDER survives both transforms untouched, so that is what the
  // anchoring rides on, and regrouping paragraphs is then not drift.
  const mapped = toMappedSegments(rc, project.sequences, project.voiceMap);
  const stream: { w: string; tauId: string }[] = [];
  for (const m of mapped) {
    if (m.segment.type !== "speech" || !m.tau) continue;
    for (const w of wordsOf(m.segment.text)) stream.push({ w, tauId: m.tau.id });
  }

  const fileSegs = markdownToScript(markdown).segments;
  const markers: { tauId: string; text: string }[] = [];
  let cursor = 0;
  let pending: string[] = [];
  for (const seg of fileSegs) {
    if (seg.type === "heading") {
      // Anchor to whatever the NEXT word belongs to — "this heading introduces what
      // follows", which is also the anchor `build` picks.
      //
      // Stored BARE, without the markdown hashes. `script-convert` reads a marker's text
      // through /^(#{1,6})\s+(.*)/ and treats an unmatched one as level 1, so hashes here
      // survive a dump as heading LEVEL rather than as characters — but Descript's own
      // marker UI renders the text verbatim, so a stored "## " shows up as those two
      // characters in the app. Every marker Descript and `build` produced in this project
      // stores bare text; matching that keeps one convention instead of two.
      pending.push(seg.text);
      continue;
    }
    const fw = wordsOf(seg.text);
    if (fw.length === 0) continue;
    if (pending.length > 0 && cursor < stream.length) {
      for (const text of pending) markers.push({ tauId: stream[cursor].tauId, text });
      pending = [];
    }
    for (const w of fw) {
      if (cursor >= stream.length) {
        throw new Error(
          `Speech drift in "${compositionName}": the file runs past the end of the composition (at "${w}"). ` +
            `Headings may be added, moved or removed; the transcript itself must be untouched. Re-dump and redo the heading pass.`,
        );
      }
      if (stream[cursor].w !== w) {
        const near = stream.slice(Math.max(0, cursor - 6), cursor + 6).map((s) => s.w).join(" ");
        throw new Error(
          `Speech drift in "${compositionName}" at word ${cursor + 1} — the transcript was edited, not just the headings.\n` +
            `  file: …${w}…\n  comp: …${near}…\nRe-dump and redo the heading pass.`,
        );
      }
      cursor++;
    }
  }
  if (cursor !== stream.length) {
    throw new Error(
      `Speech drift in "${compositionName}": the file covers ${cursor} of ${stream.length} words. ` +
        `Headings may be added, moved or removed; the transcript itself must be untouched. Re-dump and redo the heading pass.`,
    );
  }
  // `pending` left non-empty = trailing headings with nothing after them — dropped, since
  // an anchor past the last word would render as a chapter sitting on the outro.

  const before = listMarkers(project, compositionName);
  const key = (m: { tauId: string; text: string }) => `${m.tauId} ${m.text}`;
  const beforeKey = new Set(before.map(key));
  const afterKey = new Set(markers.map(key));

  // Counted per MARKER, not per tau. A per-tau definition hides exactly the case this
  // operation exists to expose: draft scaffolding ("Act 3 - Cheat Check") and markers whose
  // section was cut both sit on a tau that ALSO carries a surviving heading, so a tau-level
  // "removed" reports 0 while eight markers quietly vanish. Anything the file did not ask
  // for is a drop, and the dropped titles are listed so the operator can read them rather
  // than infer them from a count.
  const stats: SetMarkersStats = {
    compositionName,
    headings: markers.length,
    before: before.length,
    added: markers.filter((m) => !beforeKey.has(key(m))).length,
    dropped: before.filter((m) => !afterKey.has(key(m))).length,
    droppedTitles: before.filter((m) => !afterKey.has(key(m))).map((m) => m.text.replace(/^#+\s*/, "")),
    unchanged: markers.filter((m) => beforeKey.has(key(m))).length,
  };

  const same = before.length === markers.length && markers.every((m) => beforeKey.has(key(m)));
  if (same) return { edits: [], stats };
  return { edits: [{ type: "setMarkers", compositionId: rc.composition.id, markers }], stats };
}
