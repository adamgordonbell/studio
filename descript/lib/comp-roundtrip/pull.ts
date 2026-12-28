/**
 * comp-roundtrip/pull.ts — a composition as editable pair-format markdown plus the word map
 * that ties every word back to the clip and source time it plays from.
 *
 * The markdown is what an editor (a person, /pair-rework, the judges) reads and changes; the map
 * is what `push.ts` diffs the edited markdown against. Every word in the markdown is audio in the
 * comp — blocked clips and spacers contribute none — so the pull IS the transcript of the cut.
 *
 * Lines: a new `> Speaker:` line starts at a speaker change, at a heading marker, and at a splice
 * (the next word plays from more than SPLICE_GAP seconds away in source, or from earlier). Heading
 * markers on the noAudioTrack become `## text` lines before their tau's first word.
 *
 * Pure: takes a ResolvedProject, returns strings and data.
 */

import { later, type RefT } from "../clock-types.js";
import type { FormattedWord, ResolvedProject, ResolvedComposition, ResolvedSequence, Tau } from "../types.js";
import { isMarkerComponent } from "../types.js";
import { clipOut, isActiveAudioTau, compPlaces } from "../coordinate-clock.js";
import { refWordsStandIn, type CompWord, type RefWords } from "../text-layer.js";
import { sliceFormattedWords } from "../text/resolve-formatted-words.js";
import { compClipWords } from "../comp-words.js";
import { tokenKey } from "../word-key.js";
import { findComp } from "../comp-edits.js";
import { speakerLabelFor } from "../script.js";
import { formatTime } from "../utils.js";

/** A source jump bigger than this (or any backwards jump) between consecutive words starts a new line. */
export const SPLICE_GAP = 3.0;

/** One word of the pull. Short field names keep a 10k-word map small; the keys are
 *  t/n = text (written / normalized), tau/ti = clip, s/e = source time, sp = speaker, c = comp time. */
export interface MapWord {
  /** The word as written in the markdown (formatted, with its punctuation). */
  t: string;
  /** tokenKey(t) — what the diff compares. */
  n: string;
  /** The comp tau it plays from, and that tau's index among comp taus at pull time. */
  tau: string;
  ti: number;
  /** Source time (the tau's audioSegment.offset space). */
  s: RefT;
  e: RefT;
  sp: string;
  /** words of the recording between the word before it and this one are cut out: ` ... ` in a line */
  cut?: true;
  /** Comp time the word starts at, at pull time (for mapping ear-note times across edits). */
  c?: number;
}

/** A heading line carries the marker it came from; a speech line its word range [g0, g1). */
export type MapLine = { h: string; m: string } | { sp: string; w: [number, number] };

export interface PullMap {
  version: 1;
  comp: string;
  /** Every comp tau id in order at pull time (spacers and blocked included) — the identity baseline. */
  taus: string[];
  words: MapWord[];
  lines: MapLine[];
  /** the unlabelled speaker: whose the markdown's bare lines are, and the recording they are said in.
   *  (The name is the one map files on disk have.) */
  narrator?: UnlabelledVoice;
}

export interface UnlabelledVoice { voice: string; ref: string }

/** The voice of the sequence bare paragraphs are cut from, as a pull writes it. */
export function unlabelledVoice(project: ResolvedProject, { mediaRef, formattedWords }: ResolvedSequence): UnlabelledVoice {
  const first = formattedWords.find((w) => w.speaker?.speakerId);
  return { voice: first ? speakerOf(project, first) : "Narrator", ref: mediaRef.id };
}

export interface PullResult {
  markdown: string;
  map: PullMap;
  /** The same lines prefixed with their comp start time (`[m:ss]`) — a read-only view for finding ear notes. */
  timed: string;
}

/** Speaker display name: the voice name, title-cased ("host" → "Host"), as a label can hold it. */
function displayName(raw: string): string {
  return raw ? speakerLabelFor(raw[0].toUpperCase() + raw.slice(1)) : "Unknown";
}

