// client/source-frame.ts — one frame of the source panel: what is drawn, and what each spot on it
// means.
//
// In: the view, the panel's own playback state, the gesture and selection of the moment, and the
// labels already fetched. Out: a SourceFrame, which source-paint.ts draws and sourceHitAt reads.
// It is one of two things: the lanes of the selected clip's recording, or a notice saying why
// there are none. A notice has nothing on it to hit.
//
// The window and the grab rules are client/lane-geometry.ts. Times are sequence time as plain
// numbers; the callers brand them where they enter an edit.
//
// Must not know: the canvas, mouse events, the store's live state, or what a press does.

import { asSeq, plus } from "../lib/clock-types.js";
import type { CompT, SeqT } from "../lib/clock-types.js";
import { coverageSlack } from "../lib/label-coverage.js";
import type { MarkLabel, SeqLabel } from "../lib/labels.js";
import { trackById, type TrackRefId } from "../lib/id-types.js";
import { dragIntoGap, LANE_GAP_MIN_S, type GapKind, type LaneGap } from "../lib/fst/lane-gaps.js";
import { compToX, type LaidOut } from "../lib/fst/layout.js";
import type { TrackSilenceGesture } from "../lib/fst/silence-preview.js";
import { roomAround, spedInSource } from "../lib/fst/sped-clips.js";
import { onCross, type Cross, type Measure } from "./frame.js";
import {
  bandAt, clipCuts, edgeAt, focusedWindow, gapsOnLane, labelsInView, laneAtY, laneCuts, lockedWindow, pxToSec, rawUnderGap, srcAnchor,
  srcRulerStep, SRC_HANDLE_PX, timeAtX, type Lanes, type Win,
} from "./lane-geometry.js";
import { DPR, WORD_MIN_PXPS } from "./paint.js";
import { zoomBucket } from "./peaks.js";
import { isSourced, segRef, type KeptSegment, type SourcedSegment, type ViewSegment } from "../lib/fst/types.js";
import type { LaneTrack, SrcEdgeDrag, SrcEdgeHit } from "./store.js";
import { sounds, type Play } from "./transport-tick.js";
import { fmt, fmtR, rangeIn } from "./util.js";
import { markHover, markWords, wordText, type WordMark } from "./word-marks.js";
import type { LaneWord } from "../lib/fst/lane-words.js";

/** The whole-sequence strip along the top, CSS px and canvas px. */
const OVERVIEW_CSS = 24;
export const OVERVIEW = OVERVIEW_CSS * DPR;
/** Top of the lanes: the overview, then the ruler. */
export const RULER = 26 * DPR + OVERVIEW;
/** The strip of words at the foot of each lane: ticks and counts above, texts below. */
export const TICK_ROW = 18, WORD_STRIP = TICK_ROW + 24;
/** Room at the foot of each lane for its words. */
export const WORD_ROOM = WORD_STRIP + 2;

/** Fonts a width is measured in here and the text drawn in there. */
export const SOURCE_FONT = { lane: "15px -apple-system,sans-serif", solo: "600 14px -apple-system,sans-serif", word: "17px -apple-system,sans-serif", count: "600 13px -apple-system,sans-serif" };

type Span = [number, number];

/** What the frame reads of the view (the store's view slice is one). */
export interface SourceView extends LaidOut<ViewSegment> {
  pxps: number;
  scrollX: number;
  sel: number;
  srcNames: string[];
  refTracks: Readonly<Record<string, string[]>>;
  refTrackIds: Readonly<Record<string, TrackRefId[]>>;
  /** ref -> lanes -> audio spans */
  refClips: Readonly<Record<string, Span[][]>>;
  gapKinds: Readonly<Record<string, GapKind[][]>>;
  removedSpans: Readonly<Record<string, readonly (readonly { seq: Span; raw: Span | null }[])[]>>;
  srcRef: string | null;
  srcWords: readonly LaneWord[];
  srcWordsByRef: Readonly<Record<string, readonly LaneWord[]>>;
}

/** Which recording the panel shows, and its microphones. */
export interface LaneSet { ref: string | null; names: string[]; trackIds: TrackRefId[]; NT: number }

