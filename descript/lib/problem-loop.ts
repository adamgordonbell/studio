/**
 * problem-loop.ts — the decisions behind `descript problems fix` and `problems show`'s recheck,
 * apart from the server calls (cli/problems.ts). Pure.
 *
 *   suggest      the option a row itself points at, as the flag `problems resolve` takes
 *   planFix      which open rows `problems fix` applies (a one-step, mechanical option) and why
 *                the rest are left for a reader
 *   rowEdge      the clip edge a row is about (what `resolve --edge-to` moves)
 *   rowsAfter    after a write: which rows are gone, which are the same problem moved, which are new
 *   recheck      later, from what was remembered: is the row still there, and what rows sit near the spot now
 */

import type { CompT } from "./clock-types.js";
import { delta, knownRow } from "./fst/delta.js";
import { defaultSpread } from "./fst/row-offer.js";
import type { FindingRow } from "./fst/routes.js";
import type { CutFix, RowPolicy } from "./fst/row-policy.js";
import { onSpedClip } from "./fst/row-command.js";
import { SPED_WHY, type ClipLike } from "./fst/sped-clips.js";
import { movesCompete, movesOf, reasons } from "./fst/cut-rows.js";
import { probKey } from "./fst/row-list.js";
import { rowKey } from "./lint/finding-time.js";
import { currentRule } from "./lint/rule-names.js";
import { movesIn } from "./offer.js";

/** One Problems row under the id the command line gives it. */
export type IdRow = FindingRow & { id: string };

/** The finding a row's id is of: the part before the clip. */
const findingOf = (id: string): string => id.split("-")[0];

/** The findings that need more than their own name to tell their rows apart: on several rows now, or in
 *  `seen`, the ids given before (it stays apart when one row is the last one left). */
export function severalRows(rows: readonly FindingRow[], finding: (r: FindingRow) => string, seen: readonly string[] = []): Set<string> {
  const ids = rows.map(finding);
  return new Set([...ids.filter((id, i) => ids.indexOf(id) !== i), ...seen.filter((id) => id.includes("-")).map(findingOf)]);
}

/**
 * The ids of a list's rows, `finding(r)` naming the finding. A stretch of tape that a composition plays
 * twice is one finding on two rows (`several`), told apart by the clip each is heard in: numbered, the
 * third became the second as soon as the first was resolved, and `resolve a a-2` changed the wrong one.
 */
export function withIds(rows: readonly FindingRow[], finding: (r: FindingRow) => string, several: ReadonlySet<string>, clipOf: (r: FindingRow) => string | undefined): IdRow[] {
  const taken = new Set<string>();
  return rows.map((r) => {
    const id = finding(r);
    const own = several.has(id) ? `${id}-${letters(`${clipOf(r) ?? ""}|${r.rule === "tau-crosstalk" ? (r.mutes ?? []).map((m) => m.speaker).sort().join() : ""}`)}` : id;
    let free = own;
    for (let n = 2; taken.has(free); n++) free = `${own}-${n}`; // the same finding in the same clip, listed twice
    taken.add(free);
    return { ...r, id: free };
  });
}
/** Three letters out of a text. */
const letters = (text: string): string => {
  let h = 0;
  for (const c of text) h = (Math.imul(h, 31) + (c.codePointAt(0) ?? 0)) >>> 0;
  return Array.from({ length: 3 }, (_, k) => String.fromCharCode(97 + (Math.floor(h / 26 ** k) % 26))).join("");
};
/** Why no row has this id. */
export function noRow(id: string, rows: readonly IdRow[]): string {
  const its = rows.filter((r) => findingOf(r.id) === id).map((r) => r.id);
  return its.length ? `${id} is ${its.length === 1 ? "a row" : `${its.length} rows`} by now, one for each clip that plays it: ${its.join(", ")}` : `no row ${id}`;
}

/** An option of `problems resolve`: as it reads it, and as it is typed. */
type Choice = { option: Record<string, string>; flag: string };
type Suggestion = Choice & { why: string };
/** Each fix of a cut as the option `resolve` takes, when the row carries it. Any rule may offer an
 *  edge move. */
