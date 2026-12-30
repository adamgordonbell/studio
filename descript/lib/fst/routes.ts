/**
 * routes.ts — the HTTP contract between the FST server (cli/fst/) and the FST client (client/).
 *
 * One map from route path to its method, query, request body and response. The server
 * builds every JSON reply against `RouteResponse<P>` and reads every request body through
 * a reader typed by `RouteBody<P>`; the client calls through client/api.ts, which is typed
 * by the same map. A field renamed on one side is then a compile error on the other.
 *
 * Type-only: nothing here exists at run time, so the browser bundle pays nothing for it.
 * Keep it that way (only `import type`).
 *
 * Times on lint rows carry the clock brands (lib/clock-types.ts). Request bodies carry
 * plain numbers; each body field's comment names the clock the server reads it on.
 */
import type { Deed } from "./commands/command.js";
import type { MusicChange } from "./music-edits.js";
import type { Did } from "./did.js";
import type { CompT, RefT, SeqT } from "../clock-types.js";
import type { RuleName } from "../lint/rule-names.js";
import type { Edit } from "../store/types.js";
import type { DescriptDocument, SequenceScope } from "../types.js";
import type { MarkLabel, SeqLabel } from "../labels.js";
import type { TrackTarget } from "../id-types.js";
import type { PeakBin, BlendBin } from "../audio/buffer-math.js";
import type { MoveEdgeOffer, MuteSpan, SpreadOffer, SpreadOutOffer } from "../offer.js";
import type { AbsorbOffer } from "./absorb.js";
import { Place } from "../place.js";
import type { FindingTime } from "../lint/finding-time.js";
import type { SliverAction } from "./sliver-plan.js";
import type { Tier } from "./tier.js";
import type { MarkRow, RowQuestion } from "./marks.js";
import type { FindingSpan, NoSpan, SeqSpan } from "../lint/finding-span.js";
import type { None } from "../none.js";
import type { Turn, TurnSub } from "../turn-direction.js";
import type { SilenceKind } from "../audio/silence-plan.js";
import type { SpreadPlan } from "../spread-edits.js";
import type { OpLabel } from "./write-request.js";
import type { QuietSpan } from "../filler-quiet.js";
import type { FillerPool, PoolBand } from "../remove-fillers-edits.js";
import type { LaneWordState } from "./lane-words.js";
import type { Silence } from "./track-silences.js";

// ── shared pieces ─────────────────────────────────────────────

/** A banner line: a server-merge warning or a labeling notice. */
export interface BannerNote {
  id: string;
  message: string;
  /** all of it, for who asks (hover) */
  why?: string;
  /** a Repair mends it, or some of it */
  repair?: true;
}

/** The id of the note about damage that stops saves or has a repair. */
export const DAMAGE_NOTE = "save-gate";

/** The JSON body of a refused request (4xx/5xx). Which extra fields ride along depends on
 *  the refusal: the edit routes' 409/422 carry the head, /marks/feedback says ok:false. */
export interface ApiErrorBody extends Partial<HeadRef> {
  /** with the current head (HeadRef) on a 409 "head moved" / 422 "did not apply" from an edit route */
  error: string;
  ok?: false;
  /** the head the client applied against, on a compare-and-set 409 */
  baseSeq?: number;
  /** of an edit with an id */
  fate?: Refusal;
  /** more of `error`, when there is more */
  why?: string;
  /** why the server has no project loaded (the degraded 503) */
  reason?: string;
  /** on an `OTHER_PROJECT` (lib/fst/refusal.ts): the one the request named, and the one that is loaded */
  otherProject?: { asked: ProjectNamed; loaded: ProjectNamed };
}

export interface ProjectNamed {
  id: string;
  /** not known for one this server has neither loaded nor listed */
  name?: string;
}

/** Descript-session health: false freezes writes. */
export interface Health {
  ok: boolean;
  reason?: string;
  /** the reason in full, when `reason` is the short of it */
  why?: string;
}

/** The in-memory undo snapshot depth (diagnostic; not the undo gate). */
export interface StackDepths {
  undo: number;
}

/** What ⌘Z / ⌘⇧Z can do, read off the action log. */
export interface EditAvail {
  undo: boolean;
  redo: boolean;
  /** The compensating batch ⌘Z / ⌘⇧Z would apply, computed against the head named by
   *  `planSeq`. Absent when there is nothing to reverse, the plan refused, or it was too
   *  big to ship — each of which just leaves that key on the round-trip path. */
  undoPlan?: Edit[];
  redoPlan?: Edit[];
  /** The head the two plans were computed against. */
  planSeq?: number;
}

