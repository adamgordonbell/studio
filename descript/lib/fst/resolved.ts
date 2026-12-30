/**
 * fst/resolved.ts — the persisted ACTION LOG: every confirmed edit's durable record.
 *
 * Grown from the resolved log (findings that edits cleared) into the generalized action
 * log of edit-history slice 0: entries now also carry the applied op's actual per-lane
 * bands (`applied`, captured at write time — see action-log.ts) and manual ops with no
 * finding attached append their own rows (`manual: true`). One JSON file per project
 * under `.fst-resolved/` (gitignored, like `.fst-ignores/`). Uncapped — see below.
 *
 * After every committed edit fst-serve diffs the pre-edit lint list against the
 * relint (by finding-id identity, so sequence shifts don't read as churn); the
 * findings that vanished land here, tagged with the op that resolved them. A write
 * that resolved nothing lands as one manual row instead.
 *
 * This is a LOG, not a state machine: an undo that brings a finding back doesn't
 * rewrite history here — the viewer hides a resolved entry whenever a matching
 * OPEN finding exists (serve-time filter in /lint), so resurrection self-heals.
 * The one exception is a FAILED PERSIST: those writes were reverted wholesale, so
 * their entries are removed by id (removeActions) — "persist-failed writes appear
 * nowhere" (edit-history-design.md, slice 0).
 *
 * APPEND-ONLY, and that is load-bearing. `addResolved` used to delete an older row
 * whenever a newer one matched its FINDING identity ("latest op/date wins"), which
 * quietly destroyed rows that were still being pointed at — see the append-only note
 * above `addResolved` for the incident. `removeActions` is now the only path that
 * takes a row out, and it says so on stdout.
 */

import type { CompT, RefT } from "../clock-types.js";
import { atComp, findingText } from "../lint/finding-time.js";
import path from "node:path";
import crypto from "node:crypto";
import { actionLogText, parseActionLog, type ActionLog } from "./parse-action-log.js";
import { fstStateDir, readStateFile, stampOfState, updateStateFile } from "./state-dir.js";
import { sameFinding, type FindingId } from "./finding-id.js";
import type { Place } from "../place.js";
import { lanesOfFinding, type AppliedLane } from "./action-log.js";
import type { Edit } from "../store/types.js";
import type { SpreadRecord } from "../spread-edits.js";
import type { SequenceScope } from "../types.js";
import type { RuleName } from "../lint/rule-names.js";
import type { RunStamp } from "./run-check.js";

/** Who made a write: a page of the editor's, or a command, by its name. */
export type Maker = "editor" | { command: string };

