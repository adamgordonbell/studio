/**
 * store.ts — the FST client's one hand-rolled typed emitter (migration-research/12 A1).
 *
 * The only mutable module state in the app. Named slices, one writer each; `update`
 * marks a slice dirty and fires ONE coalesced change per microtask (the dirty-slice
 * set), so N writes in a turn wake each subscriber once. Subscribers pull from
 * `store.state` — it is plain, JSON-ish, and dumpable via the `__state` debug hook
 * (reachable as `window.__state()` in the browser, since `globalThis === window` there).
 *
 * Chunk 1 lands the doc/sync/session slices (the whole-doc data plane); selection,
 * playback, and problems slices fold in as later chunks retire their module globals.
 */

import type { DescriptDocument, ResolvedProject } from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";
import type { RefScenes } from "./reality-schedule.js";
import type { RemovedSpan } from "../lib/fst/removed-spans.js";
import type { GapKind } from "./derive.js";
import type { RowRule } from "../lib/lint/rule-names.js";
import type { FindingRow, LintRow, QuestionSetSummary } from "../lib/fst/routes.js";
// Re-exported so widgets can name a gap kind without importing derive.js directly —
// derive is not in the widgets' sanctioned leaf set (test/widget-boundaries.test.ts),
// and the store, which already carries `gapKinds`, is the sanctioned way through.
export type { GapKind };
import type { CompT, TrackT, RefT, SeqT } from "./time.js";
import { asComp, asTrack, asSeq } from "./time.js";
import type { TrackRefId } from "../lib/id-types.js";

/** One in-flight optimistic edit (Chunk 2, migration-research/12 B1), and the stage it is at.
 *  The queue is single-entry: one of these, or null.
 *
 *    applyLocalEdit      → "hashing"  applied locally and rendered; the local hash is being computed
 *    finalizePendingHash → "posting"  hash known, write POST in flight
 *    confirmPending / rollbackPending → null  (confirmed, diverged, or dropped)
 *
 *  A stage change REPLACES the object, so "is my edit still the one in flight" is asked by
 *  `id` (isPending in apply.ts), never by object identity. Never persisted across reloads. */
interface PendingBase {
  /** this edit's identity for its own deferred steps (hash, POST, watchdog). */
  id: number;
  /** op-type key into `sync.optimistic` ("cut", …) — the fallback granularity. */
  op: string;
  /** the edit record (spec/params) that was applied — for the divergence log, not replay. */
  edit: unknown;
  /** the confirmed head seq the edit was applied against; carried in the write POST as
   *  `{baseSeq}` for the server's compare-and-set. */
  baseSeq: number;
  /** the confirmed doc plane to roll back to if this op is dropped (409 / head-moved). */
  rollback: { raw: DescriptDocument | null; resolved: ResolvedProject | null; seq: number; hash: string };
}
export type PendingOp =
  | (PendingBase & { stage: "hashing" })
  /** `localHash`: SHA-1 of the locally-applied doc, compared against the server's returned hash. */
  | (PendingBase & { stage: "posting"; localHash: string });

/** The client-held document plane: the parsed doc, its resolved view, and the sync
 *  stamps (`seq`/`hash`) the SSE confirm path compares against. The derived view model
 *  (segments/words/…) is produced from `resolved` by client/derive.ts. */
export interface DocSlice {
  raw: DescriptDocument | null;
  resolved: ResolvedProject | null;
  seq: number;
  hash: string;
}

