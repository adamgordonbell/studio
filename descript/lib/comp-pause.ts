/**
 * comp-pause.ts — a pause put into a composition where two of its clips meet.
 *
 *   in      a composition, a place in it (a composition time, or the clip on one side), a length
 *   out     the join meant, or why there is not exactly one; the edit
 *   owns    which places take a pause, and how long one may be
 *   not     what is heard there (lib/comp-pause-heard.ts), the silent clip itself (lib/spacer.ts), its undo
 *           (`invertGaps`, lib/fst/action-log.ts)
 *
 * The editor's page makes these edits too, so nothing here may reach a node module (test/client-bundle.test.ts).
 *
 * The pause is a gap: a clip with a length and no recording, as the app's own "Add gap clip" makes.
 * docs/edits-and-undo.md ("A pause in a composition") says why it is not quiet tape.
 */
import { plus, type CompT, type PlayDur, type RefT } from "./clock-types.js";
import { clipName } from "./clip-name.js";
import { compPlaces, type PlacedClip } from "./coordinate-clock.js";
import { Refused } from "./refused.js";
import { spacerSpec } from "./spacer.js";
import type { Edit } from "./store/types.js";
import type { ResolvedComposition, ResolvedProject, Tau } from "./types.js";
import { formatTimeHundredths } from "./utils.js";

/** s — shorter is no pause to the ear; longer is a hole in a conversation, not a breath. */
export const PAUSE_MIN_S = 0.1;
export const PAUSE_MAX_S = 5;
/** s — how far a typed time may be from the join it means: times are read off a screen, to a tenth. */
export const JOIN_REACH_S = 0.15;

/** The length a space gets when `wanted` is asked for: to a hundredth, and none under the least there is.
 *  `now`: how long it is already; the app makes longer ones than this does, and those may only get shorter.
 *  `most`: another limit, for a space that music plays in. */
export function spaceLength(wanted: PlayDur, now: PlayDur = 0, most: PlayDur = PAUSE_MAX_S): PlayDur {
  const s = Math.round(wanted * 100) / 100;
  return s < PAUSE_MIN_S ? 0 : Math.min(s, Math.max(most, now));
}

/** Where two clips meet. */
export interface Join {
  at: CompT;
  before: PlacedClip<CompT>;
  after: PlacedClip<CompT>;
}

/** The places where one clip ends and the next that takes time starts. */
function joinsOf(rc: ResolvedComposition): Join[] {
  const timed = compPlaces(rc.taus).filter((p) => p.end > p.start);
  return timed.slice(1).map((after, i) => ({ at: after.start, before: timed[i], after }));
}

/** The words of a recording, on its own clock. */
export const wordsOfRef = (project: ResolvedProject, ref: string) =>
  project.sequenceWordsById.get(ref) ?? project.tracks.find((t) => t.mediaRef.id === ref)?.formattedWords ?? [];

/** The word of recording `ref` that `at` is inside of, when there is one. */
export const wordInside = (project: ResolvedProject, ref: string, at: RefT): string | undefined =>
  wordsOfRef(project, ref).find((w) => w.startTime < at - 1e-3 && w.endTime > at + 1e-3)?.bare;

/** A word a join stands inside: the recording runs on across it, and the word with it. */
function wordAcross(project: ResolvedProject, { before, after }: Join): string | undefined {
  const a = before.tau.audioSegment, b = after.tau.audioSegment;
  if (!a?.mediaRefId || !b || a.mediaRefId !== b.mediaRefId) return undefined;
  const cut = plus(a.offset, a.duration);
  return Math.abs(b.offset - cut) > 1e-3 ? undefined : wordInside(project, a.mediaRefId, cut);
}

/** `join`, if a pause may go there. */
function open(project: ResolvedProject, join: Join): Join {
  const where = formatTimeHundredths(join.at);
  for (const { tau, start, end } of [join.before, join.after]) {
    if (!tau.audioSegment?.mediaRefId) throw new Refused(`there is a pause at ${where} already: clip ${clipName(tau.id)}, ${(end - start).toFixed(2)} s. For another length, remove it first`);
  }
  const word = wordAcross(project, join);
  if (word !== undefined) throw new Refused(`${where} is inside the word "${word}", which runs on from one clip into the next`);
  return join;
}

/** The join at a composition time. A time inside a clip is refused, naming the joins around it. */
export function joinAt(project: ResolvedProject, rc: ResolvedComposition, at: CompT): Join {
  const joins = joinsOf(rc);
  const near = joins.filter((j) => Math.abs(j.at - at) <= JOIN_REACH_S);
  if (near.length === 1) return open(project, near[0]);
  const said = (j: Join) => `${formatTimeHundredths(j.at)} (before clip ${clipName(j.after.tau.id)})`;
  if (near.length > 1) throw new Refused(`${formatTimeHundredths(at)} could be any of ${near.length} joins: ${near.map(said).join(", ")}. Name the clip instead of the time`);
  const last = joins.filter((j) => j.at < at).at(-1), next = joins.find((j) => j.at > at);
  const inside = compPlaces(rc.taus).find((p) => p.start < at && p.end > at);
  const around = [last, next].flatMap((j) => (j ? [said(j)] : []));
  throw new Refused(`${formatTimeHundredths(at)} is ${inside ? `inside clip ${clipName(inside.tau.id)}` : "not between two clips"}, and a pause goes where two clips meet${around.length ? `: the nearest are ${around.join(" and ")}` : ""}`);
}

/** The join on one side of a clip. */
export function joinBeside(project: ResolvedProject, rc: ResolvedComposition, tau: Tau, side: "before" | "after"): Join {
  const join = joinsOf(rc).find((j) => (side === "before" ? j.after : j.before).tau.id === tau.id);
  if (!join) throw new Refused(`nothing plays ${side} clip ${clipName(tau.id)}: a pause goes where two clips meet`);
  return open(project, join);
}

/** The edit. It is hung on the clip after the pause, so a heading or a card on that clip goes with it,
 *  and it names no time, so nothing about it depends on what an earlier edit moved. */
export function pauseEdits(rc: ResolvedComposition, join: Join, seconds: PlayDur): Edit[] {
  const now = joinsOf(rc).find((j) => j.after.tau.id === join.after.tau.id);
  if (now?.before.tau.id !== join.before.tau.id) throw new Refused(`clips ${clipName(join.before.tau.id)} and ${clipName(join.after.tau.id)} no longer meet: an earlier edit of the batch changed that`);
  return [{ type: "insertTaus", beforeTauId: join.after.tau.id, newTaus: [spacerSpec(seconds)] }];
}