interface ActionCommon {
  /** Unique handle — revert targeting + persist-failure rollback. Absent on entries
   *  recorded before slice 0. */
  id?: string;
  op: string; // the edit op (redact, spread:a→b, cut, trim, undo, …)
  at: string; // ISO datetime the action was recorded
  /** The applied op's actual per-lane bands, captured at
   *  write time from the pre-edit doc. Absent on entries recorded before slice 0 —
   *  those are unrevertible by construction. */
  applied?: AppliedLane[];
  /** The comp this row belongs to: the edit's own comp when comp-level, else the comp
   *  the user was WORKING IN (the client stamps it on every edit request). History and
   *  the resolved chip list a comp-tagged row only under that comp — "what I did while
   *  working on this comp". Absent only on rows recorded before the stamp existed. */
  comp?: string;
  /** Over sequence twins (lib/sequence-twins.ts): the sequence(s) the write was made within,
   *  by combined ref id. The editor lists, undoes and reverts a row only within the same twin.
   *  Absent on a project without twins, and on rows recorded before it existed. */
  sequence?: string[];
  /** Present only on a spread row: the plan (insert points + injected duration) the
   *  revert recomputes its inverse from. A spread's per-lane `applied` bands can't
   *  reconstruct it (an insert removes no audio), so revert routes on this instead. */
  spread?: SpreadRecord;
  /** Present only on the row recording a spread's REVERT: the plan to re-apply if that
   *  revert is itself reverted (i.e. redo). Needed because a spread revert's `applied`
   *  lanes describe the comp-clip SHIFT the removal caused — dozens of cut/restore pairs
   *  — not the silence that was pulled, so inverting them re-cuts composition spans
   *  instead of re-inserting the gap. Routed before lanes in computeRevert. */
  spreadRedo?: SpreadRecord;
  /** The compensating batch for a write the LANE model cannot describe — the ops that
   *  touch no tau (`setSceneEffects`, `addComposition`). Stored at capture time, which is
   *  a DELIBERATE EXCEPTION to revert.ts's never-precompute rule; read the rule there
   *  before adding an op to this field. It is safe only for an op that addresses a stable
   *  id or name and carries no tau geometry, so nothing about the document can drift out
   *  from under the stored payload — an effects list keyed by `sceneId`, a composition
   *  keyed by name. Anything span-shaped belongs in `applied`, recomputed against the
   *  live doc. Routed before the lane path in computeRevert. */
  inverse?: Edit[];
  /** Why this row cannot be reversed — a DECLARED hole. Set instead of `inverse` when the
   *  write genuinely has no storable inverse, so `computeRevert` can refuse with the real
   *  reason rather than the generic "recorded before revert support". The one case today:
   *  reverting an `addComposition` deletes the composition, and re-creating it would need
   *  the whole composition payload back (hundreds of KB in a log rewritten whole on every
   *  append) — deliberately not stored. */
  uninvertible?: string;
  /** What was mended with the write so that it could be saved (lib/mend.ts), in a few words each. Its reversal
   *  takes that back too. */
  mended?: string[];
  /** The id of the row this row REVERSES. Present on any reverting write.
   *
   *  Without it the log records that *a* `redact-bleeds` was undone but not WHICH one, so
   *  "the newest row that hasn't been undone yet" is not computable — and that question is
   *  exactly what undo is. It is also what lets the History view grey a row that has already
   *  been reversed instead of offering ↩ again. `op` carries `revert:<original op>` for
   *  display; this carries the identity. */
  reverts?: string;
  /** Set when this row was produced by the undo/redo keys rather than a deliberate edit.
   *
   *  A pure log cannot express undo/redo on its own. "Undo = revert the newest live row" is
   *  right once, but after one undo the newest live row IS that undo — so pressing ⌘Z twice
   *  would undo and then REDO. Conventional undo needs a cursor; this marker is that cursor,
   *  stored in the log instead of beside it: undo walks back over rows it did not create, redo
   *  walks forward over rows it did. One mechanism, one extra field, no second stack. */
  via?: "undo" | "redo";
  /** The run this row belongs to: every row one command applied for one fix type, or one write of
   *  the editor's, shares the id. A command's first row also carries the document's text fingerprint
   *  from before the run, which the undo self-check compares against (run-check.ts). An undo of several rows is a
   *  run of its own; an undo of one has none. Absent on rows recorded before it, and on the editor's from before
   *  2026-12-23. */
  runStamp?: RunStamp;
  /** Who made it, since 2026-12-28. ⌘Z and ⌘⇧Z take the editor's rows and no other. A row from before it does not
   *  say, and nothing else in it does: a command that went through the editor's server left the same row as a
   *  button. So it is nobody's, and undone from History. */
  maker?: Maker;
}

/** A finding an edit cleared (the resolved diff) — the finding-attached entry kind. */
export interface ResolvedEntry extends ActionCommon {
  rule: RuleName;
  speaker?: string;
  category?: string; // see finding-id.ts
  /** The finding's span as of resolve time, on the clock its RULE files on (finding-id.ts). */
  s0: RefT;
  s1: RefT;
  run?: [RefT, RefT]; // stable word-run span (see finding-id.ts)
  cutEdge?: "start" | "end"; // see finding-id.ts
  raw?: Place; // shift-stable identity (see finding-id.ts)
  message: string; // the finding as one line, verbatim — the reviewable record
  /** `message` without its time, so a list can show the finding's time as it is now. Absent on
   *  entries recorded before the two were kept apart. */
  said?: string;
}

/** A logged finding's line as the lists show it: that it is resolved, and by what, so that nothing which reads
 *  `/lint` takes it for an open one; its time today in the composition being looked at; what it said. The time it
 *  had when it was resolved is shown only where the row has nothing else, and is called that. */
export function resolvedText(e: ResolvedEntry, now: CompT | null): string {
  const by = `resolved by ${e.op}`;
  if (e.said !== undefined) return now === null ? `${by}, not in this composition now: ${e.said}` : `${by}: ${findingText({ at: atComp(now), message: e.said })}`;
  // an old tight-seam row starts with its sequence time and does not say so
  return `${by}, time as it was then: ${e.rule === "tau-tight-seam" ? "seq " : ""}${e.message}`;
}

