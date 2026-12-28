/**
 * tidy.ts — the plans of `descript tidy`: a clean-up pass over an edited talk, in the order it is made.
 *
 *   in      a composition's words and Problems rows, the project, what is heard of it
 *   out     what to mute, which pauses the mutes leave too long and what to shorten them to, and the page a reader
 *           (a person or a model) judges the likes and rights from
 *   owns    how long a pause may be left by a mute, and that only those pauses are touched: one that was there
 *           before is the talk's own, and one put in on purpose is no silence to `planSilence` at all
 *   not     which filler may be muted (lib/filler-quiet.ts), what a trim or a sliver fix is, applying or saving
 */
import { buildWordTimingMap, planSilence, type SilenceItem, type SilencePlanOptions } from "./audio/silence-plan.js";
import type { EnergyMap } from "./audio/audio-energy.js";
import { delta, knownRow } from "./fst/delta.js";
import { fillerMuteSpan } from "./fst/row-span.js";
import type { TrackRedactSpan } from "./fst/edits.js";
import { trackByName } from "./id-types.js";
import type { ToMute } from "./filler-mutes.js";
import type { Rate } from "./filler-density.js";
import type { Usual } from "./filler-baseline.js";
import type { IdRow } from "./problem-loop.js";
import { muteTogether, type TrackSaid } from "./mute-together.js";
import { requireComposition } from "./pick-comp.js";
import type { Edit } from "./store/types.js";
import type { ResolvedProject } from "./types.js";
import { formatTimeTenths } from "./utils.js";

/** s — a pause that a mute leaves, longer than this, stands out in talk */
export const TOO_LONG = 1.3;
/** s — and is shortened to a second, most of it after the last word */
const LEAVE: SilencePlanOptions = { minSilence: TOO_LONG, frontPad: 0.7, backPad: 0.3 };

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

export interface Stretch { from: number; to: number }
export interface TrimPlan { items: SilenceItem[]; edits: Edit[]; saved: number }
/** The pauses over TOO_LONG with one of these mutes in them, each shortened. `spare`: one to leave as it is. */
export function planTrims(muted: ResolvedProject, comp: string, mix: EnergyMap, mutes: readonly Stretch[], spare: (item: Omit<SilenceItem, "edits" | "ignored">) => boolean = () => false): TrimPlan {
  const { taus } = requireComposition(muted.compositions, comp), words = buildWordTimingMap(muted);
  const items = planSilence(taus, mix, words, LEAVE).items.filter((it) => mutes.some((m) => m.from < it.region.end && m.to > it.region.start) && !spare(it));
  if (items.length === 0) return { items, edits: [], saved: 0 };
  // planned together: two cuts of one clip are one edit of it
  const chosen = new Set(items.map((it) => `${it.refId} ${it.srcStart} ${it.srcEnd}`));
  const { edits, saved } = planSilence(taus, mix, words, { ...LEAVE, isIgnored: (g) => !chosen.has(`${g.refId} ${g.srcStart} ${g.srcEnd}`) });
  return { items, edits, saved };
}
/** A time in the trimmed composition, as it was before the trims. */
export const beforeTrims = (at: number, items: readonly SilenceItem[]): number =>
  [...items].sort((a, b) => a.region.start - b.region.start).reduce((t, it) => (it.region.start < t ? t + it.saved : t), at);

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

/** The page to judge from: the rubric, then every candidate with its id, its words, and what is known of its sound. */
export function judgePage(o: { title: string; rubric: string; rates: string[]; judge: readonly ToMute[]; back: string }): string {
  const about = (m: ToMute) => [...(m.joined ? ["joined to the word before"] : []), ...(m.under ? ["under the other speaker"] : []), ...(m.keep ? [`keep? ${m.keep}`] : [])];
  return [
    `# ${o.title}`, "", ...o.rates.map((r) => `- ${r}`), "", o.rubric.trim(), "", `## The ${o.judge.length} to judge`, "", o.back, "",
    ...o.judge.map((m) => `- \`${m.id}\` ${formatTimeTenths(m.at)} ${m.context}${about(m).length ? ` — *${about(m).join("; ")}*` : ""}`), "",
  ].join("\n");
}