/** The panel's own transport (the store's playback slice is one). */
export interface SourcePlayback {
  srcFocus: boolean; srcPxps: number; srcCenter: SeqT; srcHead: SeqT; going: Play;
  soloTrack: number | null; spectroLane: number; headC: CompT;
}

export interface SourceInputs {
  view: SourceView;
  /** CSS px */
  width: number;
  laneH: number;
  play: SourcePlayback;
  /** a cut line being dragged */
  edge: SrcEdgeDrag | null;
  hoverEdge: SrcEdgeHit | null;
  hoverBand: { lane: number; gl: number; gr: number } | null;
  selection: (LaneTrack & { s0: number; s1: number }) | null;
  /** the finding being looked at */
  finding: readonly [number, number] | null;
  layers: Readonly<Record<string, boolean>>;
  /** a layer of label kinds is on */
  showLabels: boolean;
  /** each lane's labels; null while they are on their way or not wanted */
  labels: readonly (readonly SeqLabel[] | null)[];
  /** each lane's review marks */
  marks: readonly (readonly MarkLabel<SeqT>[])[];
  edit: boolean;
  measure: Measure;
  /** what a silence would cut; null when the edit would refuse it */
  silence: (g: TrackSilenceGesture) => readonly { s0: number; s1: number }[] | null;
}

export interface SoloButton { x: number; y: number; w: number; h: number; text: string; on: boolean }
interface LaneRow {
  y: number;
  name: string;
  /** frequency bands when the lane is a spectrogram, else null: a waveform */
  bands: number | null;
  solo: SoloButton | null;
  /** cut lines; the hovered one has a hint */
  cuts: { x: number; hint: string | null }[];
  tip: { x: number; text: string; live: boolean } | null;
}
export interface GapPaint {
  lane: number;
  kind: GapKind;
  x0: number;
  x1: number;
  w: number;
  /** hovered: the mask lifts, over the silenced audio when its place in the file is known */
  reveal: { wave: { t0: number; t1: number; x: number; w: number } | null } | null;
  /** what is written on it: its name, why it cannot be touched, or the ✕ that brings it back */
  says: { kind: "name" } | { kind: "locked" } | { kind: "restore"; cross: Cross; gl: number; gr: number } | null;
}
/** What stands for the words of one lane. */
export interface LaneMarks { lane: number; marks: WordMark[] }

interface Sized { w: number; h: number; cssH: number }
/** No lanes to show, and why. `caption` null leaves the panel's heading as it was. */
export interface SourceNotice extends Sized {
  kind: "notice";
  NT: number;
  why: { kind: "nothingSelected" } | { kind: "silence"; secs: number } | { kind: "struck"; secs: number; text: string } | { kind: "marker" } | { kind: "noAudio" };
  caption: string | null;
}
export interface SourcePanel extends Sized {
  kind: "lanes";
  win: Win;
  /** height of one lane */
  bandH: number;
  /** zoom bucket of the waveform tiles */
  bucket: number;
  lanes: Lanes & LaneSet & { /** every clip edge of this recording in view */ cuts: number[] };
  caption: string;
  focusNote: string;
  rows: LaneRow[];
  overview: { end: number; clips: { x: number; w: number }[][]; x0: number; w: number } | null;
  ruler: { x: number; label: string }[];
  /** the composition's clips of this recording */
  clips: { x0: number; x1: number; current: boolean; raw: { x: number; edge: number }[] }[];
  gaps: GapPaint[];
  /** the selected clip's own stretch */
  bright: { t0: number; t1: number } | null;
  words: { /** none when the words layer is off */ lanes: LaneMarks[]; /** where each word starts, when that layer is on */ lines: { x: number; lane: number }[] } | null;
  labels: { lane: number; show: readonly SeqLabel[] | string }[];
  marks: readonly (readonly MarkLabel<SeqT>[])[];
  freedom: { lanes: { lane: number; labels: readonly SeqLabel[] }[]; levels: boolean } | null;
  /** layers that are on but need a closer zoom */
  hidden: { labels: boolean; freedom: boolean };
  finding: { x0: number; x1: number } | null;
  head: { x: number; focused: boolean } | null;
  /** a cut line being dragged: what it will silence, or bring back */
  drag: { lane: number; restores: boolean; x0: number; x1: number; ticks: number[]; text: string } | null;
  selection: { track: LaneTrack; lane: number; s0: number; s1: number; x0: number; x1: number; text: string; cuts: Span[]; /** what the edit will cut */ silences: { s0: number; s1: number }[] | null } | null;
}
export type SourceFrame = SourceNotice | SourcePanel;

