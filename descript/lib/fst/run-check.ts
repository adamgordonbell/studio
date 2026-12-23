/**
 * fst/run-check.ts — the undo self-check: did undoing a whole run give the text back?
 *
 * An undo can put every track clip back to the bit and still leave the stored sequence text
 * different from before the run: the undo re-merges only the spans around the words it
 * restored, so words that something else re-merged in between (a full rebuild, a span repair)
 * stay as that left them. Neither the episode chain check (it compares words, not breaks or
 * punctuation) nor lint sees it. So when a run is applied, a fingerprint of the document's
 * text as it stood BEFORE the run goes on its first row (`RunStamp`): a hash of the track
 * clips, of each sequence's text and of each composition's text, with word counts so a
 * mismatch can say how far off it is. When the whole run has been undone, the document is
 * fingerprinted again and compared (`selfCheckRun`); a difference fails loudly.
 *
 * The comparison is only fair when nothing done after the run is still in effect. Later work
 * on a composition leaves the tracks and the sequence comparable (and the other compositions);
 * later work on a track or the sequence leaves nothing comparable, and the check says it was
 * skipped and why rather than crying wolf.
 *
 * A rewrite of the stored sequence text after the run (a full rebuild and the like, read from
 * the project's commit log: `rewritesSince`) means the undo cannot be exact, and the revert
 * command refuses it unless told to go ahead (cli/revert.ts).
 */

import type { ResolvedProject } from "../types.js";
import { liveActions, newActionId, rowsById, type ActionEntry } from "./resolved.js";
import { SEQUENCE_REWRITE_NOTES } from "./fix-ops.js";
import { mainLine, type LogView } from "../commit-log.js";
import { parseCommitNote } from "../commit-note.js";
import { sequenceLabel } from "../doc-helpers.js";

/** A text's fingerprint: its hash and how many words (or clips) it has. */
export type Print = [hash: string, count: number];

/** The fingerprint of a document's text layers. */
export interface TextPrints {
  /** every track's clips: id, source, offset, duration, gain, speed, text, in order */
  tracks: Print;
  /** each sequence's stored text, by sequence label */
  seq: Record<string, Print>;
  /** each composition's text, by composition name */
  comps: Record<string, Print>;
}

/** What a run's rows carry: which run they belong to, and (on its first row) the document's
 *  fingerprint before the run. */
export interface RunStamp {
  id: string;
  pre?: TextPrints;
}

/** 53-bit string hash (cyrb53), hex. Not cryptographic; it only has to notice a change. */
function hash53(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
}

const wordsText = (ws: { formatted: string; trailing: string }[]): string => ws.map((w) => w.formatted + w.trailing).join("");

export function textPrints(p: ResolvedProject): TextPrints {
  const clips = p.tracks.map((t) =>
    t.scene.timeline.superTau.taus.map((x) => [x.id, x.audioSegment?.mediaRefId, x.audioSegment?.offset, x.audioSegment?.duration, x.audioSegment?.gain, x.audioSegment?.speed, x.text?.string]),
  );
  const seq: Record<string, Print> = {};
  for (const s of p.sequences) seq[sequenceLabel(s)] = [hash53(wordsText(s.formattedWords)), s.formattedWords.length];
  const comps: Record<string, Print> = {};
  for (const c of p.compositions) {
    const name = c.composition.name ?? c.composition.id ?? "?";
    comps[name] = [hash53(wordsText(c.formattedWords)), c.formattedWords.length];
  }
  return { tracks: [hash53(JSON.stringify(clips)), clips.reduce((n, t) => n + t.length, 0)], seq, comps };
}

/** Mark `rows` as one run applied to `pre`: a fresh run id on every row, the fingerprint on
 *  the first. Returns the rows (the same objects). */
export function stampRun<T extends ActionEntry>(rows: T[], pre: ResolvedProject, id: string = newActionId()): T[] {
  if (rows.length === 0) return rows;
  const prints = textPrints(pre);
  rows.forEach((r, i) => (r.runStamp = i === 0 ? { id, pre: prints } : { id }));
  return rows;
}

export type SelfCheck =
  | { status: "ok"; checked: string[]; partial?: string }
  | { status: "mismatch"; differs: string[]; checked: string[]; partial?: string }
  | { status: "skipped"; why: string };

/** Why a check of a run not wholly undone compared only some layers: its rows still applied. */
const NOT_WHOLLY = "the run is not wholly undone";