/** Outcome of the most recent background write (/edit-state `last`, SSE `applied`). */
export interface LastWrite {
  ok: boolean;
  op: OpLabel;
  did?: boolean;
  undo?: number;
  redo?: number;
  error?: string;
  /** its History rows' run id (`runStamp`), once they are written: what `descript revert --run` takes */
  run?: string;
  /** the head it left: what the next write of the same command is made on (`--if-head`) */
  seq?: number;
  /** what it did, as heard, and whether its rows take it back: once they are written */
  receipt?: { did: Did; left: string[]; noUndo?: string };
  /** the error in full, when `error` is the short of it */
  why?: string;
  /** what was mended with it so that it could be saved, in a few words each */
  mended?: string[];
  /** remove-pool outcome: hits applied + output seconds removed. A spread's `seconds` is the
   *  silence it put in. */
  removed?: number;
  seconds?: number;
  /** spread outcome: where the silence went in on each track, and how long it is. */
  spread?: Pick<SpreadPlan, "pFirst" | "pSecond" | "d">;
  /** resolve-slivers outcome, per verdict. */
  slivers?: { absorbed: number; deleted: number; kept: number; listen: number };
  /** trim-silence outcome: gaps cut + output seconds removed. */
  silence?: { applied: number; saved: number };
  /** silence-fillers outcome, one for each span asked for and in that order: why it was left as it is, or, once the
   *  rows are written, the History row that takes it back (two spans that touch are one silence, and share theirs). */
  fillers?: { left?: string; row?: string }[];
  /** trim-silence outcome of a list, one for each gap asked for and in that order, as `fillers` */
  gaps?: { left?: string; row?: string }[];
  /** edit-comp outcome: what each edit came to and the clips around it, as its dry run says it */
  report?: string[];
  /** a revert of several rows: those that could not be undone, and why */
  notUndone?: { id: string; why: string }[];
}

/** The server's "code on disk changed" state. */
export interface StaleInfo {
  since: number;
  files: string[];
}

// ── /lint ─────────────────────────────────────────────────────

/** One row of the Problems panel: a lint finding, a resolved-log entry, or a review mark. */
/** What every problems-panel row has, whatever it is a row for. */
interface RowCommon {
  severity?: string;
  /** the row as one line: its time (`at`), then what it says (`said`) */
  message: string;
  /** `message` without the time. Absent on a row that has none (a review mark) and on a resolved
   *  row recorded before the two were kept apart: there the text is the message as it was. */
  said?: string;
  /** the time `message` shows, with its clock */
  at?: FindingTime;
  /** what it is about, as one string (lint/subject.ts aboutOf): how a finding with no span is known */
  about?: string;
  /** "comp" = on a clip of this comp; "global" = doc-wide (always shown) */
  scope?: "comp" | "global";
  speaker?: string;
  text?: string;
  /** where the row is heard in this composition, in the version of the document the reply is about */
  compTime?: CompT | null;
  compTimeEnd?: CompT | null;
  /** the row's place on the recordings (lib/place.ts), which no edit moves: what the row is known by from
   *  one list to the next, and what a write sends back. A track-clock row's span is its place already. */
  raw?: Place;
  /** fix | check | info — stamped by the server from lib/fst/tier.ts (absent on resolved rows) */
  tier?: Tier;
  /** questions asked about this row (lib/fst/marks.ts; only on /lint?marks=1) */
  questions?: RowQuestion[];
}

/** Whether a logged row's edit can be taken back, and why not. */
export interface RevertOffer { ok: boolean; reason?: string; /** it is undone already */ undone?: true }

type Resolution = { resolvedOp: string; resolvedAt: string; entryId: string; revert: RevertOffer };
/** What became of a finding: it is open; an edit cleared it (the log's row, which can be reverted by its
 *  `entryId`); or it was dismissed. Never two of them. */
export type RowState =
  | ({ resolved?: false; ignored?: false } & None<keyof Resolution | "ignoredAt">)
  | ({ resolved: true; ignored?: false; ignoredAt?: undefined } & Resolution)
  | ({ resolved?: false; ignored: true; /** absent on a dismissal from before it was kept */ ignoredAt?: string } & None<keyof Resolution>);

/** A lint finding's row: what the panel and `descript problems` both read. Its span, where it has one,
 *  is a pair on the clock it names. */
export type FindingRow = FindingFields & (FindingSpan | NoSpan) & RowState;