export interface SyncSlice {
  frozen: boolean;
  serverSession: string | null;
  /** in-memory undo snapshot stack depth (server-reported) — diagnostic only; NOT the undo
   *  gate. There is no redo counterpart: that stack is gone, redo is a log question. */
  editDepths: { undo: number };
  /** whether ⌘Z / ⌘⇧Z have anything to act on, derived server-side from the ACTION LOG.
   *  This is the gate for the toolbar buttons and the two handlers — the stack depth above
   *  answers a different question and disagreed with the server (redo went dark after any undo,
   *  undo went dark after a restart). */
  editAvail: { undo: boolean; redo: boolean };
  /** sequence audio changed under us — peaks/audio caches want invalidating (A5). */
  audioStale: boolean;
  /** the single in-flight optimistic edit awaiting hash-confirm, or null (B1). */
  pending: PendingOp | null;
  /** the two independent freeze causes behind `frozen` (the effective flag applyFreeze
   *  derives): the Descript session can't persist / an SSE head-moved landed. */
  healthFrozen: boolean;
  mergeFrozen: boolean;
  /** head-moved pokes this tab caused via its own /load|/reload — swallowed on arrival. */
  selfHeadMoves: number;
  /** autoRefresh coalescing: one pass in flight + one trailing rerun flag. */
  refreshing: boolean;
  refreshAgain: boolean;
  /** the next reconcile must dump peak tiles (track-level edit / undo). */
  pendingPeakInvalidate: boolean;
  /** The SEQUENCE span a pending write changes, tagged with the op that set it, when that op
   *  is length-preserving and its coordinates are sequence-clock (which is the clock the
   *  waveform tiles are keyed on). Consumed only by an invalidate for the SAME op — a
   *  leftover span can then never be applied to a different edit — and null everywhere else,
   *  which means "all". See peaks.ts `invalidate`. */
  pendingPeakSpan: { op: string; s0: number; s1: number } | null;
  /** The compensating batches ⌘Z / ⌘⇧Z would apply, as the server last advertised them, and
   *  the head they were computed against. Undo is `computeRevert(project, newestUndoable(log))`
   *  — a function the client CANNOT run (it reaches three node:fs subtrees, so esbuild refuses
   *  it), so the server ships the answer with `avail` instead. That is the whole difference
   *  between an undo that round-trips (~600ms) and one that applies locally (~0ms).
   *  A plan is used ONLY while `planSeq === doc.seq`; null/stale → the round-trip path. */
  undoPlan: Edit[] | null;
  redoPlan: Edit[] | null;
  planSeq: number;
  /** per-op-type optimistic-apply switch (B2). `true` → apply locally + {baseSeq} + confirm;
   *  absent/`false` → the Chunk 1 server round-trip. A tripwire mismatch flips an op to
   *  `false` for the rest of the session (the per-op fallback, B3) — no graduation ceremony.
   *  Chunk 2 step 2 turns on `cut` only; the rest roll out op-by-op in later steps. */
  optimistic: Record<string, boolean>;
}

export interface SessionSlice {
  projectId: string | null;
  comp: string | null;
  allowWrite: boolean;
}

// ── Store consolidation ─────────────────────────────────────
// The slices below retire main.ts's ~78 module globals. Time fields carry the time.ts
// brands (the compile-time frame-mixing guard): CompT = composition output clock,
// SeqT = the source/sequence x-axis clock of the current ref. main.ts reads/writes
// these through per-slice aliases; coordination stays imperative (explicit draw calls) —
// no subscriber conversion. DOM handles (Audio elements, canvas ctx, table rows) stay
// OUT of the store: they live in module-level `const` holders in main.ts, so the store
// stays JSON-ish and `window.__state()` dumpable.

/** One derived view segment as main.ts consumes it (client/derive.ts ViewSegment plus
 *  the fields the render/interaction code reads). Times: outStart/outEnd are CompT;
 *  sourceStart/sourceEnd/rawStart/rawEnd are in the segment's OWN ref clock (SeqT for
 *  combined-sequence refs) — kept plain here because they ride derive output verbatim. */
export interface SegLike {
  type: string;
  playable?: boolean;
  tauId?: string;
  sourceId?: string;
  sourceStart?: number;
  sourceEnd?: number;
  outStart?: number;
  outEnd?: number;
  rawStart?: number;
  rawEnd?: number;
  text?: string;
  speed?: number;
  duration?: number;
  toName?: string;
  dur?: number;
}