/** What is under a point. `t` is the sequence time a click there means. */
export type SourceTarget =
  /** the whole-sequence strip */
  | { kind: "overview"; t: SeqT }
  | { kind: "solo"; lane: number; t: SeqT }
  /** the ✕ of a removed band */
  | { kind: "restore"; lane: number; gl: number; gr: number; t: SeqT }
  | { kind: "selectionEdge"; track: LaneTrack; lane: number; end: "s0" | "s1"; /** its other end */ fixed: number; t: SeqT }
  | { kind: "cut"; edge: SrcEdgeHit; t: SeqT }
  | { kind: "lane"; lane: number; sped: boolean; t: SeqT }
  | { kind: "ruler"; t: SeqT };

/** A combined clip shows every microphone; a narration clip its own single track. */
export function laneSet(v: Pick<SourceView, "segs" | "sel" | "srcNames" | "refTracks" | "refTrackIds">): LaneSet {
  const ref = segRef(v.segs[v.sel]), names = (ref && v.refTracks[ref]) || v.srcNames;
  return { ref, names, trackIds: (ref && v.refTrackIds[ref]) || [], NT: Math.max(1, names.length) };
}

/** Said where a gesture on such a lane is let go: there is no track to edit. */
export const NO_TRACK = "this lane is not a track of the sequence: nothing to edit on it";
const laneName = (names: readonly string[], lane: number): string => names[lane] || "track " + lane;
/** The microphone a lane stands for now. Whatever acts on it later keeps this: another selected
 *  clip can put another recording's microphones on the lanes. */
export const trackOf = (f: SourcePanel, lane: number): LaneTrack =>
  ({ lane, name: laneName(f.lanes.names, lane), ref: f.lanes.ref, trackRef: f.lanes.trackIds[lane] ?? null });
/** Sequence time to canvas x. */
export const xAt = (f: Pick<SourcePanel, "win" | "w">, t: number): number => ((t - f.win.w0) / (f.win.w1 - f.win.w0)) * f.w;
/** Canvas x to sequence time. */
export const timeAt = (f: SourcePanel, x: number): SeqT => timeAtX(f.win, x, f.w);

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-3;

/** Drags on either side of a cut that borders a removed band do different things, so say both. */
const cutHint = (gapDir: number, name: string): string =>
  gapDir > 0 ? "← extend silence · shrink it →" : gapDir < 0 ? "← shrink silence · extend it →" : "drag to silence " + name;

function laneRow(inp: SourceInputs, p: Pick<SourcePanel, "win" | "w" | "bandH" | "lanes">, spectro: boolean, lane: number): LaneRow {
  const { play, hoverEdge: hover, measure } = inp, y = RULER + lane * p.bandH, name = laneName(p.lanes.names, lane);
  const nameW = measure(SOURCE_FONT.lane, name);
  let solo: SoloButton | null = null;
  if (p.lanes.NT > 1) {   // the state is in the words and the fill, never colour alone
    const on = play.soloTrack === lane, text = on ? "▶ SOLO · click for both" : play.soloTrack !== null ? "muted · solo" : "solo";
    solo = { x: 8 + nameW + 12, y: y + 2, w: measure(SOURCE_FONT.solo, text) + 22, h: 24, text, on };
  }
  const offered = inp.edit && !inp.edge, cuts = offered ? p.lanes.laneCuts[lane] : [];
  return {
    y, name, solo,
    // one band per two px or so, never upscaled into mush
    bands: spectro && play.spectroLane === lane ? Math.max(32, Math.min(256, Math.round((p.bandH - 8) / 2))) : null,
    cuts: cuts.map((t) => ({ x: xAt(p, t), hint: hover?.lane === lane && near(hover.cut, t) ? cutHint(hover.gapDir, name) : null })),
    tip: !offered ? null : {
      x: Math.max(8 + nameW + 8, (solo ? solo.x + solo.w : 0) + 10), live: cuts.length > 0,
      text: cuts.length ? "— grab a cut line & drag: into audio silences it, into a removed band brings it back" : "— no audio on this track here",
    },
  };
}