/** Only a finding can be ignored, resolved or reverted, and only it carries its rule's fields. */
interface FindingFields extends RowCommon {
  rule: RuleName;
  mark?: undefined;
  /** The other findings at the same cut, on a list made of rows (cut-rows.ts `joinCuts`). `/lint` never
   *  sends it: there each finding has its own row. */
  also?: readonly FindingRow[];
  /** tau-filler: its removal tier; tau-crosstalk: "crosstalk" or "continuer" */
  category?: string;
  /** tau-filler: another speaker is talking over it — a cut would take their audio, so only
   *  silencing the filler speaker's track is offered */
  otherTalking?: boolean;
  /** a track-clock span's place on the sequence clock (server stampSeq); absent when it has none */
  spanSeq?: [SeqT, SeqT] | null;
  seqStart?: RefT | null;
  seqEnd?: RefT | null;
  /** tau-filler: where a mute of it runs, from the quiet before it to the quiet after it or the dip before the next word
   *  (track time); and the side with no quiet. May it go with others: lib/filler-quiet.ts `whyNotTogether` */
  quiet?: QuietSpan;
  noQuiet?: "before" | "after" | "both sides";
  /** tau-filler: the side where that quiet is too brief to call it one */
  shortQuiet?: "before" | "after" | "both sides";
  /** tau-filler: the clip's mediaRefId — the clock seqStart/seqEnd live on */
  refId?: string;
  runStart?: RefT | null;
  runEnd?: RefT | null;
  conf?: string;
  confWhy?: string;
  /** tau-cut-sound: a mute of the other speaker's sound is on offer (in `mutes`) */
  redact?: boolean;
  /** per-speaker redact offers: s0/s1 are track time on `speaker`'s track (what /edit/redact
   *  takes); `seq` is the same span on the sequence clock (server stampSeq), absent if none */
  mutes?: (MuteSpan & { seq?: [SeqT, SeqT] | null })[];
  spreads?: SpreadOffer[];
  /** A ready-made trim that fixes the row: the clip, which edge, and where it goes on the clip's
   *  ref clock (/edit/trim's body); `by` seconds and `why` are for the label. */
  moveEdge?: MoveEdgeOffer;
  /** tau-cut-sound: the spread that takes the other speaker's sound out of the cut. s0/s1/overlap
   *  go to /edit/spread as they are; a clip START that sat in the turn then moves on by what the
   *  clip grew, onto the moved speaker (the panel's button does both). */
  spreadOut?: SpreadOutOffer;
  /** tau-tight-seam: the collision size and the gap its spread offers were priced with. The
   *  spread button sends both back, so the applied move is the priced one. */
  overlap?: number;
  gap?: number;
  /** tau-crosstalk: the overlap's turn shape (also in the message).
   *  floor-switch | yield | interjection */
  turn?: Turn;
  turnSub?: TurnSub;
  /** The speaker who plays first in the turn direction — the spread the batch applies. */
  turnFirst?: string;
  /** How many words the one under the other says there; 0 is a sound with none. */
  runWords?: number;
  /** tau-contiguous-split: the run's HEAD tau — the merge button's whole payload.
   *  Intent only; the server re-derives the run's extent from the live document. */
  headTauId?: string;
  /** tau-suspect-sliver: the residue clip's rendered length, for the button label. */
  durationS?: number;
  /** The finding's own clip. An action must re-resolve this against the LIVE segments to
   *  get a span to edit — a row's compTime is lint-time geometry. */
  tauId?: string;
  /** tau-cut-sound's level at the cut */
  cutDb?: number;
  /** tau-cut-sound: which edge of its clip (`tauId`) the cut is */
  cutEdge?: "start" | "end";
  /** tau-cut-sound, present ONLY when the flagged edge sits on a narrow, forward-ordered
   *  same-ref seam: a ready-made trim that makes the two clips contiguous. seamFrom is the
   *  edge's current source time (the trim's `orig`), seamTo the neighbour's. */
  seamGap?: number;
  seamEdge?: "start" | "end";
  seamFrom?: number;
  seamTo?: number;
  /** the removed words that closing it brings back; absent when there are none */
  seamWords?: string;
  /** tau-cut-sound: why an offer that applies to the row is missing (the rule's reasons) */
  refused?: { move?: string[]; spread?: string; mute?: string };
  /** tau-suspect-sliver, present ONLY when the labeling clears both silence gates
   *  (lib/fst/absorb.ts): the length-PRESERVING resolve. Absent means Remove is the only offer. */
  absorb?: AbsorbOffer;
  /** tau-suspect-sliver's verdict (lib/fst/sliver-plan.ts); sliverWhy is the badge's hover. */
  sliverAction?: SliverAction;
  sliverWhy?: string;
  /** tau-suspect-sliver: a piece of a pause (lib/pause-piece.ts) — info, not a concern. False
   *  = wordless but not a clean pause (check). Absent = not judged (no labels). Feeds the tier. */
  pause?: boolean;
  /** tau-room-hole: it is a pause put into the composition (lint/added-gap.ts). Feeds the tier. */
  addedGap?: boolean;
  /** tau-silence: output seconds the planned cut removes, and what it does to the clip
   *  (shrink | split | remove). */
  savedS?: number;
  silenceKind?: SilenceKind;
}

/** A question item with no finding row to sit on (lib/fst/marks.ts), riding the panel as a row
 *  of its own at its track point. `mark` is that question (also in `questions`, which is what
 *  the panel renders). It has a place and nothing else of a finding's. */
export type PanelMarkRow = RowCommon & (SeqSpan | NoSpan) & {
  rule: `mark-${string}`;
  mark: RowQuestion;
} & { [K in Exclude<keyof FindingRow, keyof RowCommon | keyof SeqSpan | "rule" | "mark">]?: undefined };

/** One question set's tally for the panel's question chip. `placed` = items that have a row in
 *  this comp (the rest are not in it, or their finding is gone and they have no track point). */