/** How the rows of one edit of several stretches are kept: one for each, or one for all. */
export type RowsOf = "each" | "one";

/** A manual op (trim, drag-redact, spread, range delete) — no finding attached.
 *  Invisible to the resolved chip; surfaced by the History view (slice 2). */
export interface ManualEntry extends ActionCommon {
  manual: true;
}

export type ActionEntry = ResolvedEntry | ManualEntry;

export function isResolvedEntry(e: ActionEntry): e is ResolvedEntry {
  return !("manual" in e && e.manual);
}

/** How a row is reversed: the one route it takes, and what that route works from. */
export type Reversal =
  /** a spread: pull the silence its plan put in */
  | { by: "spread"; plan: SpreadRecord }
  /** the undo of a spread: put the plan's silence back */
  | { by: "respread"; plan: SpreadRecord }
  /** edits kept with the row, for a write whose bands say nothing (`ActionCommon.inverse`) */
  | { by: "edits"; edits: Edit[] }
  /** worked out from the bands it changed, against the document as it is */
  | { by: "lanes"; lanes: AppliedLane[] }
  | { by: "none"; reason: string };

/** A reversal as its row holds it; the bands of one worked out from them are the row's `applied`. */
function stored(r: Reversal): Pick<ActionCommon, "spread" | "spreadRedo" | "inverse" | "uninvertible"> {
  switch (r.by) {
    case "spread": return { spread: r.plan };
    case "respread": return { spreadRedo: r.plan };
    case "edits": return { inverse: r.edits };
    case "none": return { uninvertible: r.reason };
    case "lanes": return {};
  }
}

/** What every action row carries, whoever built it. `lanes`/`comp` are dropped from
 *  the row when empty — an absent field means "this write had none", which is what the readers
 *  test for. */
export interface ActionRowCore {
  op: string;
  /** ISO datetime. Passed in rather than minted here so one batch's rows share a timestamp. */
  at: string;
  lanes?: AppliedLane[];
  comp?: string;
  sequence?: string[];
  /** how it is reversed; left out, from its lanes */
  by?: Reversal;
  mended?: string[];
}

/** The finding a write cleared, when the row is attributed to one (the resolved diff). */
export type FindingAttribution = FindingId & { message: string; said?: string };

/** Which row it reversed, and by which key. Kept off the finding-attributed overload by construction: a
 *  resolved row describes a finding a FORWARD write cleared, and a reverting write sent through the
 *  finding path had its lanes cut down to the band of one finding. */
export interface Reverting {
  reverts?: string;
  via?: "undo" | "redo";
}

/**
 * Build ONE action-log row. The single row builder for all three origins — fst-serve's resolved
 * diff, fst-serve's manual/reverting write, and the CLI's `manualEntriesForEdits`.
 *
 * They used to be two differently-shaped literals separated by an `if` and a comment, which is
 * the shape that produced blocker 1 (a reverting write sent through the finding path had its
 * lane set truncated to the one band that overlapped the re-opened finding, and redo then
 * re-removed one band of two). Finding attribution is a parameter now, and the fields a
 * reverting row may carry are a type, so the two shapes cannot drift apart again.
 */
export function buildActionRow(core: ActionRowCore, attribution: FindingAttribution): ResolvedEntry;
export function buildActionRow(core: ActionRowCore, attribution: null, reverting?: Reverting): ManualEntry;
export function buildActionRow(
  core: ActionRowCore,
  attribution: FindingAttribution | null,
  { reverts, via }: Reverting = {},
): ActionEntry {
  const common = {
    id: newActionId(),
    op: core.op,
    at: core.at,
    ...(core.lanes && core.lanes.length > 0 ? { applied: core.lanes } : {}),
    ...(core.comp ? { comp: core.comp } : {}),
    ...(core.sequence && core.sequence.length > 0 ? { sequence: core.sequence } : {}),
    ...(core.by && stored(core.by)),
    ...(core.mended && core.mended.length > 0 ? { mended: core.mended } : {}),
  };
  if (attribution) return { ...attribution, ...common };
  return {
    manual: true,
    ...common,
    ...(reverts ? { reverts } : {}),
    ...(via ? { via } : {}),
  };
}