/** The rendered composition view: which comp, its derived geometry, and the fold-lane
 *  camera (zoom/scroll). One writer: loadSegs/apply (data) + the interaction handlers
 *  (camera). */
export interface ViewSlice {
  comp: string;
  thr: number;
  pxps: number;
  scrollX: number;
  totalPx: number;
  total: CompT;
  collapse: boolean;
  projName: string;
  srcNames: string[];
  segs: SegLike[];
  layout: { x: number; w: number }[];
  sel: number;
  /** The clip the user CLICKED (tau id) — what ⌫ and the corner ✕ remove. Separate from `sel`,
   *  the current clip, which playback follow moves; following the playhead must never arm a removal. */
  pick: string | null;
  words: { t: number; e: number; w?: string }[];
  srcWords: { t: number; e: number; w?: string; k?: number }[];
  /** srcWords per sequence ref, k = lane index within that sequence (derive.ts) */
  srcWordsByRef: Record<string, { t: number; e: number; w?: string; k?: number }[]>;
  refTracks: Record<string, string[]>;
  /** per-ref, per-lane track mediaRef ids — stable identity behind refTracks' display
   *  names; lane gestures freeze `refTrackIds[ref][lane]` and send it as trackMediaRefId */
  refTrackIds: Record<string, TrackRefId[]>;
  refClips: Record<string, [number, number][][]>;
  srcRef: string | null;
  /** per-ref, per-lane resolved scene segs (derive.ts refScenes) — the seq→raw mapping
   *  substrate for the client reality path (reality-schedule.ts mapWindowToRaw) */
  refScenes: RefScenes;
  /** per-ref, per-lane REMOVED (silenced) spans — the reverse-redact extraction
   *  (lib/fst/removed-spans.ts); the source-lane reveal reads raw spans from here. */
  removedSpans: Record<string, RemovedSpan[][]>;
  /** per-ref, per-lane gap classification (derive.ts classifyGaps), index g = the gap
   *  between this lane's audio seg g and g+1 — parallel to `refClips`. "insert" and
   *  "unknown" gaps are LOCKED in the source lane: no restore ✕, no drag into them. */
  gapKinds: Record<string, GapKind[][]>;
  viewSig: string;
}

/** Comp + source transports. The HTMLAudioElement/objectURL pairs stay in main.ts
 *  (`media` const holder) — this slice is the positional truth both lanes render from. */
export interface PlaybackSlice {
  playing: boolean;
  headC: CompT;
  winC0: CompT | null;
  winC1: CompT | null;
  loadingNext: boolean;
  follow: boolean;
  rate: number;
  srcFocus: boolean;
  srcPxps: number;
  srcCenter: SeqT;
  srcHead: SeqT;
  srcPlaying: boolean;
  /** the ONE source lane the source panel plays alone (its solo button), null = the mix */
  soloTrack: number | null;
  srcWinS0: SeqT | null;
  srcWinS1: SeqT | null;
  srcLoadingNext: boolean;
  /**
   * Which source lane paints a SPECTROGRAM instead of a waveform; -1 = none.
   *
   * One lane at a time, deliberately. Spectro tiles are ~2 KB/cell-row heavier
   * than peaks, and the whole point is to look hard at ONE mic — so a single
   * index both bounds the tile cache and gives that lane the vertical pixels a
   * frequency axis needs (lanes grow when this is on).
   */
  spectroLane: number;
  // ── audition range (docs/audition-design.md Part 1) — ONE comp-time range owned by the
  // transport. Producers: lint click / F8 walk (fold.jumpToProblem), manual gutter drag,
  // post-edit re-arm (reseatAtSeam). Consumer: the tick loop's bounded playback.
  /** the armed band [c0,c1] (comp clock); null = disarmed. Arming replaces (one range ever).
   *  The band IS the whole play region — while armed, the playhead never leaves it. */
  audRange: [CompT, CompT] | null;
  /** the producer's EXACT span when widenPoint grew the band (sub-POINT_EPS finding, splice
   *  point); null when the band IS the span. Visual only — the fold paints it as a bright
   *  core inside the widened band so a tiny finding (low-conf fillers are mostly <50ms
   *  tiles) still shows WHERE the word is. Playback reads audRange, never this. */
  audCoreC: [CompT, CompT] | null;
  /** bound the tick loop honors (= the band end while armed): cross it → pause, head AT it */
  stopAtC: CompT | null;
  /** the last pass ran to the band end — Space here replays from the band start */
  stoppedAtEnd: boolean;
  /** loop toggle (L): at the band end, wrap to the band start instead of stopping */
  audLoop: boolean;
  /** provenance: which producer armed the range (registry.AudSource); null = disarmed.
   *  Part 2's preview (`C`) dispatches on this — see the AudSource doc in registry.ts. */
  audSource: "lint" | "gutter" | "splice" | "zundo" | null;
  /** the lint row an armed "lint" range came from (the hypothesis source for Part 2's
   *  preview); null for every other producer — a gutter resize CLEARS it (manual control). */
  audFinding: LintRowLike | null;
}