export interface QuestionSetSummary {
  set: string;
  title: string;
  ask?: string;
  items: number;
  answered: number;
  placed: number;
}

/** A row of the problems panel. `row.mark` tells the two apart. */
export type LintRow = FindingRow | PanelMarkRow;

export interface LintResponse {
  comp: string;
  /** the head the findings are of, or an earlier one if it moved while the rows were made */
  head: HeadRef;
  /** open findings shown (not resolved, not marks, not ignored) */
  count: number;
  ignored: number;
  issues: LintRow[];
  /** the rules that did not look, or not everywhere, and why: a line each. No row of theirs is not "clean" */
  notRun: string[];
  /** question sets (only on ?marks=1) */
  questions?: QuestionSetSummary[];
}

// ── /history ──────────────────────────────────────────────────

/** The finding a log entry or a dismissal is about, by what tells it from another. Its span is on the
 *  clock its rule files on (lint/finding-span.ts `spanClockOfRule`). */
export interface RecordedFinding {
  rule: RuleName;
  speaker?: string;
  s0: number;
  s1: number;
  run?: [number, number];
  cutEdge?: "start" | "end";
  /** its place, as recorded */
  raw?: Place;
}
/** One thing done, and which record says so: an edit that cleared a finding, an edit that cleared none,
 *  a dismissal. */
export type HistoryRow = {
  at: string;
  op: string;
  message: string;
  compTime: CompT | null;
  /** The run it is part of, where that is a command's, or an undo of several rows: one line in the list
   *  (history-lines.ts). `of`: how many rows of it there are, in every composition. */
  batch?: { id: string; by: string; of: number };
} & (
  | ({ kind: "resolve"; entryId: string; revert: RevertOffer } & RecordedFinding)
  | { kind: "manual"; entryId: string; revert: RevertOffer; seconds: number }
  | ({ kind: "ignore"; entryId?: undefined; revert?: undefined } & RecordedFinding)
);

// ── project load / status ─────────────────────────────────────

export interface LoadResponse {
  project: string;
  projectId: string;
  comps: string[];
  srcNames: string[];
  defaultComp: string;
  warnings: BannerNote[];
  notices: BannerNote[];
  /** the return gate stopped this project (lib/episode/return-gate.ts): edits are refused */
  returnGate: ReturnGateBlock | null;
}

/** The return gate's stop or alarm, as the editor shows it: a blocking notice. */
export interface ReturnGateBlock {
  action: "stop" | "alarm";
  message: string;
}

export interface StatusResponse {
  ok: true;
  pid: number;
  port: number;
  serverSession: string;
  bootedAt: number;
  uptimeMs: number;
  projectId: string;
  /** the open project's name */
  project?: string;
  /** its compositions, by name */
  compositions: string[];
  /** the one a page showed last */
  shown: string;
  /** Descript's revision that holds everything saved so far */
  saved: string;
  /** edits made and not in `saved` yet */
  unsaved: number;
  /** some of them are on their way to Descript */
  saving: boolean;
  allowWrite: boolean;
  inflightWrites: number;
  restarting: boolean;
  stale: StaleInfo | null;
  lastActivityAt: number;
  idleMs: number;
  sseClients: number;
  recentActivity: { path: string; at: number }[];
  /** Reused relints checked against a full one in the background (cli/fst/lint-plane.ts
   *  `recheck`): how many matched or not, and the last that didn't. Nonzero
   *  `mismatches` means a lint rule's reuse declaration is wrong. */
  lintCheck: { checked: number; mismatches: number; superseded: number; lastMismatch: null | { at: number; projectId: string; rules: string[] } };
}

export interface EditStateResponse extends StackDepths {
  /** with that write in it */
  head: HeadRef;
  /** the revision of Descript's that holds everything saved so far */
  saved: string;
  avail: EditAvail;
  /** the latest write's outcome; with `?write=<ticket>`, that write's (null: no such ticket, or long ago) */
  last: LastWrite | null;
  /** saves lost since the server started, each with the edits it undid: `last` shows only the
   *  latest write */
  saveFailures: number;
  health: Health;
}

// ── edit routes ───────────────────────────────────────────────

/** Fields every edit body may carry. `comp` is the comp the user was working in (History
 *  scopes the row to it); `baseSeq` marks an optimistic write (compare-and-set on the head). */