/** Every lane's audio across the sequence, and the window on screen. From the same spans a drag is
 *  held to, so the strip cannot disagree with the lanes under it. */
function overviewStrip(spans: readonly Span[][], { w0, w1 }: Win, width: number): SourcePanel["overview"] {
  const end = Math.max(0, ...spans.map((lane) => lane.reduce((m, [, b]) => Math.max(m, b), 0)));
  if (!(end > 0)) return null;
  const x = (t: number): number => (t / end) * width;
  return { end, clips: spans.map((lane) => lane.map(([a, b]) => ({ x: x(a), w: Math.max(1, x(b) - x(a)) }))), x0: x(w0), w: Math.max(3, x(w1) - x(w0)) };
}

function gapPaint(inp: SourceInputs, p: Pick<SourcePanel, "win" | "w" | "bandH" | "lanes">, lane: number, { start: gl, end: gr, kind, restorable }: LaneGap): GapPaint {
  const { w0, w1 } = p.win, t0 = Math.max(w0, gl), t1 = Math.min(w1, gr), x0 = xAt(p, t0), x1 = xAt(p, t1), w = Math.max(2, x1 - x0);
  const borders = (e: SrcEdgeHit | null): boolean => e?.lane === lane && (near(e.cut, gl) || near(e.cut, gr));
  const band = inp.hoverBand, hovered = band?.lane === lane && near(band.gl, gl) && near(band.gr, gr);
  let reveal: GapPaint["reveal"] = null;
  if (restorable && (hovered || borders(inp.edge) || borders(inp.hoverEdge))) {
    const raw = t1 > t0 ? rawUnderGap(inp.view.removedSpans[p.lanes.ref || ""]?.[lane], gl, gr) : null;
    const rawAt = (t: number, [a, b]: Span): number => a + ((t - gl) / (gr - gl)) * (b - a);
    reveal = { wave: raw && { t0: rawAt(t0, raw), t1: rawAt(t1, raw), x: x0, w: Math.max(1, x1 - x0) } };
  }
  const says: GapPaint["says"] =
    hovered && w > 34 ? (restorable ? { kind: "restore", cross: { x: x0 + 16, y: RULER + lane * p.bandH + 20 }, gl, gr } : { kind: "locked" })
    : w > 54 && !reveal ? { kind: "name" } : null;
  return { lane, kind, x0, x1, w, reveal, says };
}

/** This recording's words, each on the lane that says it. Texts and word lines need a close zoom. */
function wordsInView({ layers, measure }: SourceInputs, p: Pick<SourcePanel, "win" | "w" | "lanes">, words: readonly LaneWord[], close: boolean): SourcePanel["words"] {
  const { NT } = p.lanes, [lo, hi] = rangeIn(words, p.win.w0, p.win.w1), said: LaneWord[][] = Array.from({ length: NT }, () => []);
  for (let i = lo; i < hi; i++) said[Math.min(NT - 1, words[i].k)].push(words[i]);
  const xOf = (w: LaneWord): number => xAt(p, w.t), widthOf = close ? (w: LaneWord): number => measure(SOURCE_FONT.word, wordText(w)) : null;
  return {
    lanes: layers.s_words ? said.map((ws, lane) => ({ lane, marks: markWords(ws, xOf, widthOf) })) : [],
    lines: layers.s_wordlines && close ? said.flatMap((ws, lane) => ws.map((w) => ({ x: xOf(w), lane }))) : [],
  };
}

/** A labeling covers a fixed stretch. One that stops short of the recording looks like a broken
 *  layer, so the heading names it. */
