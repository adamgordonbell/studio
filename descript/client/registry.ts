// client/registry.ts — the one command table.
//
// A flat, strict-typed lookup: widgets contribute commands, every dispatch surface
// (keyboard, clicks, the Playwright hooks) invokes them by id through exec(). NOT a bus
// — no events, no subscribers; the store stays the imperative mutation target and repaints
// stay explicit (Ground rules). The one sanctioned shared surface a widget's mount receives
// is the source-lane repaint handle (drawSrc) via the Ctx object.
//
// Registration is an explicit ordered array in main.ts — no auto-discovery; boot order stays
// deliberate and greppable. This module joins the strict tsconfig program
// (client/tsconfig.check.json). Its ONLY import is type-only (LintRowLike, erased at compile),
// so it still carries no runtime dependency and stands alone in the bundle graph.
//
// TYPED COMMAND CONTRACT: CommandArgs is the id→arg-shape map — the load-bearing contract of the
// whole registry. exec()/Command are generic over it, so a reshaped payload or a typo'd id is a
// COMPILE error, and registration handlers receive their arg already typed (no `arg as any`). Deep
// row typing is NOT the goal: dynamic lint-row payloads are typed honestly as LintRowLike, nothing
// more. Add a command by adding one line to CommandArgs; the register + exec sites then must agree.
//
// register() THROWS on a duplicate id (was a console.warn). The table is small and built once at
// boot from the explicit WIDGETS array, so a collision is a deterministic boot-time programming
// error (silent shadowing of one command by another) — fail loud, not quiet. exec() of an UNKNOWN
// id stays a warn + no-op: a missing command must never take down a live keydown handler.

import type { SeqT, TrackT } from "./time.js";
import type { LintRowLike, FindingRowLike } from "./store.js";
import type { TrackRefId } from "../lib/id-types.js";
import type { SpreadOffer } from "../lib/offer.js";

// ── command arg shapes ────────────────────────────────────────────────
// Small interfaces near the contract (kept here, not scattered) — each is exactly what its
// exec() callers pass and its registration handler consumes.
/** edit.trim — the fold trim-drag commit (widgets/fold.ts winDragUp). */
export interface TrimArg { tauId: string; edge: "start" | "end"; toSrcTime: number; orig: number; }
/** edit.redactTrack — a per-track silence; coord:"sequence" for the source-panel cut-line drag. */
export type RedactTrackArg = { speaker: string; ref?: TrackRefId; okMsg?: string } & (
  | { coord: "sequence"; s0: SeqT; s1: SeqT } // a drag on the source panel: sequence time
  | { coord?: undefined; s0: TrackT; s1: TrackT } // a finding's offer: that speaker's track time
);
/** edit.restoreTrack — the inverse: bring a silenced span back (no coord — always sequence time). */
export interface RestoreTrackArg { speaker: string; ref?: TrackRefId; s0: SeqT; s1: SeqT; okMsg?: string; }
/** edit.spread — de-overlap crosstalk: the finding row + the chosen {first,second,+Ns} direction. */
export interface SpreadArg { i: LintRowLike; s: SpreadOffer; }
/** edit.merge — collapse a tau-contiguous-split run to one tau. The row carries the run
 *  head; the server re-derives the extent, so no span rides along. */
export interface MergeArg { i: LintRowLike; }
/** edit.closeSeam — extend a loud cut's flagged face out to its neighbour. The row carries
 *  the clip id + which edge; the controller re-resolves both edges from the live segments. */
export interface CloseSeamArg { i: LintRowLike; }
/** edit.removeClip — delete the selected fold clip outright. `tauId` names the clip the button
 *  was drawn for; V.sel is an index into a list that is rebuilt on every refresh, so the id is
 *  what keeps the action pinned to the highlighted clip. Omitted → fall back to the selection. */
export interface RemoveClipArg { tauId?: string; }
/** edit.removeSliver — the panel-side twin of edit.removeClip: delete a tau-suspect-sliver
 *  finding's clip. Carries the ROW, and the action re-resolves the clip by its tauId against
 *  the live segments: a finding's compTime is lint-time geometry and goes stale the moment
 *  anything shortens the composition ahead of it, so no span may ride along. */