export interface EditCommon {
  comp?: string;
  /** the project the edit was made on: refused (`OTHER_PROJECT`) when the server has another one open */
  projectId?: string;
  baseSeq?: number;
  /** The edit's own name, `<page>:<number>`: sent again under it, it is not made again, and is told what became
   *  of it (cli/fst/command-ledger.ts). */
  id?: string;
  /** The hash of the document it was made on. With it the edit may come late: made as it stands while the head
   *  is that document, and by `does` on any other. It goes instead of `baseSeq`. */
  base?: string;
  /** The hash of what it left there: the name the page goes on by, also when the server has another for the same. */
  left?: string;
  /** The same edit by the recorded tape it is over; one that has none can only be made on `base`. */
  does?: Deed;
  /** The edits it builds on: it is not made when one of them was not. */
  needs?: string[];
  /** The page's edit before it, while the page does not know that saved. When the server does not know it either
   *  it was undone with a save that failed, and comes again first. */
  after?: string;
  /** For an undo: the edit it takes back. */
  undoes?: string;
  /** One write of a batch a tool is driving: skip the finding diff and the relint after this
   *  write (the caller relints once at the end). The write still gets its History row, with
   *  its full lanes, so it is undoable; the row just names no finding. */
  defer?: boolean;
  /** Who asks. Only what a page says it made is there for ⌘Z (`ActionCommon.maker`): left out, it is nobody's.
   *  `run`: the command's name for all it writes, which is then one run in History. */
  maker?: "editor" | { command: string; run?: string };
}

/** ⌘Z and ⌘⇧Z take no `defer`: they always relint. */
export type UndoBody = Omit<EditCommon, "defer" | "does">;

/** A write to a composition's clips. It names the composition: one that does not is a 400, never an
 *  edit to whichever the server has open. */
export interface CompEdit extends EditCommon {
  comp: string;
}

/** One clip edge moved, to a time on exactly one clock. */
export type TrimBody = CompEdit & {
  tauId: string;
  edge: "start" | "end";
} & (
    | { /** on the clip's own ref clock */ toSrcTime: number; toCompTime?: never }
    | { /** in composition time, mapped through the clip */ toCompTime: number; toSrcTime?: never }
  );

export interface CutBody extends CompEdit {
  /** a hint: the server re-resolves the clip by span at apply time */
  tauId?: string;
  /** the span's ref (clip clock) */
  refId?: string;
  /** clip-clock span */
  s0: number;
  s1: number;
}

export interface MergeBody extends CompEdit {
  headTauId: string;
}

export interface RemoveTausBody extends CompEdit {
  tauIds: string[];
}

export interface AbsorbBody extends CompEdit {
  sliverTauId: string;
  tauId: string;
  edge: "start" | "end";
  /** the neighbour's new edge on its own ref clock */
  toSrcTime: number;
}

/** The space at one join of a composition, made `seconds` long. */
export type SpaceBody = CompEdit & { seconds: number } & (
  | { /** the space there, by its clip; 0 takes it out */ gap: string; before?: never }
  | { /** where none is: the clip after the join */ before: string; gap?: never }
);

export interface SplitBody extends CompEdit {
  tauId: string;
  /** on the clip's own ref clock */
  toSrcTime: number;
  /** seconds of space put between the halves */
  space?: number;
}

/** A bed of music, by the ids of its layers' scenes, and what is done to it. */
export interface MusicBody extends CompEdit {
  bed: string[];
  change: MusicChange;
}

export interface RedactBody extends EditCommon {
  track: TrackTarget;
  /** which clock s0 and s1 are on: that speaker's own track, or the sequence */
  clock: "track" | "seq";
  s0: number;
  s1: number;
}

export interface RestoreBody extends EditCommon {
  track: TrackTarget;
  /** sequence time */
  s0: number;
  s1: number;
}

export interface RemovePoolBody extends CompEdit {
  pool: FillerPool;
  /** one confidence band, or "pool": the bands `pool` takes by itself */
  conf: PoolBand;
}

/** Many words silenced at once, each on its speaker's own track and in that track's time. */
export interface SilenceFillersBody extends EditCommon {
  spans: { track: TrackTarget; s0: number; s1: number }[];
}

export interface SpreadBody extends EditCommon {
  first: string;
  second: string;
  /** sequence-clock span */
  s0: number;
  s1: number;
  /** the true collision magnitude (tight-seam); default s1 − s0 */
  overlap?: number;
  /** the gap to pad to (tight-seam); default the spread's TURN_GAP */
  gap?: number;
}

/** A list of clip edits as `descript edit-comp` has it in its file (lib/comp-edits.ts). */
export interface CompEditsBody extends CompEdit {
  edits: unknown[];
  /** a number names a clip by its place in the list, from 0 */
  byIndex?: boolean;
}

/** Delete a composition-time range (a fold selection). */
export interface DeleteRangeCompBody extends CompEdit {
  kind: "comp";
  t0: number;
  t1: number;
}

/** Silence a sequence-time range on one lane (a source-lane selection). */
export interface DeleteRangeTrackBody extends EditCommon {
  kind: "track";
  track: TrackTarget;
  s0: number;
  s1: number;
}

export type DeleteRangeBody = DeleteRangeCompBody | DeleteRangeTrackBody;

export type RevertBody = EditCommon & (
  | {
      /** an action-log entry id */
      id: string;
      /** more of them, to undo in the same write */
      with?: string[];
      run?: undefined;
    }
  /** a run's id (`HistoryRow.batch`): every row of it that is still in effect, in one write */
  | { run: string; id?: undefined; with?: undefined }
);