function coverageNote(inp: SourceInputs, { ref, names }: LaneSet): string {
  if (!inp.showLabels && !inp.layers.s_free) return "";
  const extent = inp.view.segs.reduce((m, k) => (k.type === "kept" && k.sourceId === ref ? Math.max(m, k.sourceEnd) : m), 0);
  const short = inp.labels.flatMap((labels, i) => {
    const to = labels?.at(-1)?.end ?? 0;
    return labels && extent - to > coverageSlack(extent) ? [laneName(names, i) + " ends " + fmt(to)] : [];
  });
  return short.length ? " · ⚠ labeling stops short of the " + fmt(extent) + " source (" + short.join("; ") + ") — re-run: just descript label" : "";
}

function laneLabels(inp: SourceInputs, p: Pick<SourcePanel, "win" | "lanes">): SourcePanel["labels"] {
  return inp.labels.flatMap((labels, lane): SourcePanel["labels"] => {
    if (!labels) return [];
    if (labelsInView(labels, p.win)) return [{ lane, show: labels }];
    const name = laneName(p.lanes.names, lane), last = labels.at(-1);
    return [{ lane, show: last ? `no labels in view on ${name} — this labeling ends at ${fmt(last.end)} · re-run: just descript label`
      : `no label data for ${name} — run: just descript label` }];
  });
}

/** A drag into the audio silences it, drawn as what the edit will cut, with a tick where the
 *  pointer and the cut differ. A drag into a removed band brings audio back, exactly. */
function edgeDrag(inp: SourceInputs, p: Pick<SourcePanel, "win" | "w" | "lanes">): SourcePanel["drag"] {
  const d = inp.edge;
  if (!inp.edit || !d || d.lane >= p.lanes.NT) return null;
  const s0 = Math.min(d.cut, d.pos), s1 = Math.max(d.cut, d.pos), restores = dragIntoGap(d), name = laneName(p.lanes.names, d.lane);
  const cut = restores || !p.lanes.trackIds[d.lane] ? null : inp.silence({ op: "redact", track: trackById(p.lanes.trackIds[d.lane]), s0, s1 });
  const c0 = cut ? Math.min(...cut.map((x) => x.s0)) : s0, c1 = cut ? Math.max(...cut.map((x) => x.s1)) : s1;
  const secs = cut ? cut.reduce((t, x) => t + x.s1 - x.s0, 0) : s1 - s0;
  return {
    lane: d.lane, restores, x0: xAt(p, c0), x1: xAt(p, c1),
    ticks: [[s0, c0], [s1, c1]].filter(([r, c]) => !near(r, c)).map(([r]) => xAt(p, r)),
    text: (restores ? "restore " : "silence ") + name + " · " + secs.toFixed(2) + "s",
  };
}

function laneSelection(inp: SourceInputs, p: Pick<SourcePanel, "win" | "w" | "lanes">): SourcePanel["selection"] {
  const sel = inp.selection, { w0, w1 } = p.win;
  if (!inp.edit || !sel || sel.lane >= p.lanes.NT || sel.s1 <= w0 || sel.s0 >= w1) return null;
  const { s0, s1, ...track } = sel, { lane, trackRef } = track;
  const onScreen = (a: number, b: number): Span => [xAt(p, Math.max(w0, a)), xAt(p, Math.min(w1, b))];
  const silences = (trackRef && inp.silence({ op: "silence-range", track: trackById(trackRef), s0, s1 })?.map((x) => ({ s0: x.s0, s1: x.s1 }))) || null;
  const [x0, x1] = onScreen(s0, s1);
  return { track, lane, s0, s1, x0, x1, text: (s1 - s0).toFixed(2) + "s selected", silences, cuts: (silences ?? []).map((x) => onScreen(x.s0, x.s1)) };
}

/** The segment the panel shows, or why there is nothing to show. */
function shownClip(s: ViewSegment | undefined, names: readonly string[]): { clip: SourcedSegment } | Pick<SourceNotice, "why" | "caption"> {
  if (!s) return { why: { kind: "nothingSelected" }, caption: "click a clip in the fold lane above" };
  if (s.type === "silence") return { why: { kind: "silence", secs: s.dur }, caption: "inserted silence — no source" };
  if (s.type === "struck") return { why: { kind: "struck", secs: s.drawn, text: s.text }, caption: "struck out — takes no time" };
  if (!isSourced(s)) return { why: { kind: "marker" }, caption: null };
  return names.length ? { clip: s } : { why: { kind: "noAudio" }, caption: null };
}