export interface RemoveSliverArg { i: LintRowLike; }
/** edit.trimSilenceOne — cut ONE planned silence (a tau-silence row). Carries the row: the
 *  server re-plans against the settled head and matches by the row's identity (s0/s1/run). */
export interface TrimSilenceOneArg { i: LintRowLike; }
/** edit.removeSliverAll — batch-delete every visible sliver as one commit. Carries clip IDS,
 *  never spans: the list is assembled after removing rows one at a time, so any comp time
 *  would be stale by construction. Ids the server can no longer find are skipped. */
export interface RemoveSliverAllArg { tauIds: string[]; }
/** edit.absorbSliver — the length-PRESERVING sliver resolve. Carries the ROW, for the same
 *  reason removeSliver does; the row's `absorb` field holds the server-computed offer (which
 *  neighbour grows, which edge, where it lands). The offer is posted as given because the
 *  client cannot re-derive it — the two silence gates read the labeling, which lives
 *  server-side. Rows without an `absorb` never reach here. */
export interface AbsorbSliverArg { i: LintRowLike; }
/** edit.ignore — persist/retract a dismissal for one finding row. */
export interface IgnoreArg { i: FindingRowLike; on: boolean; }
/** edit.removePool — batch-apply a pool chip's visible rows as one commit. conf rides the active
 *  confidence filter: a tier string, or null when the filter is "all" (falsy → no conf on the POST). */
export interface RemovePoolArg { pool: string; n: number; conf?: string | null; }
/** edit.revert — ↩ unresolve one action-log entry (id = the server's revert handle; op for the msg). */
export interface RevertArg { id?: string; op?: string; }
/** fold.showRange — zoom+center the fold lane on a comp-time [t,tEnd] range (the old jumpToProblem).
 *  arm:false = NAVIGATE ONLY (e.g. the revert pre-jump, where an edit fires immediately after):
 *  the jump disarms instead of arming the audition range. Default (absent/true) arms, with
 *  `finding` (the lint row that owns [t,tEnd], when the caller has one) riding through to the
 *  armed range's provenance. */
export interface ShowRangeArg { t: number; tEnd?: number; arm?: boolean; finding?: LintRowLike; }
/** Where an armed audition range came from — its PROVENANCE, stored with the range
 *  (playback.audSource/audFinding). Part 2's preview (`C`) dispatches on this: a lint-armed
 *  range carries the finding the hypothesis is built from; a gutter/splice/zundo range has
 *  no finding attached (docs/audition-design.md open question 3).
 *    lint   — a Problems-panel row click / F8 walk (fold.jumpToProblem)
 *    gutter — a manual gutter drag or edge resize (the user took manual control)
 *    splice — the post-Remove re-arm on the cut seam (reseatAtSeam)
 *    zundo  — the ⌘Z/redo re-arm around what the undo changed (aud-rearm diff) */
export type AudSource = "lint" | "gutter" | "splice" | "zundo";
/** aud.arm — arm the ONE audition band [c0,c1] (comp clock). Arming replaces; a point-ish
 *  span widens to ±AUD_ROLL (aud-policy.widenPoint — the post-Remove splice window).
 *  `source` is required — every producer declares itself; `finding` only from lint. */
export interface AudArmArg { c0: number; c1: number; source: AudSource; finding?: LintRowLike;
  /** widen UNCONDITIONALLY (span edges ± AUD_ROLL, aud-policy.widenSpan) instead of only
   *  point-widening — the post-Silence confirmation listen around a kept-in-place word. */
  widen?: boolean; }
/** preview.addABButton — attach the A/B audition button to a rendered finding row. */
export interface PreviewABArg { td: HTMLElement; tr: HTMLElement; i: LintRowLike; }