/** Marquee selections (fold lane = comp clock, source lane = sequence clock).
 *  laneSel captures the resolved speaker `name` (+ source `ref` + per-lane `trackRef`,
 *  the track's mediaRef id — the stable identity the edit spec sends) at marquee-CREATION
 *  time (fold selMove, where laneInfo() reflects the lane set drawn for the then-selected
 *  segment). It is NOT re-resolved at silence-commit time: a #fold reseat changes V.sel →
 *  drawSrc repaints the source panel with a DIFFERENT lane set, so `names[lane]` at commit
 *  can name the wrong speaker. Freezing the name here silences the track the user actually
 *  marqueed. (`__fst().laneSel` exposes these — tests read lane/s0/s1; name/ref are additive.) */
export interface SelectionSlice {
  foldSel: { t0: CompT; t1: CompT } | null;
  laneSel: { lane: number; name: string; ref: string | null; trackRef: TrackRefId | null; s0: SeqT; s1: SeqT } | null;
}

/** The Problems panel: authoritative lint rows + filter/sort/cursor state. Row objects
 *  are the server's /lint issues (LintRow, lib/fst/routes.ts). PROBNAV (row → <tr>) and the tombstone row are render artifacts and stay
 *  in main.ts. */
/** One finding as the fold's marker lane draws it — a POINT, never a span.
 *  The fold owns no lint knowledge: problems.ts publishes this projection from the
 *  rows it just rendered, so the lane shows exactly the filtered/sorted set the panel
 *  shows and needs no filter logic of its own (widgets never import each other).
 *  `nav` is the PROBNAV index, so a marker click is literally a row click. */
export interface LintMarker {
  /** comp time, live-resolved where the rule supports it (problems.liveCompTime) */
  t: number;
  /** index into the panel's jumpable rows — exec("problems.jump", nav) */
  nav: number;
  /** severity as SHAPE, not colour (red/amber alone is a colorblind trap) */
  err: boolean;
  rule: RowRule;
  /** the panel's own short name for this finding ("cut-sound", "filler", "sliver") — drawn on
   *  the flag where there is room, so the lane reads without cross-referencing the list. */
  label: string;
}