const CUT_FIX: Record<CutFix, (r: FindingRow) => Suggestion | undefined> = {
  "spread-out": (r) => r.spreadOut && { ...spreadChoice(r.spreadOut.first), why: `the other speaker's sound leaves the cut (+${r.spreadOut.d.toFixed(1)} s)` },
  "move-edge": (r) => r.moveEdge && { ...choice("move-edge"), why: `${r.moveEdge.why} (${movesIn(r.moveEdge) ? "−" : "+"}${r.moveEdge.by.toFixed(2)} s)` },
  mute: (r) => (r.rule === "tau-cut-sound" && r.redact && r.mutes?.[0] ? { ...choice("mute", r.mutes[0].speaker), why: `their sound at the cut is silenced on their own track (${(r.mutes[0].s1 - r.mutes[0].s0).toFixed(2)} s); no spread fits` } : undefined),
  "close-seam": (r) => (r.rule === "tau-cut-sound" && r.seamGap != null ? { ...choice("close-seam"), why: `the ${r.seamGap.toFixed(2)} s between the clips plays again and the cut is gone` } : undefined),
};

/** The option the row itself points at, as the flag `resolve` takes; undefined = listen and judge. Never a
 *  close that brings a removed word back: whether that word is wanted is a reader's to say. */
export function suggest(r: FindingRow, policy: RowPolicy): Suggestion | undefined {
  if (policy.speakerChoice === "ask" && r.rule === "tau-cut-sound" && (r.mutes?.length ?? 0) > 1) return undefined;
  for (const fix of policy.cutFixOrder) {
    const s = fix === "close-seam" && r.seamWords ? undefined : CUT_FIX[fix](r);
    if (s) return s;
  }
  const spread = policy.speakerChoice === "apply" ? defaultSpread(r) : null;
  if (!spread) return undefined;
  return { ...spreadChoice(spread.first), why: `${r.rule === "tau-tight-seam" ? "the smaller move" : "turn order"} (+${spread.d.toFixed(1)} s)` };
}

/** Why a row has no suggestion: what to pick, where the row itself can't. */
export function whyNone(r: FindingRow, policy: RowPolicy): string {
  const ask = policy.speakerChoice === "ask";
  const way = ask ? defaultSpread(r) : null;
  if (way) return `no automatic fix (it used to spread this one): which speaker gives way is yours to hear; use ${spreadFlag(way.first)} (${r.rule === "tau-tight-seam" ? "the smaller move" : "turn order"}, +${way.d.toFixed(1)} s) or the other way`;
  if (ask && r.rule === "tau-cut-sound" && r.mutes && r.mutes.length > 1) return `no automatic fix: use ${r.mutes.map((m) => muteFlag(m.speaker)).join(" or ")}`;
  if (r.seamWords) return `no automatic fix: closing the seam (--close-seam) brings back “${r.seamWords}”, which was cut`;
  return "no one-step option: read it (`problems show`) and choose";
}

/** A flag and its value as typed at a shell: a speaker's name can have a space in it. */
const choice = (name: string, value = ""): Choice => ({
  option: { [name]: value },
  flag: `--${name}${value === "" ? "" : ` ${/^[\w.-]+$/.test(value) ? value : `"${value}"`}`}`,
});
const spreadChoice = (first: string): Choice => choice("spread", `${first}-first`);
export const spreadFlag = (first: string): string => spreadChoice(first).flag;
export const muteFlag = (speaker: string): string => choice("mute", speaker).flag;

export interface FixPlan {
  apply: ({ id: string } & Suggestion)[];
  skip: { id: string; why: string }[];
  /** how many of `skip` have a spread to pick that `fix` used to apply by itself */
  picks: number;
}
/** `problems fix`: every open row whose own suggestion is one mechanical step (an edge move, a mute,
 *  a seam close, a spread out of a cut). The rest need reading and listening, and so does a cut whose
 *  findings point at different moves (cut-rows.ts). `meant`: the findings asked for. */
