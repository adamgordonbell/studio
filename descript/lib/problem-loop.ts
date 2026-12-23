/**
 * problem-loop.ts — the decisions behind `descript problems fix` and `problems show`'s recheck,
 * apart from the server calls (cli/problems.ts). Pure.
 *
 *   suggest      the option a row itself points at, as the flag `problems resolve` takes
 *   planFix      which open rows `problems fix` applies (a one-step, mechanical option) and why
 *                the rest are left for a reader
 *   rowEdge      the clip edge a row is about (what `resolve --edge-to` moves)
 *   recheck      after a change: is the row still there, and what rows sit near the spot now
 */

import type { CompT, SeqT, TrackT } from "./clock-types.js";
import type { TrackName } from "./id-types.js";
import type { RawSpans } from "./fst/finding-id.js";
import { defaultSpread } from "./fst/row-offer.js";
import type { CutFix, RowPolicy } from "./fst/row-policy.js";
import { onSpedClip } from "./fst/row-command.js";
import { SPED_WHY, type ClipLike } from "./fst/sped-clips.js";
import { rowKey, type FindingTime } from "./lint/finding-time.js";
import { currentRule } from "./lint/rule-names.js";
import { movesIn, type MoveEdgeOffer, type SpreadOffer, type SpreadOutOffer } from "./offer.js";

/** A span on a speaker's own track (`seq` its sequence twin). */
export interface Span {
  speaker: TrackName;
  s0: TrackT;
  s1: TrackT;
  seq?: [SeqT, SeqT];
}
/** One Problems row as `/lint` serves it (the fields the command line reads). */
export interface Row {
  rule: string;
  severity?: string;
  /** the row as one line, time first */
  message: string;
  /** the same without the time; absent on a resolved row recorded before the two were kept apart */
  said?: string;
  /** the time, with its clock */
  at?: FindingTime;
  tier?: string;
  ignored?: boolean;
  resolved?: boolean;
  compTime?: CompT | null;
  compTimeEnd?: CompT | null;
  srcStart?: number;
  srcEnd?: number;
  spanClock?: string;
  speaker?: string;
  text?: string;
  /** tau-filler: someone else is talking over it */
  otherTalking?: boolean;
  mutes?: Span[];
  spreads?: SpreadOffer[];
  turn?: string;
  turnSub?: string;
  turnFirst?: string;
  overlap?: number;
  gap?: number;
  // cuts through a sound (tau-cut-sound): the span is on the sliced speaker's own track, `spanSeq` the same in sequence time
  spanSeq?: [SeqT, SeqT];
  tauId?: string;
  redact?: boolean;
  cutDb?: number;
  /** tau-cut-sound: which edge of its clip the cut is */
  cutEdge?: "start" | "end";
  seamGap?: number;
  seamEdge?: "start" | "end";
  /** tau-cut-sound: why the rule offered no move / spread / mute */
  refused?: { move?: string[]; spread?: string; mute?: string };
  // tau-silence: the whole quiet run and what trimming it saves; tau-filler: the cut span on the clip's clock
  runStart?: number;
  runEnd?: number;
  /** its place on the tracks' own recordings: tau-silence (sent back with a trim), tau-crosstalk */
  raw?: RawSpans;
  savedS?: number;
  durationS?: number;
  seqStart?: number;
  seqEnd?: number;
  refId?: string;
  /** tau-filler: its removal tier; tau-crosstalk: "crosstalk" or "continuer" */
  category?: string;
  /** a ready-made trim that fixes the row (out to the breath / the dip) */
  moveEdge?: MoveEdgeOffer;
  /** tau-cut-sound: the spread that takes the other speaker's sound out of the cut */
  spreadOut?: SpreadOutOffer;
}
export type IdRow = Row & { id: string };

type Suggestion = { flag: string; why: string };
/** Each fix of a cut as the option `resolve` takes, when the row carries it. Any rule may offer an
 *  edge move. */
const CUT_FIX: Record<CutFix, (r: Row) => Suggestion | undefined> = {
  "spread-out": (r) => r.spreadOut && { flag: spreadFlag(r.spreadOut.first), why: `the other speaker's sound leaves the cut (+${r.spreadOut.d.toFixed(1)} s)` },
  "move-edge": (r) => r.moveEdge && { flag: "--move-edge", why: `${r.moveEdge.why} (${movesIn(r.moveEdge) ? "−" : "+"}${r.moveEdge.by.toFixed(2)} s)` },
  mute: (r) => (r.rule === "tau-cut-sound" && r.redact && r.mutes?.[0] ? { flag: muteFlag(r.mutes[0].speaker), why: `their sound at the cut is silenced on their own track (${(r.mutes[0].s1 - r.mutes[0].s0).toFixed(2)} s); no spread fits` } : undefined),
  "close-seam": (r) => (r.rule === "tau-cut-sound" && r.seamGap != null ? { flag: "--close-seam", why: `the ${r.seamGap.toFixed(2)} s between the clips plays again and the cut is gone` } : undefined),
};

/** The option the row itself points at, as the flag `resolve` takes; undefined = listen and judge. */
export function suggest(r: Row, policy: RowPolicy): Suggestion | undefined {
  if (policy.speakerChoice === "ask" && r.rule === "tau-cut-sound" && (r.mutes?.length ?? 0) > 1) return undefined;
  for (const fix of policy.cutFixOrder) {
    const s = CUT_FIX[fix](r);
    if (s) return s;
  }
  const spread = policy.speakerChoice === "apply" ? defaultSpread(r) : null;
  if (!spread) return undefined;
  return { flag: spreadFlag(spread.first), why: `${r.rule === "tau-tight-seam" ? "the smaller move" : "turn order"} (+${spread.d.toFixed(1)} s)` };
}