/** The resolve-log folder (FST_STATE_DIR-aware; see state-dir.ts). */
export const resolvedDir = (): string => fstStateDir("resolved");

/* NO CAP, deliberately.
 *
 * There was one (500, then 5000). It existed to stop a long triage session growing the file
 * without bound, and it cost more than it bought: a single CLI pipeline pass on a real episode writes
 * 539 rows (remove-continuers 41, remove-fillers 117, redact-bleeds 7, spread-tight-seam 93,
 * silence 281), so at 500 a normal run silently evicted its own earliest op mid-pipeline —
 * remove-continuers was down to 2 of its 41 rows by the end. Eviction destroys exactly what
 * the action log is meant to keep as the durable record, and it does so quietly, which is the worst
 * property a record can have.
 *
 * Nothing here needs a ceiling. An entry is ~800 bytes and one file covers one project, so a
 * heavily-edited episode is single-digit MB. The cost that does scale is the append: the whole
 * file is re-read and rewritten per call (addResolved), which is O(n) per edit — fine at
 * thousands of rows, and the thing to fix (append-only log, or a periodic compaction) if a
 * project ever gets large enough to notice. Truncating the history is not the fix for that.
 */

function fileFor(projectId: string, dir: string): string {
  return path.join(dir, `${projectId}.json`);
}

export function newActionId(): string {
  return crypto.randomUUID();
}

/** The log last read or written, good for as long as the file on disk is that one. A write asks for
 *  the log three or four times (its target, its row, what can be undone next, the two lists) and a
 *  long project's takes tens of milliseconds to parse. One log: one project is open at a time. */
let known: { file: string; stamp: string; log: Readonly<ActionLog> } | null = null;

function readLog(projectId: string, dir: string): Readonly<ActionLog> {
  const file = fileFor(projectId, dir);
  const stamp = stampOfState(file); // before the read: a file replaced in between is read again next time
  if (stamp && known?.file === file && known.stamp === stamp) return known.log;
  const log = readStateFile(file, parseActionLog, "undo history from before this point is unavailable (undo, redo, History, resolved rows).") ?? { rows: [], skipped: [] };
  if (log.skipped.length)
    console.warn(`[log-skip] ${file}: ${log.skipped.length} row(s) could not be read and cannot be undone; they are kept in the file. First: ${log.skipped[0].why}`);
  known = stamp ? { file, stamp, log } : null;
  return log;
}

/** Read a project's action log ([] if none yet; a corrupt file is set aside, see
 *  readStateFile), oldest first. The array is the caller's own; its rows are shared and not to be
 *  changed: a row is written once. */
export function readResolved(projectId: string, dir: string = resolvedDir()): ActionEntry[] {
  return [...readLog(projectId, dir).rows];
}

/** Change the log's rows, the rows that could not be read going back with them. The editor's server and
 *  `descript edit` both write it: no other process can between the read and the write (updateStateFile). */
function mutate(projectId: string, dir: string, fn: (list: ActionEntry[]) => ActionEntry[]): ActionEntry[] {
  const file = fileFor(projectId, dir);
  const { now, stamp } = updateStateFile<Readonly<ActionLog>>(file, { read: () => readLog(projectId, dir), text: actionLogText }, (log) => ({ rows: fn([...log.rows]), skipped: log.skipped }));
  if (stamp) known = { file, stamp, log: now };
  return [...now.rows];
}

/** Drop entries whose finding-identity (sameFinding) already appeared earlier in the list —
 *  keeps the FIRST. A single lint pass can surface the same finding twice (e.g. mirror rows),
 *  which recordResolved would otherwise log as byte-identical entries sharing one timestamp.
 *  Scope matters: this collapses ONE lint pass's description of one event. Across calls nothing
 *  is collapsed at all — addResolved is append-only, and two writes at the same place are two
 *  events. */
export function dedupeFindings<T extends FindingId>(entries: T[]): T[] {
  const out: T[] = [];
  for (const e of entries) if (!out.some((k) => sameFinding(k, e))) out.push(e);
  return out;
}