export function planFix(rows: readonly IdRow[], policy: RowPolicy, clips: readonly ClipLike[], meant: (r: IdRow) => boolean = () => true): FixPlan {
  const plan: FixPlan = { apply: [], skip: [], picks: 0 };
  for (const row of rows) for (const r of reasons(row).filter(meant)) {
    if (r.resolved || r.ignored) continue;
    const s = suggest(r, policy);
    if (s && r.rule === "tau-run-on") plan.skip.push({ id: r.id, why: `no automatic fix: how long to pause between two thoughts is yours to hear (${s.flag}: ${s.why})` });
    else if (s?.option["move-edge"] !== undefined && movesCompete(row)) plan.skip.push({ id: r.id, why: `no automatic fix: this cut has two different moves, and which sounds right is yours to hear: ${movesOf(row).map((m) => `${m.of.id} ${m.move.edge} ${m.move.why}`).join("; or ")}` });
    else if (s && policy.spedClip === "refuse" && onSpedClip(r, clips)) plan.skip.push({ id: r.id, why: SPED_WHY });
    else if (s) plan.apply.push({ id: r.id, ...s });
    else {
      plan.skip.push({ id: r.id, why: whyNone(r, policy) });
      if (policy.speakerChoice === "ask" && defaultSpread(r)) plan.picks++;
    }
  }
  return plan;
}

/** The clip edge a row is about: its ready-made move's, else the cut's. */
export function rowEdge(r: FindingRow): { tauId: string; edge: "start" | "end" } | undefined {
  if (r.moveEdge) return { tauId: r.moveEdge.tauId, edge: r.moveEdge.edge };
  const edge = r.cutEdge ?? r.seamEdge;
  return r.tauId && edge ? { tauId: r.tauId, edge } : undefined;
}

/** What `problems` remembers of a row it has seen, to find the spot again once the row is gone. */
export interface Seen {
  compTime: CompT | null;
  tauId?: string;
  edge?: "start" | "end";
  rule: string;
  /** what it said, without its time */
  message: string;
  /** its `probKey` (until 2026-12 its `rowKey`); absent on a record from before the time left the message */
  key?: string;
  /** when `problems` first saw the row, and last saw it open (ms) */
  first?: number;
  last?: number;
}
/** The record of a row seen now, carrying forward when it was first seen and last seen open. */
export const seenOf = (r: FindingRow, prev: Seen | undefined, now: number): Seen => ({
  compTime: r.compTime ?? null,
  ...rowEdge(r),
  rule: r.rule,
  message: saidOf(r),
  key: probKey(r),
  first: prev?.first ?? now,
  last: r.resolved || r.ignored ? prev?.last : now,
});
/** The rows known before a row was changed: first seen no later than it was last seen open. A row
 *  first seen after that is one the change made. */
export function knownBefore(seen: Record<string, Seen>, id: string): Set<string> {
  const t = seen[id]?.last;
  return knownOf(Object.entries(seen).filter(([, v]) => t == null || (v.first ?? 0) <= t));
}
/** The ids and the keys (`probKey`) of rows seen, for `recheck`'s `known`. An info row's id can move
 *  with a nearby edit (its nearest composition point moves) while it is about the same
 *  thing; it is not new. */
export function knownOf(seen: [string, Seen][]): Set<string> {
  return new Set(seen.flatMap(([k, v]) => [k, v.key ?? rowKey({ rule: v.rule, message: v.message })]));
}
/** Is a row one of those, or about what one of them was about? (`rowKey`: in a record of the old form) */
export const isKnown = (known: ReadonlySet<string>, r: IdRow): boolean => [r.id, probKey(r), rowKey(r)].some((k) => known.has(k));
/** What a row says, for a line that gives its place some other way. */
export const saidOf = (r: { said?: string; message: string }): string => r.said ?? r.message;

/** s — an open row of the same rule this close to a changed row's spot is the same problem still
 *  there (a move too small to clear it gives the row a new id), not a fix. */
export const SAME_SPOT_S = 0.3;
/** A row with a place in the composition. */
type PlacedRow = Placed<IdRow>;
type Placed<R> = R extends unknown ? Omit<R, "compTime"> & { compTime: CompT } : never;
const isPlaced = (r: IdRow): r is PlacedRow => r.compTime != null;