/** Words → speaker refs for a comp: the same registration toMappedSegments does (combined ref + per-track refs). */
export function refWordsFor(project: ResolvedProject): Map<string, RefWords> {
  const refToWords = new Map<string, RefWords>();
  for (const seq of project.sequences) {
    if (seq.mediaRef?.id && seq.formattedWords) refToWords.set(seq.mediaRef.id, seq.formattedWords);
    for (const track of seq.tracks) {
      if (track.mediaRef?.id && track.formattedWords && !refToWords.has(track.mediaRef.id)) {
        refToWords.set(track.mediaRef.id, track.formattedWords);
      }
    }
  }
  return refToWords;
}

export function speakerOf(project: ResolvedProject, w: FormattedWord): string {
  const id = w.speaker?.speakerId;
  return displayName(id ? project.voiceMap.byId.get(id) ?? "" : "");
}

/** The words a comp tau plays, in order, with source times. Blocked taus, spacers and script clips play none. */
export function tauWords(tau: Tau, refToWords: Map<string, RefWords>): CompWord[] {
  if (!isActiveAudioTau(tau)) return [];
  const seg = tau.audioSegment;
  const refWords = refToWords.get(seg.mediaRefId) ?? [];
  // Pairing carries each ref word's speaker onto the clip's word (wordsToAlignment).
  return compClipWords(tau, refWords) ?? refWordsStandIn(sliceFormattedWords(refWords, seg.offset, seg.duration));
}

export interface TauMarker { id: string; text: string; location: number }

export function markersByTau(rc: ResolvedComposition): Map<string, TauMarker[]> {
  const out = new Map<string, TauMarker[]>();
  for (const c of rc.composition.timeline?.noAudioTrack?.components ?? []) {
    if (isMarkerComponent(c) && c.text && c.tauAnchor?.tauId && !c.isBlocked) {
      const list = out.get(c.tauAnchor.tauId) ?? [];
      list.push({ id: c.id, text: c.text, location: c.tauAnchor.location ?? 0 });
      out.set(c.tauAnchor.tauId, list);
    }
  }
  for (const list of out.values()) list.sort((a, b) => a.location - b.location);
  return out;
}

/** Character offset of each word inside its tau's text (the unit a marker's tauAnchor.location
 *  counts in), found by walking the text left to right. */
export function wordLocations(tau: Tau, words: FormattedWord[]): number[] {
  const text = tau.text?.string ?? "";
  const out: number[] = [];
  let cur = 0;
  for (const w of words) {
    const at = text.indexOf(w.formatted, cur);
    if (at < 0) { out.push(cur); continue; }
    out.push(at);
    cur = at + w.formatted.length;
  }
  return out;
}

/** The comp's (speaker, normalized word) stream — the round-trip comparison key. */
export function compWordStream(project: ResolvedProject, compName: string): { sp: string; n: string; t: string }[] {
  const rc = findComp(project, compName);
  const refToWords = refWordsFor(project);
  const out: { sp: string; n: string; t: string }[] = [];
  for (const tau of rc.taus) {
    for (const w of tauWords(tau, refToWords)) {
      const n = tokenKey(w.formatted);
      if (n) out.push({ sp: speakerOf(project, w), n, t: w.formatted });
    }
  }
  return out;
}