/**
 * Append actions and persist. Returns the updated list. APPEND-ONLY: nothing already on disk is
 * touched, whatever the new rows say.
 *
 * It used to dedupe NEW-vs-OLD on FINDING identity — a later row whose `sameFinding` matched an
 * older one deleted the older one, "latest op/date wins". That identity is rule + speaker + span
 * within 45ms and is deliberately blind to op, comp and row id, so it does not mean "this is the
 * same row again"; it means "something happened at the same place again", which for a log is the
 * normal case. What it deleted, measured 2026-07-30:
 *
 *   - A `revert:redact-bleeds` row, killed by a later `undo` that wrote the byte-identical span.
 *     The row the user was looking at in History vanished under the click — two `/edit/revert`
 *     calls failed with "entry not found (log rotated since?)", a refusal produced entirely by
 *     our own writes.
 *   - 38 of 40+ Playwright fixture runs' cut rows: each run resolved the same fixture finding, so
 *     each row replaced its predecessor. Those are distinct edits with distinct ids, lanes and
 *     inverses — every one of them individually revertible until it was deleted.
 *
 * The dedupe bought one thing: the /lint resolved chip drew one greyed marker per place instead
 * of one per re-resolution. That is a RENDERING concern and now lives where it belongs — the
 * resolved rows of panel-rows.ts collapse identity-equal rows newest-first as it builds the
 * list. History shows both rows, correctly: both edits happened.
 *
 * `dedupeFindings` still runs INSIDE a batch (see below) — that collapses one lint pass's mirror
 * rows, which are one event described twice, not two events.
 */
export function addResolved(
  projectId: string,
  entries: ActionEntry[],
  dir: string = resolvedDir(),
): ActionEntry[] {
  if (entries.length === 0) return readResolved(projectId, dir);
  // as the file will give them back, so a row reads the same whether it was just written or parsed
  const rows = JSON.parse(JSON.stringify(entries)) as ActionEntry[];
  return mutate(projectId, dir, (list) => [...list, ...rows]);
}

/** Remove entries by id — the persist-failure rollback (those writes were reverted
 *  wholesale; their log rows must not survive them). Ids without a match are ignored.
 *
 *  The ONLY path that takes a row out of the log, and it announces every row it takes
 *  (`[log-prune]`): documented lineage pruning is still deletion, and the incident above was
 *  deletion nobody could see. */
export function removeActions(projectId: string, ids: string[], dir: string = resolvedDir()): ActionEntry[] {
  if (ids.length === 0) return readResolved(projectId, dir);
  const kill = new Set(ids);
  return mutate(projectId, dir, (list) => {
    const gone = list.filter((e) => e.id && kill.has(e.id));
    if (gone.length > 0)
      console.log(`[log-prune] ${projectId}: dropping ${gone.length} row(s) whose write failed to persist — ${gone.map((e) => `${e.id} · ${e.op}`).join(", ")}`);
    return list.filter((e) => !e.id || !kill.has(e.id));
  });
}

/**
 * Does this row belong in the History list for `compName`?
 *
 * Comp-tagged rows list only under their own comp — "what I did while working on this comp" —
 * and comp-less rows (track/global ops) belong to every comp. A REVERSAL is the exception: its
 * `comp` stamp is inherited from the reverted row's lane, i.e. the FINDING's comp, not the comp
 * the user was standing in when they pressed ⌘Z. Filtering those made an undo performed while
 * working in another comp invisible in the comp being edited, which reads as "my undo recorded
 * nothing" — the confirmed half of blocker 3's hypothesis 2.
 */
export function listedInComp(e: ActionEntry, compName: string): boolean {
  if (e.reverts || e.via) return true;
  return !e.comp || e.comp === compName;
}

// ─── what is still live ──────────────────────────────────────────────────────

/**
 * The rows whose effect is still IN the document, newest last.
 *
 * A reverting row carries `reverts: <target id>`, so the log describes its own net state: a row
 * is live unless something later reverses it, and a reversing row is itself live unless
 * something reverses *that* (which is redo). Walking it oldest-to-newest and toggling gives the
 * net set without any separate state — the log stays a log.
 *
 * This is the question undo actually asks. Undo is not a second mechanism; it is
 * "revert the newest live row", the same compensating-edit path the ↩ button uses on an old
 * row. Redo needs nothing of its own either: the reverting row is live, so reverting IT is the
 * newest-live-row operation one step later.
 *
 * Rows recorded before `reverts` existed have no back-reference, so their reversals cannot be
 * paired and both rows read as live. That is the safe direction: `computeRevert` re-checks
 * against the live document and refuses when the state no longer matches, so a mispaired old
 * row greys rather than mis-reverting.
 */