/** The open row, if any, that is `r`'s problem still at its spot after a change. */
export function stillThere(rule: string, at: CompT | null, all: readonly IdRow[], exceptId?: string): PlacedRow | undefined {
  if (at == null) return undefined;
  return all.filter(isPlaced).find((x) => x.id !== exceptId && x.rule === currentRule(rule) && !x.resolved && !x.ignored && Math.abs(x.compTime - at) <= SAME_SPOT_S);
}

/** s — rows this close (composition time) to a rechecked spot are listed with it. */
export const NEAR_S = 3;

const isOpen = (r: IdRow): boolean => !r.resolved && !r.ignored;

/** What a write did to a composition's rows. `spotNow`: where a row's spot plays after it. A row that is gone
 *  while the write made one of its rule at the same spot is not fixed: its problem moved there. */
export async function rowsAfter(before: readonly IdRow[], after: readonly IdRow[], asked: readonly IdRow[], spotNow: (r: IdRow) => Promise<CompT | null>): Promise<{
  /** the rows asked for, and any other whose problem only moved */
  asked: { row: IdRow; state: "fixed" | "not fixed" | "ignored" | "open again"; now?: IdRow }[];
  made: IdRow[];
  cleared: IdRow[];
  open: number;
}> {
  const open = after.filter(isOpen), meant = new Set(asked.map((r) => r.id));
  const { gone, made } = delta(before.filter(isOpen), open, knownRow);
  const here = new Map(delta(asked, [...open, ...after.filter((r) => !isOpen(r))], knownRow).still.map((s) => [s.was, s.now]));
  const out: Awaited<ReturnType<typeof rowsAfter>>["asked"] = [];
  for (const row of [...asked, ...gone.filter((r) => r.tier !== "info" && !meant.has(r.id))]) {
    const me = here.get(row);
    const now = me && isOpen(me) ? me : stillThere(row.rule, await spotNow(row), made);
    if (me?.ignored) out.push({ row, state: "ignored" });
    else if (now) out.push({ row, state: row.ignored && now === me ? "open again" : "not fixed", now });
    else if (meant.has(row.id)) out.push({ row, state: "fixed" });
  }
  const told = new Set(out.flatMap((s) => [s.row.id, ...(s.now ? [s.now.id] : [])]));
  return { asked: out, made: made.filter((r) => !told.has(r.id)), cleared: gone.filter((r) => !told.has(r.id)), open: open.length };
}

/** After a change: the row's state and the open rows around its spot (`known` = ids seen before,
 *  so a row the change made is marked new). `at` is where the spot plays now. */
export function recheck(id: string, at: CompT | null, all: readonly IdRow[], known: ReadonlySet<string>, rule?: string): string[] {
  const me = all.find((r) => r.id === id);
  const out: string[] = [];
  const was = me?.rule ?? rule;
  const same = (!me || me.resolved) && was ? stillThere(was, at, all, id) : undefined;
  const moved = (r: PlacedRow, digits: number) => { const d = r.compTime - (at ?? 0); return (d >= 0 ? "+" : "−") + Math.abs(d).toFixed(digits); };
  if (same) out.push(`NOT fixed: ${same.id} is the same problem at this spot now (the change moved it ${moved(same, 2)} s): ${saidOf(same)}`);
  else if (!me) out.push(`fixed: no row at this edge now (${id} is gone from the lint)`);
  else if (me.resolved) out.push(`fixed: ${id} is in the resolved log`);
  else if (me.ignored) out.push(`${id} is ignored`);
  if (at == null) return out;
  const near = all.filter(isPlaced).filter((r) => r.id !== id && r !== same && !r.resolved && !r.ignored && Math.abs(r.compTime - at) <= NEAR_S);
  if (!near.length) out.push(`no other open row within ${NEAR_S} s of it`);
  // nothing remembered yet: nothing can be called new
  const isNew = (r: IdRow) => known.size > 0 && !isKnown(known, r);
  for (const r of near) out.push(`  ${isNew(r) ? "NEW " : "near"}  ${r.id}  ${moved(r, 1)} s  ${saidOf(r)}`);
  if (near.some(isNew)) out.push(`a NEW row is one the change made (the problem moved): \`problems show <id>\` it`);
  return out;
}