export function pullComp(project: ResolvedProject, compName: string): PullResult {
  const rc = findComp(project, compName);
  const comp = rc.composition.name ?? compName;
  const refToWords = refWordsFor(project);
  const markers = markersByTau(rc);

  const words: MapWord[] = [];
  const lines: MapLine[] = [];
  const wordAt: number[] = []; // comp time of each word
  let lineStart = -1;
  let lineSp = "";
  const closeLine = () => {
    if (lineStart >= 0 && words.length > lineStart) lines.push({ sp: lineSp, w: [lineStart, words.length] });
    lineStart = -1;
  };

  let lastRef: string | undefined;
  /** Does this speaker say a word of the recording between these two times? What another says there is no cut of theirs. */
  const between = (ref: string | undefined, sp: string, from: RefT, to: RefT): boolean => {
    const said = refToWords.get(ref ?? "") ?? [], mid = (w: FormattedWord): number => (w.startTime + w.endTime) / 2;
    let lo = 0, hi = said.length; // in time order
    while (lo < hi) { const m = (lo + hi) >> 1; if (mid(said[m]) <= from) lo = m + 1; else hi = m; }
    for (; lo < said.length && mid(said[lo]) < to; lo++) if (tokenKey(said[lo].formatted) && speakerOf(project, said[lo]) === sp) return true;
    return false;
  };

  let pending: TauMarker[] = []; // markers past the last word of their tau: before the next word
  const emitHeads = (hs: TauMarker[]) => {
    if (!hs.length) return;
    closeLine();
    for (const h of hs) lines.push({ h: h.text.replace(/^#+\s*/, ""), m: h.id });
  };
  compPlaces(rc.taus).forEach(({ tau, start: clock }, ti) => {
    const heads = [...(markers.get(tau.id) ?? [])];
    const tw = tauWords(tau, refToWords), seg = tau.audioSegment;
    const locs = wordLocations(tau, tw);
    tw.forEach((w, wi) => {
      const n = tokenKey(w.formatted);
      // a marker belongs before the word its character location falls in (or the next one)
      const due = heads.filter((h) => h.location < locs[wi] + w.formatted.length);
      if (pending.length || due.length) {
        emitHeads([...pending, ...due]);
        pending = [];
        for (const d of due) heads.splice(heads.indexOf(d), 1);
      }
      if (!n || !seg) return;
      const sp = speakerOf(project, w);
      const prev = words[words.length - 1];
      const splice = prev && (w.startTime < prev.s - 1e-3 || w.startTime - prev.e > SPLICE_GAP);
      if (lineStart < 0 || sp !== lineSp || splice) {
        closeLine();
        lineStart = words.length;
        lineSp = sp;
      }
      const skipped = !splice && lineStart < words.length && lastRef === seg.mediaRefId && between(seg.mediaRefId, sp, prev.e, w.startTime);
      lastRef = seg.mediaRefId;
      const c = clipOut(seg, clock, later<RefT>(w.startTime, seg.offset)); // a word its clip starts partway into is heard from the clip's start
      words.push({ t: w.formatted, n, tau: tau.id, ti, s: w.startTime, e: w.endTime, sp, ...(skipped ? { cut: true } : {}), c: Math.round(c * 100) / 100 });
      wordAt.push(c);
    });
    pending.push(...heads);
  });
  emitHeads(pending);
  closeLine();

  const map: PullMap = { version: 1, comp, taus: rc.taus.map((t) => t.id), words, lines };
  return { ...writePull(map, wordAt), map };
}

/** A pull's lines as markdown, and as the read-only copy with times. `bare`: the lines (by index in
 *  `map.lines`) with no label. */
export function writePull(map: PullMap, wordAt: readonly number[] = map.words.map((w) => w.c ?? 0), bare: readonly boolean[] = []): Pick<PullResult, "markdown" | "timed"> {
  const { comp, words, lines } = map;
  const md: string[] = [`<!-- comp-pull: composition "${comp}" — edit lines, then comp-push; map in the .map.json beside this file -->`, ""];
  const timed: string[] = [`<!-- comp-pull: "${comp}" with comp start times — read-only; edit the plain .md -->`, ""];
  lines.forEach((l, i) => {
    if ("h" in l) {
      md.push(`## ${l.h}`, "");
      timed.push(`## ${l.h}`, "");
      return;
    }
    const text = words.slice(l.w[0], l.w[1]).map((x) => x.t).join(" ");
    // where words are cut out inside a line, a draft says so: without the mark it is no legal cut
    const cut = words.slice(l.w[0], l.w[1]).map((x, k) => (k && x.cut ? `... ${x.t}` : x.t)).join(" ");
    md.push(bare[i] ? cut : `> ${l.sp}: ${cut}`, "");
    timed.push(`[${formatTime(wordAt[l.w[0]])}] ${bare[i] ? "" : `${l.sp}: `}${text}`, "");
  });
  return { markdown: md.join("\n"), timed: timed.join("\n") };
}