export function liveActions(entries: ActionEntry[]): ActionEntry[] {
  // NEWEST-FIRST, because only a LIVE reverter cancels its target. Reverting a revert (redo)
  // brings the original back, so a dead reverter must have no effect — walking oldest-first and
  // toggling gets that wrong: it kills the original on the way past, before learning that the
  // row which killed it was itself reversed. A reverter always comes after its target, so one
  // backwards pass settles the whole chain.
  //
  // A reverter names ONE target id, but one physical edit can be recorded as SEVERAL rows: the
  // resolved diff writes a row per finding the write cleared, and a single redact routinely
  // clears two (a `tau-cut-sound` mute and a `tau-suspect-seam` at the same place), each
  // carrying the SAME applied lane because there was only ever one silence. Reversing one of
  // them restores that lane, which leaves the siblings live, still advertising ↩ and still
  // counted by `newestUndoable` — so ⌘Z stayed available after an undo and every press refused
  // ("part of the span is audible again"), a wedge with no way out but a fresh edit. So the
  // reversal retires the whole batch: rows minted in the same batch (`at` is minted once per
  // batch and shared by its rows) whose `applied` lanes are IDENTICAL describe the same physical
  // edit and are reversed by the same compensating edit. Both halves of that key are load-bearing.
  // Identical lanes: two findings in one batch that resolved to DISJOINT lanes are separate edits
  // and stay independently revertible. Finding-attributed: only the resolved diff can emit several
  // rows for one write — a manual write is one row by construction, so batching those would
  // collapse distinct edits that merely share a shape.
  //
  // A SPREAD is one edit however many findings it cleared, and its inverse is its recorded plan,
  // not its lanes (which differ per finding, or are absent): its rows are batched on the plan.
  // So is a merge of clips, whose inverse is kept with each row.
  // Left unbatched, the second row survived its sibling's undo and every later ⌘Z refused on it
  // ("the spread's inserted silence is gone"), with every older edit stuck behind it.
  const sameEditKey = (e: ActionEntry): string =>
    e.spread ? `${e.at} ${e.op} spread ${JSON.stringify(e.spread.spacerIds ?? [e.spread.pFirst, e.spread.d])}` : `${e.at} ${e.op} ${JSON.stringify(e.inverse ?? e.applied ?? [])}`;
  const siblings = new Map<string, string[]>();
  for (const e of entries) {
    if (!e.id || e.reverts || (!e.spread && !e.inverse && !e.applied?.length)) continue; // reverters are never batched
    if (!isResolvedEntry(e)) continue; // a manual write is one row by construction
    const k = sameEditKey(e);
    siblings.set(k, [...(siblings.get(k) ?? []), e.id]);
  }
  const byId = rowsById(entries);
  const dead = new Set<string>();
  const kill = (id: string): void => {
    dead.add(id);
    const target = byId.get(id);
    if (target) for (const s of siblings.get(sameEditKey(target)) ?? []) dead.add(s);
  };
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.id && dead.has(e.id)) continue; // this row was reversed — its own `reverts` is void
    if (e.reverts) kill(e.reverts);
  }
  return entries.filter((e) => !e.id || !dead.has(e.id));
}

/** The log's rows that have an id, by it. */
export const rowsById = (log: readonly ActionEntry[]): Map<string, ActionEntry> => new Map(log.flatMap((e) => (e.id ? [[e.id, e] as const] : [])));

/** The ids of rows the LOG says are already reversed — everything `liveActions` dropped.
 *
 *  History greys a row on two independent facts and they are not the same question. The
 *  document answers "can this still be inverted" (computeRevert against the live taus); the
 *  LOG answers "has someone already undone this". A row reversed by a live reverter often
 *  still passes the document test — reverting a cut whose material is back can look like a
 *  perfectly computable restore — so offering ↩ on it would apply a second, redundant
 *  compensating edit. One notion of "already reversed", the same one `newestUndoable` uses. */
export function reversedIds(entries: ActionEntry[]): Set<string> {
  const live = new Set(liveActions(entries).map((e) => e.id));
  return new Set([...rowsById(entries).keys()].filter((id) => !live.has(id)));
}