export function sourceFrame(inp: SourceInputs): SourceFrame {
  const { view: v, play, layers, edit } = inp, set = laneSet(v), { ref, names, NT } = set;
  // Every lane grows for a spectrogram, not only the one that shows it: a cursor's y maps to a
  // lane by equal heights.
  const spectro = play.spectroLane >= 0 && play.spectroLane < NT;
  const cssH = 28 + OVERVIEW_CSS + NT * (spectro ? Math.max(260, inp.laneH) : inp.laneH);
  const size = { w: Math.floor(inp.width * DPR), h: Math.floor(cssH * DPR), cssH }, shown = shownClip(v.segs[v.sel], names);
  if (!("clip" in shown)) return { kind: "notice", ...size, NT, ...shown };
  const s = shown.clip;

  const viewW = inp.width || 1000, pxps = play.srcFocus ? play.srcPxps : v.pxps, close = pxps >= WORD_MIN_PXPS;
  const win = play.srcFocus ? focusedWindow(play.srcCenter, play.srcPxps, viewW) : lockedWindow(v, s, play.headC, compToX(v, play.headC), viewW);
  const { w0, w1 } = win, spans = (ref && v.refClips[ref]) || [], taus = edit ? spans : [];
  const p = {
    win, w: size.w, bandH: (size.h - RULER) / NT,
    lanes: {
      ...set, win, cssH, rulerCss: RULER / DPR, taus, gapKinds: v.gapKinds[ref || ""], sped: spedInSource(v.segs, ref),
      cuts: clipCuts(v.segs, ref, win), laneCuts: Array.from({ length: NT }, (_, i) => laneCuts(v.segs, ref, taus[i] ?? [], win)),
    },
  };
  const x = (t: number): number => xAt(p, t), inView = (t: number): boolean => t >= w0 && t <= w1;
  const clips = v.segs.filter((k): k is KeptSegment => k.type === "kept" && k.sourceId === s.sourceId && k.sourceEnd > w0 && k.sourceStart < w1);
  const kept = s.type === "kept", b0 = Math.max(w0, s.sourceStart), b1 = Math.min(w1, s.sourceEnd);
  const words = v.srcWordsByRef[ref || v.srcRef || ""] ?? (!ref || ref === v.srcRef ? v.srcWords : []);
  const wantWords = !!(layers.s_words || layers.s_wordlines) && words.length > 0;
  const ruler = [], step = srcRulerStep(w1 - w0);
  for (let t = Math.ceil(w0 / step) * step; t <= w1; t += step) ruler.push({ x: x(t), label: fmtR(t) });
  const headT = play.srcFocus ? play.srcHead : kept ? srcAnchor(v.segs, s, play.headC) : null;
  const plural = (n: number, what: string): string => n + " " + what + (n !== 1 ? "s" : "");
  return {
    kind: "lanes", ...size, ...p, ruler, bucket: zoomBucket(pxps),
    caption: `${plural(NT, "mic")} · ${plural(clips.length, "clip")} in view · current ${fmt(s.sourceStart)}–${fmt(s.sourceEnd)} (${(s.sourceEnd - s.sourceStart).toFixed(2)}s)` + coverageNote(inp, set),
    focusNote: play.srcFocus ? "◉ FOCUSED — " + fmt(play.srcHead) + (sounds(play.going, "src") ? " ▶" : "") + " · space=play source · click top to relock" : "",
    rows: Array.from({ length: NT }, (_, i) => laneRow(inp, p, spectro, i)),
    overview: overviewStrip(spans, win, size.w),
    clips: clips.map((k) => ({
      x0: x(Math.max(w0, k.sourceStart)), x1: x(Math.min(w1, k.sourceEnd)), current: k === s,
      raw: ([[k.rawStart, k.sourceStart], [k.rawEnd, k.sourceEnd]] as const).flatMap(([at, edge]) => (layers.s_raw && at != null && inView(at) ? [{ x: x(at), edge: x(edge) }] : [])),
    })),
    gaps: !edit ? [] : Array.from({ length: NT }, (_, lane) => gapsOnLane(p.lanes, lane)
      .filter((g) => g.end - g.start >= LANE_GAP_MIN_S && g.end >= w0 && g.start <= w1).map((g) => gapPaint(inp, p, lane, g))).flat(),
    bright: kept && b1 > b0 ? { t0: b0, t1: b1 } : null,
    words: wantWords ? wordsInView(inp, p, words, close) : null,
    labels: inp.showLabels && close ? laneLabels(inp, p) : [],
    marks: inp.showLabels && close ? inp.marks : [],
    freedom: layers.s_free && close ? { levels: pxps > 90, lanes: inp.labels.flatMap((labels, lane) => (labels ? [{ lane, labels }] : [])) } : null,
    hidden: { labels: inp.showLabels && !close, freedom: !!layers.s_free && !close },
    finding: inp.finding && { x0: x(inp.finding[0]), x1: x(inp.finding[1]) },
    head: headT != null && inView(headT) ? { x: x(headT), focused: play.srcFocus } : null,
    drag: edgeDrag(inp, p), selection: laneSelection(inp, p),
  };
}