/** Why a row has no suggestion: what to pick, where the row itself can't. */
export function whyNone(r: Row, policy: RowPolicy): string {
  const ask = policy.speakerChoice === "ask";
  const way = ask ? defaultSpread(r) : null;
  if (way) return `no automatic fix (it used to spread this one): which speaker gives way is yours to hear; use ${spreadFlag(way.first)} (${r.rule === "tau-tight-seam" ? "the smaller move" : "turn order"}, +${way.d.toFixed(1)} s) or the other way`;
  if (ask && r.rule === "tau-cut-sound" && r.mutes && r.mutes.length > 1) return `no automatic fix: use ${r.mutes.map((m) => muteFlag(m.speaker)).join(" or ")}`;
  return "no one-step option: read it (`problems show`) and choose";
}

/** A flag and its value as typed at a shell: a speaker's name can have a space in it. */
const flag = (name: string, value: string): string => `--${name} ${/^[\w.-]+$/.test(value) ? value : `"${value}"`}`;
export const spreadFlag = (first: string): string => flag("spread", `${first}-first`);
export const muteFlag = (speaker: string): string => flag("mute", speaker);
/** A suggestion's flag as the options `resolve` takes. */
export function flagOptions(typed: string): Record<string, string> {
  const [, name, value = ""] = /^--(\S+)(?:\s+(.*))?$/.exec(typed) ?? [];
  if (!name) throw new Error(`not a flag: ${typed}`);
  return { [name]: value.replace(/^"(.*)"$/, "$1") };
}

export interface FixPlan {
  apply: { id: string; flag: string; why: string }[];
  skip: { id: string; why: string }[];
  /** how many of `skip` have a spread to pick that `fix` used to apply by itself */
  picks: number;
}
/** `problems fix`: every open row whose own suggestion is one mechanical step (an edge move, a mute,
 *  a seam close, a spread out of a cut). The rest need reading and listening. */
export function planFix(rows: readonly IdRow[], policy: RowPolicy, clips: readonly ClipLike[]): FixPlan {
  const plan: FixPlan = { apply: [], skip: [], picks: 0 };
  for (const r of rows) {
    if (r.resolved || r.ignored) continue;
    const s = suggest(r, policy);
    if (s && policy.spedClip === "refuse" && onSpedClip(r, clips)) plan.skip.push({ id: r.id, why: SPED_WHY });
    else if (s) plan.apply.push({ id: r.id, flag: s.flag, why: s.why });
    else {
      plan.skip.push({ id: r.id, why: whyNone(r, policy) });
      if (policy.speakerChoice === "ask" && defaultSpread(r)) plan.picks++;
    }
  }
  return plan;
}

/** The clip edge a row is about: its ready-made move's, else the cut's. */
export function rowEdge(r: Row): { tauId: string; edge: "start" | "end" } | undefined {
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
  /** its `rowKey`; absent on a record from before the time left the message (the two were one then) */
  key?: string;
  /** when `problems` first saw the row, and last saw it open (ms) */
  first?: number;
  last?: number;
}
/** The record of a row seen now, carrying forward when it was first seen and last seen open. */
export const seenOf = (r: Row, prev: Seen | undefined, now: number): Seen => ({
  compTime: r.compTime ?? null,
  ...rowEdge(r),
  rule: r.rule,
  message: saidOf(r),
  key: rowKey(r),
  first: prev?.first ?? now,
  last: r.resolved || r.ignored ? prev?.last : now,
});
/** The rows known before a row was changed: first seen no later than it was last seen open. A row
 *  first seen after that is one the change made. */
export function knownBefore(seen: Record<string, Seen>, id: string): Set<string> {
  const t = seen[id]?.last;
  return knownOf(Object.entries(seen).filter(([, v]) => t == null || (v.first ?? 0) <= t));
}
/** The ids and the keys (`rowKey`) of rows seen, for `recheck`'s `known`. An info row's id can move
 *  with a nearby edit (its nearest composition point moves) while it says the same thing of the same
 *  place in the sequence; it is not new. */
export function knownOf(seen: [string, Seen][]): Set<string> {
  return new Set(seen.flatMap(([k, v]) => [k, v.key ?? rowKey({ rule: v.rule, message: v.message })]));
}
/** What a row says, for a line that gives its place some other way. */
export const saidOf = (r: { said?: string; message: string }): string => r.said ?? r.message;

/** s — an open row of the same rule this close to a changed row's spot is the same problem still
 *  there (a move too small to clear it gives the row a new id), not a fix. */
export const SAME_SPOT_S = 0.3;
/** A row with a place in the composition. */
interface PlacedRow extends IdRow { compTime: CompT }
const isPlaced = (r: IdRow): r is PlacedRow => r.compTime != null;

/** The open row, if any, that is `r`'s problem still at its spot after a change. */
export function stillThere(rule: string, at: CompT | null, all: readonly IdRow[], exceptId?: string): PlacedRow | undefined {
  if (at == null) return undefined;
  return all.filter(isPlaced).find((x) => x.id !== exceptId && x.rule === currentRule(rule) && !x.resolved && !x.ignored && Math.abs(x.compTime - at) <= SAME_SPOT_S);
}

/** s — rows this close (composition time) to a rechecked spot are listed with it. */
export const NEAR_S = 3;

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
  // nothing remembered yet: nothing can be called new; a row saying what a seen row said is not new
  const isNew = (r: IdRow) => known.size > 0 && !known.has(r.id) && !known.has(rowKey(r));
  for (const r of near) out.push(`  ${isNew(r) ? "NEW " : "near"}  ${r.id}  ${moved(r, 1)} s  ${saidOf(r)}`);
  if (near.some(isNew)) out.push(`a NEW row is one the change made (the problem moved): \`problems show <id>\` it`);
  return out;
}