/** One planned gap, by the identity of its row. */
export interface GapRef {
  s0: number;
  s1: number;
  run?: [number, number];
  /** the row's `raw`: which gap it is after an edit has moved the times above */
  raw?: Place;
}
/** Which planned gaps of a composition a trim-silence takes: every un-dismissed one, one, or a list of them as one write. */
export type SilenceScope = { scope: "all" } | ({ scope: "span" } & GapRef) | { scope: "list"; gaps: GapRef[] };
export type TrimSilenceBody = CompEdit & SilenceScope;

/** A round-trip write is answered at enqueue. */
export interface EditQueued {
  ok: true;
  queued: true;
  op: OpLabel;
  /** names this write to `/edit-state?write=` */
  ticket: string;
}

/** An optimistic write (body carries baseSeq) is answered after apply, with the new head. */
export interface EditConfirmed extends StackDepths {
  ok: true;
  op: OpLabel;
  ticket: string;
  seq: number;
  hash: string;
  /** What was mended with it: the document is then not the one the page made of the edit. */
  mended?: string[];
  /** Made on another document than the one it was made on in the page: `hash` is not to be compared. */
  moved?: true;
  /** Descript has it. Else it is told by `settled`, with its id. */
  saved?: true;
}

/** Why an edit with an id was not made. For good, so that sent again under that id the answer is the same:
 *  "conflict", it has no place on the document there is now; "lost", the save gate refuses the project with it;
 *  "unsure", it may have been made: the server ended while it was being saved, and the project is another since.
 *  "again": the edits before it are not there, and have to be sent first. A refusal without one of these says
 *  that nothing can be made now, whatever it is. */
export type Refusal = "conflict" | "lost" | "unsure" | "again";

export type EditReply = EditQueued | EditConfirmed;

type Write<B> = { method: "POST"; body: B; response: EditReply };

// ── review state ──────────────────────────────────────────────

/** Every body that writes a project's review files says whose finding or question it answers: the server
 *  has one project open, and a page can still show the one before it. Refused (`OTHER_PROJECT`) when they differ. */
export interface OnProject {
  projectId: string;
  /** the head it is to be made on, and no other (`--if-head`) */
  baseSeq?: number;
}

export interface IgnoreBody {
  /** a lint rule; anything that is not one is a 400 (so a review mark cannot be ignored) */
  rule: RuleName;
  /** the row's span, on its rule's clock */
  s0: number;
  s1: number;
  speaker?: string;
  /** raw word-run span (tau-filler) */
  run?: [number, number];
  /** which edge of its clip (tau-cut-sound) */
  cutEdge?: "start" | "end";
  /** the row's place on the recordings: the finding it is, wherever an edit since has moved the times above */
  raw?: Place;
  text?: string;
  /** display scoping only (History lists it under this comp) */
  comp?: string;
}

export interface MarkFeedbackBody {
  set: string;
  id: string;
  /** the whole answer (checkboxes); a lone `verdict` is the one-choice form */
  choices?: string[];
  verdict?: string;
  note?: string;
}

export interface MarkClearBody {
  set: string;
}

// ── offline test hooks ────────────────────────────────────────

export interface InjectBody {
  rejectPersists?: number;
  failPersists?: number;
  persistDelayMs?: number;
  moveHead?: boolean;
  breakSaves?: number;
  failChecks?: number;
}

// ── /level ────────────────────────────────────────────────────

/** One speaker's track over a stretch of the sequence, as edited and as recorded. Levels are of samples
 *  in -1..1; `null` is where nothing recorded is, or nobody can say what is. */
export interface TrackLevel {
  speaker: string;
  /** its recording could not be read: every level is null */
  noAudio?: true;
  /** the loudest moment of each step (rms, as `/peaks` has it) */
  edited: (number | null)[];
  recorded: (number | null)[];
  /** the loudest sample of the whole stretch */
  peak: { edited: number | null; recorded: number | null };
  /** where the track plays nothing, as far as it is in the stretch */
  silences: { from: SeqT; to: SeqT; kind: Silence["kind"]; edited: number | null; recorded: number | null }[];
  words: { from: SeqT; to: SeqT; word: string; state: LaneWordState }[];
}
export interface LevelResponse {
  sequence: string;
  from: SeqT;
  to: SeqT;
  /** s; the last step can be shorter */
  step: number;
  speakers: TrackLevel[];
}

// ── /goto ─────────────────────────────────────────────────────

/** Where to: one of a composition's time and a sequence time. No `comp`: the project's only one. */
export type GotoBody = { comp?: string; projectId?: string } & ({ t: number; seq?: undefined } | { seq: number; t?: undefined });

export interface GotoResponse {
  comp: string;
  t: CompT;
  /** the other places the sequence time plays at in the composition */
  others: CompT[];
  /** pages connected to the editor */
  open: number;
  /** those that said they are there now */
  followed: number;
  /** nobody went, and one still may: no page is connected, or one has not answered (after a restart of the
   *  server a page takes some seconds to be back) */
  waiting: boolean;
  /** the page's address at that place, from the editor's own */
  link: string;
}