/** The layers that differ between two fingerprints, each said in words. `only` limits the
 *  comparison (null = all of them). */
function differences(pre: TextPrints, now: TextPrints, only: { tracks: boolean; seq: boolean; comps: Set<string> | "all" }): { differs: string[]; checked: string[] } {
  const differs: string[] = [];
  const checked: string[] = [];
  const say = (what: string, a: Print | undefined, b: Print | undefined, unit: string) => {
    checked.push(what);
    if (!a || !b) differs.push(`${what}: ${a ? "gone" : "new"} since the run`);
    else if (a[0] !== b[0]) differs.push(`${what}: differs from before the run (${a[1]} ${unit} before, ${b[1]} now${a[1] === b[1] ? ": same count, different words, breaks or punctuation" : ""})`);
  };
  if (only.tracks) say("track clips", pre.tracks, now.tracks, "clips");
  if (only.seq) for (const k of new Set([...Object.keys(pre.seq), ...Object.keys(now.seq)])) say(`sequence "${k}" text`, pre.seq[k], now.seq[k], "words");
  for (const k of new Set([...Object.keys(pre.comps), ...Object.keys(now.comps)])) {
    if (only.comps === "all" || only.comps.has(k)) say(`composition "${k}" text`, pre.comps[k], now.comps[k], "words");
  }
  return { differs, checked };
}

/** Rows of a run, in log order. */
export const rowsOfRun = (log: ActionEntry[], runId: string): ActionEntry[] => log.filter((e) => e.runStamp?.id === runId);

/**
 * After an undo: is run `runId` wholly undone, and if so is the text back as it was?
 *
 * `log` is the action log INCLUDING the reverting rows of the undo just made (or with those
 * rows' targets otherwise dead). `barrier`, when set, is a sequence-text rewrite since the run
 * (`rewritesSince`): the check is then skipped with that as the reason, since the undo cannot
 * be exact past it.
 *
 * `partial`: a run some of whose rows are still applied (their undo was refused) is compared
 * on the layers the undo did give back wholly, where that is well defined: when every row
 * still applied is on compositions only, the tracks, the sequence text and each composition
 * none of those rows is on. A row still applied on a track or the sequence leaves nothing to
 * compare. Without `partial` such a run is skipped.
 */
export function selfCheckRun(project: ResolvedProject, log: ActionEntry[], runId: string, opts: { barrier?: string; partial?: boolean } = {}): SelfCheck {
  const rows = rowsOfRun(log, runId);
  const pre = rows.find((r) => r.runStamp?.pre)?.runStamp?.pre;
  if (!pre) return { status: "skipped", why: "the run's rows carry no fingerprint (recorded before the self-check)" };
  const live = liveActions(log);
  const liveIds = new Set(live.map((e) => e.id));
  const still = rows.filter((r) => r.id && liveIds.has(r.id));
  if (still.length && !opts.partial) return { status: "skipped", why: NOT_WHOLLY };
  if (opts.barrier) return { status: "skipped", why: `not exact past ${opts.barrier}` };
  const isWide = (e: ActionEntry): boolean => {
    const lanes = e.applied ?? [];
    return lanes.length === 0 || !!e.inverse || !!e.spread || !!e.spreadRedo || lanes.some((l) => !l.comp);
  };
  if (still.some(isWide)) return { status: "skipped", why: `${NOT_WHOLLY} (${still.length} of ${rows.length} row(s) still applied, on the tracks or the sequence)` };
  const compsOf = (e: ActionEntry): string[] => (e.applied ?? []).flatMap((l) => l.comp ?? []);
  const stillComps = new Set(still.flatMap(compsOf));
  const partial = still.length ? `${NOT_WHOLLY} (${still.length} of ${rows.length} row(s) still applied${stillComps.size ? `, on ${[...stillComps].map((c) => `"${c}"`).join(", ")}` : ""}): only the layers it gave back wholly are compared` : undefined;
  // Later work still in effect: forward rows after the run's first row that nothing undid,
  // and undos of rows from before the run (those change the document too). A later run that
  // has itself been wholly undone is not in effect: its rows are dead, and its undo's rows
  // (reverting rows after this run's first) cancel with it, however they were recorded.
  const first = log.indexOf(rows[0]);
  const byId = rowsById(log);
  const runIds = new Set(rows.map((r) => r.id));
  const later = live.filter((e) => {
    if (log.indexOf(e) <= first || runIds.has(e.id)) return false;
    if (!e.reverts) return true;
    const target = byId.get(e.reverts);
    if (!target) return true; // an undo of a row the log no longer holds: cannot tell
    if (runIds.has(target.id)) return false; // this run's own undo
    // an undo (or redo) of later work nets out with it; an undo of a row from before the run
    // changed the document since the fingerprint
    return log.indexOf(target) < first;
  });
  // A row whose every lane is on a composition touched only those compositions. Anything else
  // (a track, the sequence, a stored inverse, no lanes) may have touched everything.
  const compsTouched = new Set<string>(stillComps);
  const wide = later.filter(isWide);
  if (wide.length) return { status: "skipped", why: `${describeLater(later, byId)}, on the tracks or the sequence` };
  for (const c of later.flatMap(compsOf)) compsTouched.add(c);
  const keep = new Set(Object.keys(pre.comps).filter((c) => !compsTouched.has(c)));
  const { differs, checked } = differences(pre, textPrints(project), { tracks: true, seq: true, comps: compsTouched.size ? keep : "all" });
  const note = partial ? { partial } : {};
  return differs.length ? { status: "mismatch", differs, checked, ...note } : { status: "ok", checked, ...note };
}