export interface ProblemsSlice {
  rows: LintRowLike[];
  /** the visible findings as fold-lane markers — see LintMarker */
  markers: LintMarker[];
  ignored: number;
  sort: { key: string; dir: 1 | -1 };
  /** Which list the panel shows (docs/fst-triage-design.md): open findings, the ones you
   *  already handled (resolved + ignored), or the time-ordered action log (/history). */
  view: "todo" | "done" | "history";
  /** To-do severity tier (lib/fst/tier.ts). Low word-label confidence already moved a row
   *  down a tier server-side, so confidence is not a filter of its own. */
  tier: "fix" | "check" | "info" | "all";
  /** One type soloed inside the tier ("" = every type). One click behaviour: click a type =
   *  only it, click it again = all. Keys are the panel's filterKey()s. */
  typeSel: string;
  probIdx: number;
  curSel: LintRowLike | null;
  // probRange retired (docs/audition-design.md): a lint click now ARMS the audition range
  // (playback.audRange) and the fold highlight renders from it — one range concept, not two.
  probSrcRange: [SeqT, SeqT] | null;
  /** findings the user just acted on, hidden until the next authoritative /lint */
  pendingCleared: Set<string>;
  /** An undo/redo landed and the authoritative /lint has not come back yet. The rows on
   *  screen are the PRE-undo lint, so every "resolved" row among them is exactly the thing
   *  the undo may have re-opened — the list is briefly the opposite of the truth. Set at
   *  undo/redo, cleared by loadLint; while set, resolved rows render provisional and say so
   *  instead of looking authoritative. */
  recheck: boolean;
  /** Question view (lib/fst/marks.ts): show only rows carrying a question, whatever their
   *  view/tier/type — `qSet` narrows to one set ("" = every set), `qOpen` to unanswered ones. */
  qOnly: boolean;
  qSet: string;
  qOpen: boolean;
  /** the question sets' tallies from the last /lint */
  questionSets: QuestionSetSummary[];
}

/** A row's span as a time on ONE SPEAKER'S TRACK — what a redact of that track takes. Null
 *  when the row's span is on the clip clock instead, or the row doesn't say (never guess:
 *  a clip-clock time used as a track time lands seconds away on a spread project). */
export function rowTrackSpan(i: LintRowLike): { speaker: string; t0: TrackT; t1: TrackT } | null {
  if (i.spanClock !== "track" || i.srcStart == null || i.srcEnd == null || !i.speaker) return null;
  return { speaker: i.speaker, t0: asTrack(i.srcStart), t1: asTrack(i.srcEnd) };
}

/** A row's span on the CLIP clock (the ref its clip cites — sequence time on an ordinary
 *  project): what a cut, a spread and a position inside a clip take. tau-filler files this
 *  separately (seqStart/seqEnd) beside its track-time span; the other rules' span is it. */
export function rowClipSpan(i: LintRowLike): { s0: RefT; s1: RefT } | null {
  if (i.seqStart != null && i.seqEnd != null) return { s0: i.seqStart, s1: i.seqEnd };
  if (i.spanClock !== "seq" || i.srcStart == null || i.srcEnd == null) return null;
  return { s0: i.srcStart, s1: i.srcEnd };
}

/** The redacts a row offers, each as a span on the SEQUENCE clock — the one clock all the
 *  lanes share, so the one an A/B preview window and its level dips have to be on. A row's
 *  `mutes` are per-speaker track times; the server files where each plays on the sequence
 *  (stampSeq). An offer the server could not place is left out. */
export function rowRedactsOnSeq(i: LintRowLike): { speaker: string; s0: SeqT; s1: SeqT }[] {
  const out: { speaker: string; s0: SeqT; s1: SeqT }[] = [];
  for (const m of i.mutes ?? []) if (m.seq) out.push({ speaker: m.speaker, s0: m.seq[0], s1: m.seq[1] });
  return out;
}

/** A /lint issue row — the server's LintRow (lib/fst/routes.ts), the one type both sides use. */
export type LintRowLike = LintRow;
/** A row that is a lint finding, not a review mark — what ignore and the edit actions take. */
export type FindingRowLike = FindingRow;