// The id→arg contract. `void` = a no-arg command (the handler takes no param). Every registered
// id and every exec() call site is checked against this map.
export interface CommandArgs {
  "edit.trim": TrimArg;
  "edit.redactTrack": RedactTrackArg;
  "edit.restoreTrack": RestoreTrackArg;
  "edit.spread": SpreadArg;
  "edit.spreadOut": LintRowLike;
  "edit.merge": MergeArg;
  "edit.removeClip": RemoveClipArg | undefined;
  "edit.removeSliver": RemoveSliverArg;
  "edit.removeSliverAll": RemoveSliverAllArg;
  "edit.absorbSliver": AbsorbSliverArg;
  "edit.resolveSlivers": void;
  "edit.trimSilence": void;
  "edit.trimSilenceOne": TrimSilenceOneArg;
  "edit.fillerCut": LintRowLike;
  "edit.ignore": IgnoreArg;
  "edit.undo": void;
  "edit.redo": void;
  "edit.deleteSel": void;
  "edit.silenceSel": void;
  "edit.removePool": RemovePoolArg;
  "edit.revert": RevertArg;
  "sel.deleteOrSilence": void;
  "problems.actArmed": void;
  "edit.closeSeam": CloseSeamArg;
  "sel.clear": void;
  "fold.showRange": ShowRangeArg;
  /** repaint the fold lane — problems.ts fires it after republishing PR.markers */
  "fold.repaint": void;
  "preview.addABButton": PreviewABArg;
  "play.toggle": void;
  // audition range (docs/audition-design.md Part 1) — transport owns the state; fold's
  // jumpToProblem/gutter drag and edits' reseatAtSeam arm/disarm through these.
  "aud.arm": AudArmArg;
  "aud.disarm": void;
  "aud.loopToggle": void;
  "focus.source": number | null | undefined;
  "focus.comp": void;
  "goto": void;
  "problems.next": void;
  "problems.prev": void;
  /** toggle the k-th choice (1-based) of the current row's question (lib/fst/marks.ts) */
  "problems.answerMark": number;
  /** open the panel's question view on one set ("" = every set) — the `&q=` deep link */
  "problems.showQuestions": string;
  // m and x / i on the ARMED finding (playback.audFinding); f is problems.actArmed
  "problems.silenceArmed": void;
  "problems.dismissArmed": void;
  "problems.jump": number;
  "layers.toggleRaw": void;
}

export type Ctx = { drawSrc: () => void };
// A command, typed by its id: run receives exactly CommandArgs[id]. Registrations declare their id
// and the handler param is inferred — no `arg as any`.
export type Command<K extends keyof CommandArgs = keyof CommandArgs> = { id: K; run: (arg: CommandArgs[K]) => void };
// The heterogeneous-array element type: a union of every specific Command<id>. `commands: AnyCommand[]`
// lets a widget list commands of different ids, each still checked (id is the discriminant).
export type AnyCommand = { [K in keyof CommandArgs]: Command<K> }[keyof CommandArgs];
export type Widget = { id: string; mount: (ctx: Ctx) => void; commands?: AnyCommand[] };

const commands = new Map<string, AnyCommand>();

// register(widget): fold the widget's commands into the flat table. mount is called
// separately from main.ts boot (explicit, ordered) — see the registration section there.
// A duplicate id THROWS: the table is built once at boot from the explicit WIDGETS array, so a
// collision is a deterministic programming error (one command silently shadowing another), caught
// loud at boot rather than swallowed with a warn.
export function register(widget: Widget): void {
  for (const c of widget.commands ?? []) {
    if (commands.has(c.id)) throw new Error('registry: duplicate command id "' + c.id + '"');
    commands.set(c.id, c);
  }
}

// exec(id, arg?): dispatch by id. id + arg are checked against CommandArgs (typo'd id / reshaped
// payload = compile error). Unknown id at RUNTIME = no-op + console.warn (never throws — a missing
// command must not take down a keydown handler). The internal cast erases the per-id run signature
// the Map lookup can't preserve; the public contract is enforced at the call site.
export function exec<K extends keyof CommandArgs>(id: K, arg?: CommandArgs[K]): void {
  const c = commands.get(id);
  if (!c) { console.warn('registry: unknown command "' + id + '"'); return; }
  (c.run as (a?: unknown) => void)(arg);
}