/** The greying reason for a log-reversed row. Deliberately not a computeRevert refusal string:
 *  the document has no objection, the history does, and ⌘⇧Z (or ↩ on the reverting row) is the
 *  way back. */
export const REVERSED_IN_LOG = "already undone — redo it, or revert the row that undid it";

/** The lanes a row's revert may actually touch — the shared answer for "is there an inverse
 *  here", asked by the availability gate below and by `computeRevert` itself.
 *
 *  A FINDING-ATTRIBUTED row re-filters the write's lanes by its own finding span, because the
 *  resolved diff hands every finding that vanished in the relint a row carrying the WHOLE
 *  write's lanes — including findings nowhere near the edit (live on a real episode: a restore at 600s
 *  was attributed to a continuer at 544s and a tight seam at 510s). Reverting a whole write
 *  from such a row would be wrong, so `computeRevert` refuses it. This has to be the gate's
 *  question too: asking the easier "does `applied` have anything in it" let those rows reach
 *  ⌘Z, which then refused on every press with no way past them — the availability gate and the
 *  handler disagreeing, the exact split the log-derived `avail` exists to prevent.
 *
 *  A manual row's action IS the whole write, so its lanes always attribute. */
export function attributableLanes(entry: ActionEntry): AppliedLane[] | null {
  const lanes = entry.applied;
  if (!lanes || lanes.length === 0) return null;
  if (!isResolvedEntry(entry)) return lanes;
  const out = lanesOfFinding(lanes, entry);
  return out.length > 0 ? out : null;
}

/** Of the parts of a document, those that are a composition's: its clips, and the layers pinned to it. */
const COMP_PARTS: ReadonlySet<unknown> = new Set(["compositions", "pinScenes", "validity"]);
/** The compositions a row was aimed at: its lanes say (a lane on a composition clip names it), or, of a row held as
 *  parts of the document, the parts. A row with none edited the sequence or a track, which no rebuild replaces. */
export function compsOf(e: Pick<ActionEntry, "applied" | "inverse" | "comp">): string[] {
  if (!e.applied?.length && e.comp && e.inverse?.length && e.inverse.every((x) => x.type === "swapParts" && x.parts.every((p) => COMP_PARTS.has(p.at[0] ?? "")))) return [e.comp];
  return [...new Set((e.applied ?? []).flatMap((l) => (l.comp ? [l.comp] : [])))];
}

/** Asked by what ⌘Z may offer (`invertible`) and by what carries it out (revert.ts `computeRevert`), so
 *  the two cannot answer differently. A spread's plan goes before its lanes: those describe the shift of
 *  the composition's clips its silence caused (dozens of cut and restore pairs), so inverting them cuts
 *  the composition instead. */
export function reversalOf(e: ActionEntry): Reversal {
  if (e.spread) return { by: "spread", plan: e.spread };
  if (e.spreadRedo) return { by: "respread", plan: e.spreadRedo };
  if (e.uninvertible) return { by: "none", reason: e.uninvertible };
  if (e.inverse?.length) return { by: "edits", edits: e.inverse };
  const lanes = attributableLanes(e);
  if (lanes?.length) return { by: "lanes", lanes };
  return { by: "none", reason: e.applied?.length ? "the edit that cleared this was made somewhere else: undo that edit by its own row" : "recorded before revert support (no applied data) — use undo" };
}

/** Can ⌘Z offer this row? One that says something happened without saying what is a hole, and offering
 *  it would only produce a guaranteed refusal; the ↩ button shows the reason instead. */
const invertible = (e: ActionEntry): boolean => Boolean(e.id) && reversalOf(e).by !== "none";

/** Did a page of the editor's make it, by what the row says? */
const byEditor = (e: ActionEntry): boolean => e.maker === "editor";

/** The row ⌘Z should reverse: the editor's newest live row that undo did not itself create. A command's row is
 *  passed over, wherever it lies: the person at the keys did not make it.
 *
 *  Skipping `via: "undo"` rows is what makes ⌘Z ⌘Z undo TWO edits instead of undoing and
 *  redoing. Rows with no `applied` data are skipped too — there is no inverse to compute, so
 *  offering them would only produce a guaranteed refusal. */
export function newestUndoable(entries: ActionEntry[]): ActionEntry | undefined {
  const live = liveActions(entries);
  for (let i = live.length - 1; i >= 0; i--) {
    if (live[i].via !== "undo" && byEditor(live[i]) && invertible(live[i])) return live[i];
  }
  return undefined;
}