/** Display preferences (persisted to localStorage where noted). */
export interface PrefsSlice {
  /** per-(lane,kind) overlay toggles — persisted as fstLayers */
  layerOn: Record<string, boolean>;
  vocab: { kind: string; hasText?: boolean }[];
  /** waveform shape: false = min/max peaks, true = RMS energy contour */
  rms: boolean;
  /** fold lane height (CSS px) and source lane height PER MIC (CSS px) — set by the side resize
   *  strips (widgets/lane-resize.ts), persisted as fstLanes. The problems list takes the rest. */
  foldH: number;
  srcLaneH: number;
}

/** An armed clip-edge trim drag on the fold lane (`previewSrc` rides the segment's own
 *  source clock — kept plain, a live gesture value branded only where it enters an edit). */
export interface DragState {
  tauId: string;
  edge: "start" | "end";
  segIdx: number;
  previewSrc: number;
  cands: { segIdx: number; edge: "start" | "end" }[];
  startCx: number;
  locked: boolean;
}

/** A marquee gesture on either lane: `kind` picks the lane, `mode` the sub-gesture
 *  (new draw vs t0/t1 fine-tune). `anchor` (draw origin) + `lane` are set only for the
 *  variants that use them — plain gesture scalars, branded at the SEL write site. */
export interface SelDragState {
  kind: "fold" | "lane";
  mode: string;
  lane?: number;
  anchor?: number;
  armed: boolean;
  startX: number;
}

/** A source-lane clip edge under the cursor (from srcEdgeInfo): the cut line, its clamp
 *  span [lo,hi], and which side the restorable gap is on. Times ride the sequence clock,
 *  kept plain (live gesture, branded only where it enters PB/an edit). */
export interface SrcEdgeHit {
  lane: number;
  cut: number;
  lo: number;
  hi: number;
  gapDir: number;
}

/** An in-progress source-lane edge drag: a hit plus the live dragged position + moved flag. */
export interface SrcEdgeDrag extends SrcEdgeHit {
  pos: number;
  moved: boolean;
}

/** Transient pointer-interaction state — the live drag/hover/marquee gestures and the
 *  guards/flags that sequence them. All plain + serializable (so `window.__state()` shows
 *  the in-flight gesture); the per-frame lane-geometry cache, the remove-arm timer, and the
 *  preview-audio handles stay OUT in main.ts module holders (rich/non-JSON). `srcW0/srcW1`
 *  are the source lane's on-screen window (sequence clock, kept plain). */
export interface InteractionSlice {
  drawPending: boolean;
  drag: DragState | null;
  hoverEdge: { segIdx: number; edge: string } | null;
  selDrag: SelDragState | null;
  foldSelGuard: boolean;
  srcEdge: SrcEdgeDrag | null;
  hoverSrcEdge: SrcEdgeHit | null;
  /** A source-lane REMOVED (silenced) band under the cursor — the reveal + ✕-delete target:
   *  lane index and the removed span's [gl,gr] edges (sequence clock). */
  hoverBand: { lane: number; gl: number; gr: number } | null;
  srcClickGuard: boolean;
  srcW0: number;
  srcW1: number;
}

export interface ClientState {
  doc: DocSlice;
  sync: SyncSlice;
  session: SessionSlice;
  view: ViewSlice;
  playback: PlaybackSlice;
  selection: SelectionSlice;
  problems: ProblemsSlice;
  prefs: PrefsSlice;
  interaction: InteractionSlice;
}

export type Slice = keyof ClientState;

type Listener = { slices: ReadonlySet<Slice>; cb: (dirty: ReadonlySet<Slice>) => void };