/** Later work still in effect, said as runs: "a later run (redact-bleeds, 5 rows) is still
 *  applied", "2 later runs (…; …) are still applied", "a later undo (of redact-bleeds, 3 rows)
 *  is still applied". Rows without a run id are grouped by op. */
export function describeLater(later: ActionEntry[], byId: Map<string, ActionEntry>): string {
  const groups = new Map<string, { undo: boolean; what: string; n: number }>();
  for (const e of later) {
    const target = e.reverts ? byId.get(e.reverts) : undefined;
    const key = e.reverts ? `undo:${target?.runStamp?.id ?? target?.op ?? "?"}` : `run:${e.runStamp?.id ?? e.op}`;
    const g = groups.get(key) ?? { undo: !!e.reverts, what: e.reverts ? `of ${target?.op ?? "a row no longer in the log"}` : e.op, n: 0 };
    g.n++;
    groups.set(key, g);
  }
  const say = (undo: boolean) => {
    const gs = [...groups.values()].filter((g) => g.undo === undo).map((g) => `${g.what}, ${g.n} row${g.n === 1 ? "" : "s"}`);
    const noun = undo ? "undo" : "run";
    return gs.length === 0 ? null : gs.length === 1 ? `a later ${noun} (${gs[0]})` : `${gs.length} later ${noun}s (${gs.join("; ")})`;
  };
  const parts = [say(false), say(true)].filter((x): x is string => !!x);
  const plural = parts.length > 1 || /^\d/.test(parts[0] ?? "");
  return `${parts.join(" and ")} ${plural ? "are" : "is"} still applied`;
}

/** One line (or a few) for a report. */
export function describeSelfCheck(c: SelfCheck): string {
  const part = c.status !== "skipped" && c.partial ? `\n  partial: ${c.partial}` : "";
  if (c.status === "ok") return `self-check: ok (${c.checked.length} text layer(s) as before the run)${part}`;
  if (c.status === "skipped") return `self-check: not run: ${c.why}`;
  return `SELF-CHECK FAILED: the undo did not give the text back.\n${c.differs.map((d) => `  ${d}`).join("\n")}${part}`;
}

/** A commit as `rewritesSince` reads it (lib/transport/history.ts's LogCommit shape). */
export interface NoteCommit {
  edit?: { message?: string };
  server?: { main?: boolean; timestamp?: string };
}

/**
 * The commits after `since` (ISO time) that rewrote stored sequence text at places no row
 * records (SEQUENCE_REWRITE_NOTES), as "`op` (time)". An earlier run's undo is not exact past
 * any of them. `cannotTell`: the log is partial, so there may be more than it shows.
 */
export function rewritesSince(log: LogView<NoteCommit>, since: string): { rewrites: string[]; cannotTell: boolean } {
  const out: string[] = [];
  for (const c of mainLine(log.commits)) {
    const t = c.server?.timestamp;
    if (!t || t <= since) continue;
    const ops = parseCommitNote(c.edit?.message)?.ops ?? [];
    const hit = ops.find((o) => SEQUENCE_REWRITE_NOTES.includes(o));
    if (hit) out.push(`\`${hit}\` (${t.slice(0, 16).replace("T", " ")})`);
  }
  return { rewrites: out, cannotTell: log.partial };
}