// ── the map ───────────────────────────────────────────────────

/** Tile window query shared by /peaks, /spectro, /blendpeaks (sequence clock unless raw).
 *  `ref`: the recording; none is the main sequence of `comp`, the composition the page shows. */
interface TileQuery {
  comp?: string;
  s0?: number;
  s1?: number;
  n?: number;
  ref?: string;
}

/** Every route the FST editor serves (the /chain/* view is lib/chain/serve.ts's own). */
export interface Routes {
  /** `scope`, `scopeProblem`: over sequence twins only (lib/sequence-twins.ts) — the sequence the
   *  requested comp plays, which the client resolves the doc within, or why the comp can't tell;
   *  `notices` and `returnGate` as that sequence has them (the return gate is per sequence).
   *  `have`: the hash of a copy the browser already holds (client/doc-cache.ts). When it IS the
   *  head's hash the reply leaves `doc` out — the caller's copy is current, byte for byte;
   *  otherwise, and whenever `have` is absent, `doc` is the head. `projectId`: whose doc this is.
   *  `look`: for somebody other than a page: what the server takes to be shown stays as it is. */
  "/doc": { method: "GET"; query: { comp?: string; have?: string; look?: "1" }; response: { seq: number; hash: string; doc?: DescriptDocument; projectId?: string; scope?: SequenceScope; scopeProblem?: string; damage?: BannerNote | null; notices?: BannerNote[]; returnGate?: ReturnGateBlock | null } };
  "/load": { method: "POST"; query: { project: string; by?: string }; response: LoadResponse };
  "/last-comp": { method: "POST"; query: { comp: string }; response: { ok: true } };
  "/reload": { method: "POST"; query: { by?: string }; response: { project: string; comps: string[]; reloaded: true } };
  "/status": { method: "GET"; response: StatusResponse };
  /** interaction heartbeat: 204, no body */
  "/activity": { method: "POST"; response: null };
  "/restart": {
    method: "POST";
    query: { by?: string };
    response: { ok: true; restarting: true; deferred: boolean; inflight: number; pid: number; serverSession: string; stale: boolean };
  };
  "/lint": { method: "GET"; query: { comp?: string; marks?: "1" }; response: LintResponse };
  "/history": { method: "GET"; query: { comp?: string }; response: { comp: string; entries: HistoryRow[] } };
  "/ack-merges": { method: "POST"; body: OnProject; response: { ok: true } };
  "/ignore": { method: "POST"; body: IgnoreBody & OnProject; response: { ok: true; ignored: number } };
  "/unignore": { method: "POST"; body: IgnoreBody & OnProject; response: { ok: true; ignored: number } };
  "/marks.json": {
    method: "GET";
    query: { comp?: string; set?: string };
    response: { project: string; comp: string; set: string | null; rows: MarkRow[] };
  };
  "/marks/feedback": { method: "POST"; body: MarkFeedbackBody & OnProject; response: { ok: true; answered: number } };
  /** clear a question set: it and its answers move to archive/ (local state, not a doc write) */
  "/marks/clear": { method: "POST"; body: MarkClearBody & OnProject; response: { ok: true; archived: string[] } };
  "/vocab": { method: "GET"; query: { comp?: string }; response: { kinds: { kind: string; hasText: boolean }[] } };
  "/labels": {
    method: "GET";
    query: { comp?: string; s0?: number; s1?: number; ref?: string; combined?: "1"; track?: number };
    response:
      | { combined: true; count: number; labels: SeqLabel[]; marks: MarkLabel<SeqT>[] }
      | { track: number; name: string | null; /** dB: the track is quiet at or under this */ quiet?: number; count: number; labels: SeqLabel[]; marks: MarkLabel<SeqT>[] };
  };
  "/peaks": { method: "GET"; query: TileQuery & { mode?: "rms" | "peak"; track?: number; raw?: "1" }; response: PeakBin[] };
  /** each speaker's track over sequence time, muted stretches silent and as recorded */
  "/level": { method: "GET"; query: { s0: number; s1: number; step: number; comp?: string; speaker?: string }; response: LevelResponse };
  /** Move the open pages to a place, as the deep link does. A GET is the same as a link to click, and is
   *  answered with a page: it changes nothing but what is on the screen. */
  "/goto": { method: "GET" | "POST"; query: { comp?: string; t?: number; seq?: number; /** how often the link's page has asked again */ try?: number }; body: GotoBody; response: GotoResponse };
  /** a page's answer to the `goto` event: `ok` when it went there */
  "/goto/followed": { method: "POST"; query: { id: string; ok?: "1" }; response: { ok: true } };
  "/blendpeaks": { method: "GET"; query: TileQuery & { mode?: "rms" | "peak" }; response: BlendBin[] };
  "/edit-state": { method: "GET"; query: { settled?: "1"; write?: string }; response: EditStateResponse };
  "/edit/trim": Write<TrimBody>;
  "/edit/cut": Write<CutBody>;
  "/edit/merge": Write<MergeBody>;
  "/edit/remove-taus": Write<RemoveTausBody>;
  "/edit/absorb": Write<AbsorbBody>;
  "/edit/space": Write<SpaceBody>;
  "/edit/split": Write<SplitBody>;
  "/edit/music": Write<MusicBody>;
  "/edit/redact": Write<RedactBody>;
  "/edit/restore": Write<RestoreBody>;
  "/edit/remove-pool": Write<RemovePoolBody>;
  "/edit/silence-fillers": Write<SilenceFillersBody>;
  "/edit/spread": Write<SpreadBody>;
  "/edit/delete-range": Write<DeleteRangeBody>;
  "/edit/revert": Write<RevertBody>;
  "/edit/resolve-slivers": Write<CompEdit>;
  "/edit/comp": Write<CompEditsBody>;
  "/edit/repair": Write<EditCommon>;
  "/edit/trim-silence": Write<TrimSilenceBody>;
  "/undo": Write<UndoBody>;
  "/redo": Write<UndoBody>;
  "/test/reset": { method: "POST"; response: { ok: true; seq: number; ms: number } };
  "/test/inject": { method: "POST"; body: InjectBody; response: { ok: true } };
  /** write a question set into the offline server's state dir (test hook) */
  "/test/questions": { method: "POST"; response: { ok: true } };
}