function initialState(): ClientState {
  return {
    doc: { raw: null, resolved: null, seq: -1, hash: "" },
    sync: { frozen: false, serverSession: null, editDepths: { undo: 0 }, editAvail: { undo: false, redo: false }, audioStale: false, pending: null,
      healthFrozen: false, mergeFrozen: false, selfHeadMoves: 0, refreshing: false, refreshAgain: false, pendingPeakInvalidate: false, pendingPeakSpan: null,
      undoPlan: null, redoPlan: null, planSeq: -1,
      // Per-op optimistic switch (B2). The spec's optimistic set: trim, cut, redact, restore,
      // delete-range(comp), silence-range(delete-range track). spread/remove-pool/undo/redo stay
      // round-trip (absent → false). A tripwire mismatch flips one to false for the session (B3).
      optimistic: { trim: true, cut: true, redact: true, restore: true, "delete-range": true, "silence-range": true, "remove-taus": true, undo: true, redo: true } },
    session: { projectId: null, comp: null, allowWrite: false },
    view: { comp: "", thr: 5, pxps: 32, scrollX: 0, totalPx: 0, total: asComp(0), collapse: true, projName: "",
      srcNames: [], segs: [], layout: [], sel: -1, pick: null, words: [], srcWords: [], srcWordsByRef: {}, refTracks: {}, refTrackIds: {}, refClips: {}, srcRef: null, refScenes: {}, removedSpans: {}, gapKinds: {}, viewSig: "" },
    playback: { playing: false, headC: asComp(0), winC0: null, winC1: null, loadingNext: false, follow: true, rate: 1,
      srcFocus: false, srcPxps: 32, srcCenter: asSeq(0), srcHead: asSeq(0), srcPlaying: false, soloTrack: null, srcWinS0: null, srcWinS1: null, srcLoadingNext: false, spectroLane: -1,
      audRange: null, audCoreC: null, stopAtC: null, stoppedAtEnd: false, audLoop: false,
      audSource: null, audFinding: null },
    selection: { foldSel: null, laneSel: null },
    problems: { rows: [], markers: [], ignored: 0, sort: { key: "time", dir: 1 }, view: "todo", tier: "fix", typeSel: "",
      probIdx: -1, curSel: null, probSrcRange: null, pendingCleared: new Set(), recheck: false,
      qOnly: false, qSet: "", qOpen: false, questionSets: [] },
    prefs: { layerOn: {}, vocab: [], rms: false, foldH: 260, srcLaneH: 150 },
    interaction: { drawPending: false, drag: null, hoverEdge: null, selDrag: null, foldSelGuard: false,
      srcEdge: null, hoverSrcEdge: null, hoverBand: null, srcClickGuard: false, srcW0: 0, srcW1: 0 },
  };
}

class Store {
  state: ClientState = initialState();
  private dirty = new Set<Slice>();
  private listeners = new Set<Listener>();
  private scheduled = false;

  /** Mutate one slice in place and stamp it dirty. Coalesces into a single microtask
   *  notify — fire it N times synchronously and every matching subscriber wakes once. */
  update<K extends Slice>(slice: K, fn: (s: ClientState[K]) => void): void {
    fn(this.state[slice]);
    this.dirty.add(slice);
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => this.flush());
  }

  /** Wake `cb(dirtySet)` once per microtask whenever any of `slices` changed. Returns an
   *  unsubscribe. Canvas subscribers further coalesce through the rAF `scheduleDraw`. */
  subscribe(slices: Slice[], cb: (dirty: ReadonlySet<Slice>) => void): () => void {
    const listener: Listener = { slices: new Set(slices), cb };
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private flush(): void {
    this.scheduled = false;
    if (this.dirty.size === 0) return;
    const dirty: ReadonlySet<Slice> = new Set(this.dirty);
    this.dirty.clear();
    for (const l of this.listeners) {
      for (const s of dirty) {
        if (l.slices.has(s)) {
          l.cb(dirty);
          break;
        }
      }
    }
  }
}

export const store = new Store();

// Debug hook: `window.__state()` in the console returns a detached snapshot (falls back
// to the live reference if the resolved graph resists structuredClone).
(globalThis as unknown as { __state?: () => ClientState }).__state = () => {
  try {
    return structuredClone(store.state);
  } catch {
    return store.state;
  }
};