/** The row ⌘⇧Z should reverse: the newest live row that undo DID create. Reversing an undo is
 *  what redo means, so redo needs no mechanism of its own — same compensating-edit path, one
 *  step further along the same log. */
export function newestRedoable(entries: ActionEntry[]): ActionEntry | undefined {
  const live = liveActions(entries);
  for (let i = live.length - 1; i >= 0; i--) {
    if (live[i].via === "undo" && byEditor(live[i]) && invertible(live[i])) return live[i];
  }
  return undefined;
}

/** The rows that are one undo with `target`, itself among them: an undo of several edits is one thing done, so a key
 *  takes back all of it. Any other row is by itself. */
export function undoneWith(entries: ActionEntry[], target: ActionEntry): ActionEntry[] {
  const id = target.reverts && target.runStamp?.id;
  return id ? liveActions(entries).filter((e) => e.reverts && e.runStamp?.id === id) : [target];
}

/** The rows of the sequence twin `scope` names (lib/sequence-twins.ts): one recorded in another twin is
 *  not this one's to list, undo or revert. A row that names no sequence, from a project with no twins,
 *  is everybody's. No scope: all of them. */
export function rowsInScope(entries: ActionEntry[], scope: SequenceScope | undefined): ActionEntry[] {
  if (!scope) return entries;
  return entries.filter((e) => !e.sequence || e.sequence.some((id) => scope.sequenceRefIds.includes(id)));
}

/** Whether ⌘Z / ⌘⇧Z have anything to act on — the question the toolbar buttons ask.
 *
 *  It is the same question `/undo` and `/redo` themselves ask (they call the two functions
 *  above), asked one step earlier, so the gate cannot disagree with the handler. It used to be
 *  answered by the in-memory snapshot stack depths instead, which got it wrong in both
 *  directions: a log-driven undo runs through `applyBatchEdits`, which clears the redo stack, so
 *  ⌘⇧Z died after the first real ⌘Z; and a fresh server starts with empty stacks, so ⌘Z was dead
 *  after a restart no matter how many undoable rows the log held. */
export function editAvailability(entries: ActionEntry[]): { undo: boolean; redo: boolean } {
  return { undo: Boolean(newestUndoable(entries)), redo: Boolean(newestRedoable(entries)) };
}

/** The three writes that REVERSE an existing row: ⌘Z, ⌘⇧Z, and ↩ on a History row. */
export type ReversalKind = "undo" | "redo" | "revert";

/** Why a reversal must refuse while the head has diverged — null when it may proceed.
 *
 *  All three reversals pick their target from the action log, re-read fresh off disk, and
 *  compute the inverse against the server's IN-MEMORY project. Those two agree right up until
 *  something else commits to the project: the log then carries the foreign writer's newest rows
 *  while the in-memory document still predates them. `newestUndoable` picks a row describing an
 *  edit this document has never seen, and the inverse is computed against the wrong base —
 *  measured 2026-07-29, where a CLI commit mid-session made ⌘Z refuse twice with a track-path
 *  reason on a comp-lane row. The head poll already tells the client to reload (a blocking
 *  modal); this is the server-side backstop for the same fact, because the client is not the
 *  only caller. Forward edits are deliberately NOT guarded here — they are computed against the
 *  in-memory document and describe themselves, so they carry no dependency on the log. */
export function staleHeadRefusal(kind: ReversalKind, headDiverged: boolean): string | null {
  if (!headDiverged) return null;
  const verb = kind === "undo" ? "undoing" : kind === "redo" ? "redoing" : "reverting";
  return `${kind}: this project changed in Descript — reload before ${verb}`;
}

/** A `computeRevert` refusal, carrying WHICH row was refused.
 *
 *  The reason alone names a code path ("track restore needs …"), not a row, so a refusal on a
 *  row the caller never asked about — undo picks its own target — reads as a refusal of
 *  whatever History happened to be showing. That misattribution cost two wrong diagnoses of the
 *  divergence bug above. */
export function reversalRefusal(kind: ReversalKind, target: ActionEntry | null | undefined, reason?: string): string {
  const which = target ? ` [row ${target.id ?? "unidentified"} · ${target.op}]` : "";
  return `${kind}: ${reason ?? "no inverse available"}${which}`;
}
