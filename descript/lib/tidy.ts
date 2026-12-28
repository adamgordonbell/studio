/**
 * tidy.ts — the plans of `descript tidy`: a clean-up pass over an edited talk, and the one list of edits it comes to.
 *
 *   in      a composition's words and Problems rows, the project, what is heard of it, the marks of whoever judged the page
 *   out     what to mute, which pauses to shorten and which cuts to give room, as edits of `edit-comp` (lib/comp-edits.ts)
 *   owns    what is done to a pause nobody has judged: one that these mutes left, over TOO_LONG, is shortened, and any
 *           other stays; one put in on purpose is no silence to `planSilence` at all
 *   not     the page and the marks (lib/tidy-page.ts), which filler may be muted (lib/filler-quiet.ts), what a trim is,
 *           applying or saving
 */
import { buildWordTimingMap, planChosen, planSilence, removedBy, type SilenceItem, type SilencePlanOptions } from "./audio/silence-plan.js";
import type { EnergyMap } from "./audio/audio-energy.js";
import type { TrackT } from "./clock-types.js";
import type { CompEditSpec } from "./comp-edits.js";
import { delta, knownRow } from "./fst/delta.js";
import { fillerMuteSpan } from "./fst/row-span.js";
import { buildTrackRedactBatchEdits, heardPart, type TrackRedactSpan } from "./fst/edits.js";
import { trackByName } from "./id-types.js";
import type { Rate } from "./filler-density.js";
import type { Usual } from "./filler-baseline.js";
import type { IdRow } from "./problem-loop.js";
import { muteTogether, type TrackSaid } from "./mute-together.js";
import { requireComposition } from "./pick-comp.js";
import type { ResolvedProject } from "./types.js";

/** s — a pause that a mute leaves, longer than this, stands out in talk even where nobody has judged it */
export const TOO_LONG = 1.3;
/** s — the room a run-together thought is given where there is no quiet tape beside the cut */
export const ROOM = 0.35;

export interface MutePlan { go: { row: IdRow; span: TrackRedactSpan }[]; not: { row: IdRow; why: string }[] }
/** The mutes of these rows, less those that would take another word with the rest made. */
export function planMutes(rows: readonly IdRow[], saidOn: (speaker: string) => readonly TrackSaid[]): MutePlan {
  const not: MutePlan["not"] = [];
  const wanted = rows.flatMap((row) => {
    const span = fillerMuteSpan(row);
    if (span) return [{ row, text: row.text, ...span }];
    not.push({ row, why: "it has no place on its speaker's own track" });
    return [];
  });
  const { go, not: more } = muteTogether(saidOn, wanted);
  for (const { mute, takes } of more) not.push({ row: mute.row, why: `a mute would also take ${takes.map((w) => `“${w}”`).join(", ")}` });
  return { go: go.map(({ row, speaker, t0, t1 }) => ({ row, span: { track: trackByName(speaker), s0: t0, s1: t1 } })), not };
}

/** The edit that mutes these, less those that cannot be: silent already, or no longer there. */
export function muteEdit(project: ResolvedProject, go: MutePlan["go"]): { spec?: CompEditSpec; done: IdRow[]; not: MutePlan["not"] } {
  const parts = go.map((g) => ({ ...g, part: heardPart(project, g.span) })), { skipped } = parts.length ? buildTrackRedactBatchEdits(project, parts.map((p) => p.part)) : { skipped: [] };
  const why = new Map(skipped.map((s) => [s.spec, s.reason])), done = parts.filter((p) => !why.has(p.part));
  const spans = done.map(({ row, span }): [string, TrackT, TrackT] => [row.speaker ?? "", span.s0, span.s1]);
  return { ...(spans.length ? { spec: { op: "mute", spans } } : {}), done: done.map((d) => d.row), not: parts.flatMap(({ row, part }) => { const reason = why.get(part); return reason === undefined ? [] : [{ row, why: reason }]; }) };
}