// ── what is under a point (canvas px) ──

/** What lights up under the pointer. A cut line and the band it borders can both be. */
export function sourceHoverAt(f: SourcePanel, x: number, y: number): { edge: SrcEdgeHit | null; band: { lane: number; gl: number; gr: number } | null; sped: boolean } {
  const at = [f.lanes, x / DPR, y / DPR, f.w / DPR] as const;
  return { edge: edgeAt(...at), band: bandAt(...at), sped: laneAtY(f.lanes, y / DPR) >= 0 && !roomAround(f.lanes.sped, timeAt(f, x)) };
}

/** How far from a mark a hover still means it. */
const MARK_REACH = 8;

/** What the words under a point are, as a hover says it; null where the pointer is on none. */
export function sourceWordsAt(f: SourcePanel, x: number, y: number): string | null {
  const lane = laneAtY(f.lanes, y / DPR), inStrip = y - (RULER + (lane + 1) * f.bandH - WORD_STRIP);
  if (lane < 0 || inStrip < 0) return null;
  let best: WordMark | null = null, reach = MARK_REACH;
  for (const m of f.words?.lanes[lane]?.marks ?? []) {
    const off = Math.max(m.x - x, x - (m.x + m.w), 0);
    if ((m.kind === "text") === (inStrip >= TICK_ROW) && off < reach) { best = m; reach = off; }
  }
  return best && markHover(best);
}

/** What is under the point, the topmost first; null on a notice. */
export function sourceHitAt(f: SourceFrame, x: number, y: number): SourceTarget | null {
  if (f.kind === "notice") return null;
  if (f.overview && y < OVERVIEW) return { kind: "overview", t: plus(asSeq(0), Math.max(0, Math.min(1, x / f.w)) * f.overview.end) };
  const t = timeAt(f, x), lane = laneAtY(f.lanes, y / DPR);
  if (lane < 0) return { kind: "ruler", t };
  const solo = f.rows.findIndex(({ solo: b }) => b && x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h);
  if (solo >= 0) return { kind: "solo", lane: solo, t };
  for (const { says, lane: on } of f.gaps) if (says?.kind === "restore" && onCross(says.cross, x, y)) return { kind: "restore", lane: on, gl: says.gl, gr: says.gr, t };
  const sel = f.selection, reach = pxToSec(f.win, SRC_HANDLE_PX * DPR, f.w);
  if (sel?.lane === lane) for (const end of ["s0", "s1"] as const) if (Math.abs(t - sel[end]) <= reach) return { kind: "selectionEdge", track: sel.track, lane, end, fixed: end === "s0" ? sel.s1 : sel.s0, t };
  const { edge, sped } = sourceHoverAt(f, x, y);
  return edge ? { kind: "cut", edge, t } : { kind: "lane", lane, sped, t };
}
