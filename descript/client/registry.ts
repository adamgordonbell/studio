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
// (client/tsconfig.check.json). Its imports are type-only (LintRowLike, erased at compile),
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

import type { CompT, RefT } from "../lib/clock-types.js";
import type { HeldSpace } from "./space-drag.js";
import type { MusicChange } from "../lib/fst/music-edits.js";
import type { SeqT } from "./time.js";
import type { LintRowLike, FindingRowLike } from "./store.js";
import type { TrackTarget } from "../lib/id-types.js";
import type { RowCommand } from "../lib/fst/row-command.js";
import type { FillerPool, PoolBand } from "../lib/remove-fillers-edits.js";

// ── command arg shapes ────────────────────────────────────────────────
// Small interfaces near the contract (kept here, not scattered) — each is exactly what its
// exec() callers pass and its registration handler consumes.
/** edit.trim — the fold trim-drag commit (widgets/fold.ts winDragUp). */
export interface TrimArg { tauId: string; edge: "start" | "end"; toSrcTime: number; orig: number; speed: number | undefined;
  /** where the edge will be on the composition: the listen is armed across it, and played when `play` */
  listen: { t: CompT; play: boolean }; }
/** edit.space — the space at a join made `seconds` long (0: none). `pick`: pick it after, so ⌫ takes it out;
 *  `play`: then play across it. */
export interface SpaceArg extends Omit<HeldSpace, "side"> { pick?: boolean; play?: boolean; }
/** edit.split — one clip made two at an instant of its recording, `space` seconds apart. */
export interface SplitArg { tauId: string; at: RefT; space?: number; /** leave it at that, and say this: no edge picked, nothing armed */ bare?: string; }
/** edit.music — a bed of music moved, turned up or down, or made longer or shorter; `bed` is its layers' scenes. */
export interface MusicArg { bed: string[]; change: MusicChange; }
/** edit.redactTrack — a per-track silence from a drag on the source panel (sequence time); `label` is the lane's, to say. A finding's
 *  mute is an edit.row. */
export interface RedactTrackArg { label: string; track: TrackTarget; s0: SeqT; s1: SeqT; okMsg?: string; }
/** edit.restoreTrack — the inverse: bring a silenced span back (no coord — always sequence time). */
export interface RestoreTrackArg { label: string; track: TrackTarget; s0: SeqT; s1: SeqT; okMsg?: string; }
/** edit.row — make the write one Problems row's action planned (lib/fst/row-command.ts). The panel
 *  plans it, because a refusal must leave the row where it is; `failed` runs when the edit did not
 *  happen after all (refused, rolled back, never answered), so the row can come back. */
export interface RowEditArg { cmd: RowCommand; failed: () => void; }
/** edit.removeClip — delete the selected fold clip outright. `tauId` names the clip the button
 *  was drawn for; V.sel is an index into a list that is rebuilt on every refresh, so the id is
 *  what keeps the action pinned to the highlighted clip. Omitted → fall back to the selection. */
export interface RemoveClipArg { tauId?: string; }
/** edit.removeSliverAll — batch-delete every visible sliver as one commit. Carries clip IDS,
 *  never spans: the list is assembled after removing rows one at a time, so any comp time
 *  would be stale by construction. Ids the server can no longer find are skipped. */
export interface RemoveSliverAllArg { tauIds: string[]; }
/** edit.ignore — persist/retract a dismissal for one finding row. */
export interface IgnoreArg { i: FindingRowLike; on: boolean; /** once the server has it */ done?: () => void; }
/** edit.removePool — batch-apply a pool chip's visible rows as one commit. `conf`: the one
 *  confidence band on the list, or "pool" for the bands the pool takes. */
export interface RemovePoolArg { pool: FillerPool; n: number; conf: PoolBand; }
/** edit.revert — ↩ unresolve one action-log entry (id = the server's revert handle; op for the msg), or all of a run. */
export interface RevertArg { id?: string; run?: string; op?: string; /** it was refused, or never got there */ failed?: () => void; }
/** fold.showRange — zoom+center the fold lane on a comp-time [t,tEnd] range (the old jumpToProblem).
 *  arm:false = NAVIGATE ONLY (e.g. the revert pre-jump, where an edit fires immediately after):
 *  the jump disarms instead of arming the audition range. Default (absent/true) arms, with
 *  `finding` (the lint row that owns [t,tEnd], when the caller has one) riding through to the
 *  armed range's provenance. */
export interface ShowRangeArg { t: CompT; tEnd?: CompT; arm?: boolean; finding?: LintRowLike; }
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
  "edit.space": SpaceArg;
  "edit.split": SplitArg;
  "edit.music": MusicArg;
  /** take out what lies between the playhead and that edge of the clip it is in */
  "edit.trimToHead": "start" | "end";
  "edit.row": RowEditArg;
  "edit.redactTrack": RedactTrackArg;
  "edit.restoreTrack": RestoreTrackArg;
  "edit.removeClip": RemoveClipArg | undefined;
  "edit.removeSliverAll": RemoveSliverAllArg;
  "edit.resolveSlivers": void;
  "edit.trimSilence": void;
  "edit.repair": void;
  "edit.ignore": IgnoreArg;
  "edit.undo": void;
  "edit.redo": void;
  "edit.deleteSel": void;
  "edit.silenceSel": void;
  "edit.removePool": RemovePoolArg;
  "edit.revert": RevertArg;
  "sel.deleteOrSilence": void;
  "problems.actArmed": void;
  "sel.clear": void;
  // a picked clip edge (widgets/edge-pick.ts)
  "edge.pick": { tauId: string; edge: "start" | "end" };
  /** to the next edge that way */
  "edge.go": 1 | -1;
  /** the picked edge, a word that way, or a hair */
  "edge.move": { dir: 1 | -1; fine: boolean };
  /** the space at the picked edge, or the picked space, a step longer or shorter */
  "edge.space": 1 | -1;
  /** let go of the edge */
  "edge.clear": void;
  "fold.showRange": ShowRangeArg;
  /** the playhead to that section's start, and the lane filled with it */
  "fold.showSection": number;
  /** the whole composition across the lane */
  "fold.showAll": void;
  /** name a section by the pointer (page px); null: no longer */
  "section.tip": { i: number; x: number; y: number } | null;
  /** repaint the fold lane — problems.ts fires it after republishing PR.markers */
  "fold.repaint": void;
  "preview.addABButton": PreviewABArg;
  "play.toggle": void;
  // audition range (docs/audition-design.md Part 1) — transport owns the state; fold's
  // jumpToProblem/gutter drag and edits' reseatAtSeam arm/disarm through these.
  "aud.arm": AudArmArg;
  "aud.disarm": void;
  /** music heard, or not */
  "music.toggle": void;
  /** into Music mode, and out of it */
  "music.mode": void;
  /** Music mode, with the playhead at that place */
  "music.open": CompT;
  /** the clip at the playhead made two there */
  "music.split": void;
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