export interface Stretch { from: number; to: number }
export const meet = (a: Stretch, b: Stretch): boolean => a.from < b.to && a.to > b.from;
const stretchOf = (it: Pick<SilenceItem, "region">): Stretch => ({ from: it.region.start, to: it.region.end });

/** Which of the pauses there are now to shorten. `judged`: those on the page, when its pauses were judged, and which of them are to
 *  stay. A mute can have made one longer since, and it is the same pause. */
export function toShorten(items: readonly SilenceItem[], mutes: readonly Stretch[], judged?: readonly (Stretch & { keep: boolean })[]): SilenceItem[] {
  return items.filter((it) => {
    if (it.ignored) return false;
    const at = stretchOf(it), on = (judged ?? []).filter((p) => meet(p, at));
    return on.length > 0 ? on.every((p) => !p.keep) : it.region.duration > TOO_LONG && mutes.some((m) => meet(m, at));
  });
}

/** The edit that shortens these, together: two cuts of one clip are one edit of it. */
export function shortenEdit(project: ResolvedProject, comp: string, mix: EnergyMap, chosen: readonly SilenceItem[]): CompEditSpec | undefined {
  if (chosen.length === 0) return undefined;
  const { taus } = requireComposition(project.compositions, comp), plan = planChosen(taus, mix, buildWordTimingMap(project), chosen);
  return { op: "shorten", spans: removedBy(plan, taus).map(({ clip, s0, s1 }) => [clip, s0, s1]) };
}
export const pausesOf = (project: ResolvedProject, comp: string, mix: EnergyMap, isIgnored: SilencePlanOptions["isIgnored"]): SilenceItem[] =>
  planSilence(requireComposition(project.compositions, comp).taus, mix, buildWordTimingMap(project), { isIgnored }).items;

/** The edit that gives a cut room: over the quiet tape beside it where its row offers enough, else a pause put in. */
export const roomEdit = ({ row, clip }: { row: Pick<IdRow, "moveEdge">; clip: string }): CompEditSpec =>
  row.moveEdge ? { op: "trim", clip: row.moveEdge.tauId, edge: row.moveEdge.edge, to: row.moveEdge.toSrcTime } : { op: "pause", clip, side: "before", seconds: ROOM };

/** A time in the trimmed composition, as it was before the trims. */
export const beforeTrims = (at: number, items: readonly SilenceItem[]): number =>
  [...items].sort((a, b) => a.region.start - b.region.start).reduce((t, it) => (it.region.start < t ? t + it.saved : t), at);

/** And one in the composition before the trims, as it is after them. */
export const afterTrims = (at: number, items: readonly SilenceItem[]): number => at - items.reduce((s, it) => s + (it.region.end <= at + 1e-6 ? it.saved : 0), 0);

export const openRow = (r: IdRow): boolean => !r.ignored && !r.resolved;
/** The open rows that were not there before, and those that have come up to the fix tier: but for what a mute is expected to
 *  leave, a pause or another filler beside it. */
export function madeOrWorse(before: readonly IdRow[], after: readonly IdRow[]): IdRow[] {
  const { made, still } = delta(before, after, knownRow);
  return [...made, ...still.flatMap(({ was, now }) => (was.tier !== "fix" && now.tier === "fix" ? [now] : []))]
    .filter((r) => openRow(r) && r.tier !== "info" && r.rule !== "tau-filler" && r.rule !== "tau-silence");
}

/** Each speaker's fillers, beside what is usual for them, and how many fewer that would be. */
export function rateLines(now: ReadonlyMap<string, Rate>, usual: (speaker: string) => Usual | undefined): string[] {
  return [...now].filter(([, r]) => r.fillers > 0).map(([speaker, r]) => {
    const per100 = (100 * r.fillers) / r.words, u = usual(speaker), over = u ? Math.round(r.fillers - (u.per100 * r.words) / 100) : 0;
    return `${speaker}: ${r.fillers} fillers, ${per100.toFixed(1)} per 100 words${u ? ` (usual ${u.per100.toFixed(1)}, from ${u.episodes} episode(s)${over > 0 ? `: ${over} fewer would be usual` : ": not over it"})` : ""}`;
  });
}