/** Routes whose reply is not JSON. Listed so their query names are part of the contract;
 *  the client reads them as bytes (Blob / ArrayBuffer). */
export interface BinaryRoutes {
  "/spectro": { method: "GET"; query: TileQuery & { bands?: number; track?: number; raw?: "1" }; response: "application/octet-stream" };
  "/audio": { method: "GET"; query: { comp?: string; c0: number; c1: number }; response: "audio/wav" };
  "/audition": { method: "GET"; query: { comp?: string; s0: number; s1: number; ref?: string; track?: number; raw?: "1" }; response: "audio/wav" };
  /** the review-marks page */
  "/marks": { method: "GET"; query: { comp?: string; set?: string }; response: "text/html" };
}

export type RoutePath = keyof Routes;
export type RouteResponse<P extends RoutePath> = Routes[P]["response"];
export type RouteQuery<P extends RoutePath | keyof BinaryRoutes> = P extends RoutePath
  ? Routes[P] extends { query: infer Q } ? Q : Record<string, never>
  : P extends keyof BinaryRoutes ? BinaryRoutes[P]["query"] : never;
export type RouteBody<P extends RoutePath> = Routes[P] extends { body: infer B } ? B : undefined;
/** Routes that take a JSON body. */
export type BodyPath = { [P in RoutePath]: Routes[P] extends { body: unknown } ? P : never }[RoutePath];
/** The write routes (all answer EditReply). */
export type EditPath = { [P in RoutePath]: Routes[P] extends { response: EditReply } ? P : never }[RoutePath];

// ── /events (Server-Sent Events) ──────────────────────────────

/** Which document is the head. The number only grows within a project, over its loads too (cli/fst/session.ts). */
export interface HeadRef {
  projectId: string;
  seq: number;
  hash: string;
}

/** Every named event on the /events stream, and its payload. The page has a handler for each (client/api.ts
 *  `listen`): one added here does not compile there until it says what it does with it. */
export interface SseEvents {
  /** on every (re)connect: re-baselines the tab */
  hello: HeadRef & {
    serverSession: string;
    engineVersion: string;
    stackDepths: StackDepths;
    avail: EditAvail;
    health: Health;
    stale: StaleInfo | null;
  };
  /** the in-memory head advanced (a write applied) */
  applied: HeadRef & { op: OpLabel; stackDepths: StackDepths; lastWrite: LastWrite | null };
  /** what ⌘Z/⌘⇧Z can reach, after the write's History row landed */
  avail: EditAvail;
  /** a persist landed; failures arrive as persist-failed instead */
  settled: { seq: number; ok: true; ids?: string[] };
  /** the head is now what the backend holds; `failedSeq` is the edit it would not take */
  "persist-failed": HeadRef & { failedSeq: number; error: string | undefined; why?: string; avail: EditAvail };
  "record-failed": { op: OpLabel; seq: number; error: string };
  "lint-ready": { seq: number; lintGen: number };
  "server-stale": StaleInfo;
  restarting: { by: string; inflight: number };
  "client-changed": { file: string };
  /** `by`: the page whose /load or /reload it was, as it named itself. `changed`: what the foreign commits
   *  touched, when the log says (lib/fst/head-poll.ts foreignChange) */
  "head-moved": HeadRef & { source: "external" | "tab"; by?: string; changed?: "tracks-or-sequence" | "compositions-only" | "unknown" };
  health: Health;
  /** go there, if it is this page's project, and say so (`/goto/followed`) */
  goto: { id: string; projectId: string; comp: string; t: CompT };
  reload: Record<string, never>;
}
export type SseEvent = keyof SseEvents;
