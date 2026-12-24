/**
 * resolution-law-util.ts — a row's offer made as the editor makes it, and what became of the findings: for
 * test/resolution-law.test.ts and its sweep.
 */
import type { TrackEnergy } from "../lib/audio/resolve-energy.js";
import type { EnergyMap } from "../lib/audio/audio-energy.js";
import { pieceOf } from "../lib/clip-piece.js";
import { asComp, plus, type CompT } from "../lib/clock-types.js";
import { compPlaces } from "../lib/coordinate-clock.js";
import { delta, knownRow, type Delta } from "../lib/fst/delta.js";
import { deriveViewSegments } from "../lib/fst/derive-segments.js";
import { buildCompRangeDeleteEdits } from "../lib/fst/edits.js";
import { stampFindings } from "../lib/fst/finding-stamp.js";
import { MAY_MAKE } from "../lib/fst/may-make.js";
import { lintRows } from "../lib/fst/panel-rows.js";
import { EDIT_READERS, refused, type EditBodyPath } from "../lib/fst/read-body.js";
import type { LintRow } from "../lib/fst/routes.js";
import { rowCommand } from "../lib/fst/row-command.js";
import { rowOffer, type RowAction, type RowActionSpec } from "../lib/fst/row-offer.js";
import { PANEL } from "../lib/fst/row-policy.js";
import { ownEdgeAfterSpread } from "../lib/fst/spread-follow.js";
import type { ViewSegment } from "../lib/fst/types.js";
import { planWrite } from "../lib/fst/write-plan.js";
import { silenceTilesByRef, type LabelsByRef } from "../lib/label-lift.js";
import { labelsToDecide, readTrackLabelsByName } from "../lib/labels.js";
import { LintReuse, liveRules, runLint } from "../lib/lint/index.js";
import { REPAIRS } from "../lib/lint/repairs.js";
import { getOrMake, must } from "../lib/maps.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { Edit } from "../lib/store/types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import type { DescriptDocument, ResolvedProject, Tau } from "../lib/types.js";
import { energy, envelopes } from "./lint-energy.js";
import { mulberry32 } from "./seeded-rng.js";
import { sliceOf } from "./ui-edit-slice.js";

export type Audio = { tracks: TrackEnergy[]; mix: EnergyMap };
/** What a project is linted with, over all the edits of a test. */
export interface Setup {
  /** the composition whose rows and offers are looked at */
  comp: string;
  labelsDir: string;
  /** a project's energy: decoded, or made up (test/lint-energy.ts) */
  audio: (p: ResolvedProject) => Audio | Promise<Audio>;
  reuse: LintReuse;
}
export interface Linted extends Audio { on: Setup; project: ResolvedProject; rows: LintRow[]; tiles: LabelsByRef }

/** Made-up energy, the same for every state of the project; laid out again only when its tracks are edited. */
export function madeUp(first: ResolvedProject, seed: number): Setup["audio"] {
  const env = envelopes(first, mulberry32(seed));
  const last: { scenes?: unknown; audio: Audio } = { audio: { tracks: [], mix: new Map() } };
  return (p) => {
    const scenes = p.doc.sequenceScenes;
    if (last.scenes !== scenes) Object.assign(last, { scenes, audio: energy(p, env) });
    return last.audio;
  };
}

const compOf = (p: ResolvedProject, name: string) => must(p.compositions.find((c) => c.composition.name === name), name);

/** Where each ref is silent, by the labels: worked out once for a list of tracks, which `madeUp` gives again
 *  until a track is edited. */
export function tilesOf(project: ResolvedProject, { labelsDir }: Setup, tracks: TrackEnergy[]): LabelsByRef {
  return getOrMake(tilesByTracks, tracks, () => silenceTilesByRef(project, tracks.map((track) => ({ track, tilings: labelsToDecide(readTrackLabelsByName(project, track.name, labelsDir)).tilings }))));
}
const tilesByTracks = new WeakMap<TrackEnergy[], LabelsByRef>();

/** The Problems rows of the composition. */
export async function linted(project: ResolvedProject, on: Setup): Promise<Linted> {
  const { comp, labelsDir, reuse } = on, audio = await on.audio(project), { tracks, mix } = audio;
  const issues = [...runLint(project.doc, liveRules, { project, tracks, mix, labelsDir }, { reuse }).issuesByRule.values()].flat();
  stampFindings(issues, project);
  const tiles = tilesOf(project, on, tracks);
  const { issues: rows } = lintRows({ project, comp: compOf(project, comp), compName: comp, issues, absorbTiles: tiles, ignores: [], log: [], questions: null, revertPlan: () => ({ ok: true, edits: [] }) });
  return { ...audio, on, project, rows, tiles };
}

/** The document with only the composition's clips that play inside [a, b] of its sequence, and only the words
 *  there: an offer is linted again for each kind, and that costs by the word. */
export function stretchOf(doc: DescriptDocument, comp: string, [a, b]: [number, number]): DescriptDocument {
  const inside = (t: Tau) => { const s = t.audioSegment; return s?.mediaRefId !== undefined && s.offset >= a && s.offset + s.duration <= b; };
  const p = resolveProject(sliceOf({ ...doc, compositions: doc.compositions.filter((c) => c.name === comp) }, [[a, b]]));
  return applyEdits(p, compOf(p, comp).taus.flatMap((t): Edit[] => (inside(t) ? [] : [{ type: "replaceTau", tauId: t.id, newTaus: [] }]))).doc;
}

/** The composition with `n` stretches taken out at random. */
export function withCuts(p: ResolvedProject, comp: string, n: number, rnd: () => number): ResolvedProject {
  for (let i = 0; i < n; i++) {
    const end = must(compPlaces(compOf(p, comp).taus).at(-1), "a clip").end, t0 = 1 + rnd() * (end - 3);
    p = applyEdits(p, buildCompRangeDeleteEdits(p, { comp, t0: asComp(t0), t1: asComp(t0 + 0.15 + rnd() * 0.8) }));
  }
  return p;
}

/** Every third clip of the composition in two, which play on into each other. */
export function withSplits(p: ResolvedProject, comp: string): ResolvedProject {
  return applyEdits(p, compOf(p, comp).taus.flatMap((t, i): Edit[] => {
    const a = t.audioSegment;
    if (i % 3 || !a?.mediaRefId || a.duration < 1) return [];
    const half = a.duration * 0.45;
    return [{ type: "replaceTau", tauId: t.id, newTaus: [pieceOf(a, a.offset, half, t), pieceOf(a, plus(a.offset, half), a.duration - half, t)] }];
  }));
}

/** A tenth of a second left standing by itself in each of the first `n` long silences of the composition. */
export function withResidue(p: ResolvedProject, comp: string, tiles: LabelsByRef, n: number): ResolvedProject {
  const spots = compPlaces(compOf(p, comp).taus).flatMap(({ start, tau: { audioSegment: a } }) =>
    a?.mediaRefId ? (tiles[a.mediaRefId]?.runs("silence") ?? []).filter((r) => r.start >= a.offset && r.end <= a.offset + a.duration && r.end - r.start > 0.8).map((r) => start + (r.start - a.offset)) : []);
  for (const at of spots.slice(0, n).reverse())
    for (const [t0, t1] of [[at + 0.45, at + 0.55], [at + 0.25, at + 0.35]]) p = applyEdits(p, buildCompRangeDeleteEdits(p, { comp, t0: asComp(t0), t1: asComp(t1) }));
  return p;
}

export type OfferKind = RowActionSpec["kind"];
export const OFFER_KINDS = Object.keys(MAY_MAKE).filter((k): k is OfferKind => !(k in REPAIRS));
export type Offered = { row: LintRow; action: RowAction };
export const offersOf = ({ rows }: Linted): Offered[] => rows.flatMap((row) => rowOffer(row, true, PANEL).actions.map((action) => ({ row, action })));

const clipsOf = (p: ResolvedProject, comp: string): ViewSegment[] => deriveViewSegments(compOf(p, comp), { threshold: 5 });

/** The project with the offer made, and the edge put back where the offer says one follows. */
export function made(before: Linted, { row, action }: Offered): ResolvedProject {
  const { comp, labelsDir } = before.on;
  const write = (project: ResolvedProject, name: string, body: object) => {
    const req = EDIT_READERS[`/edit/${name}` as EditBodyPath](body as never, project);
    if (refused(req)) throw new Error(req.error);
    const plan = planWrite(req, { projectId: "none", project, comp, log: () => [], ignores: () => [], labelsFor: (t) => readTrackLabelsByName(project, t, labelsDir), mix: before.mix, tiles: before.tiles });
    if ("snapshot" in plan) throw new Error("an undo");
    return { plan, project: applyEdits(project, plan.edits, { share: true }) };
  };
  const cmd = rowCommand(row, action, clipsOf(before.project, comp), comp, PANEL);
  if ("refused" in cmd) throw new Error(cmd.refused);
  const { plan, project } = write(before.project, cmd.write, cmd.body);
  if (cmd.after.kind !== "follow-spread" || !cmd.after.own) return project;
  const { own } = cmd.after, clip = (p: ResolvedProject) => clipsOf(p, comp).flatMap((s) => (s.type === "kept" && s.tauId === own.tauId ? [s] : []))[0];
  const then = ownEdgeAfterSpread(own, clip(before.project), clip(project) ?? null, must(plan.spread, "the spread").d);
  if ("left" in then) throw new Error(then.left);
  return "trim" in then ? write(project, "trim", { comp, ...then.trim }).project : project;
}

const SAME_SPOT_S = 0.3;
const say = (r: LintRow): string => `${r.rule} at ${r.compTime?.toFixed(2) ?? "?"}: ${r.message.slice(0, 120)}`;

/** What an offer did that the law forbids: its finding still there, or again at the same spot, or a finding
 *  made that its kind may not make (lib/fst/may-make.ts). */
export function broken({ row, action }: Offered, { gone, made }: Delta<LintRow>): string[] {
  const near = (a: CompT | null | undefined, b: CompT | null | undefined) => a != null && b != null && Math.abs(a - b) <= SAME_SPOT_S;
  // where a spread was, the next pair of turns can be the finding now
  const again = action.kind.startsWith("spread") ? [] : made.filter((m) => m.rule === row.rule && near(m.compTime, row.compTime));
  return [
    ...(gone.includes(row) ? [] : [`${action.kind} left ${say(row)}`]),
    ...again.map((m) => `${action.kind} on ${say(row)} only moved it: ${say(m)}`),
    ...made.filter((m) => !m.mark && !(MAY_MAKE[action.kind] as readonly string[]).includes(m.rule)).map((m) => `${action.kind} on ${say(row)} made ${say(m)}`),
  ];
}

/** One offer of a kind, or of a kind on one rule and category, each made on a copy by itself: how many of
 *  each kind, and what was wrong. */
async function sweep(before: Linted, of: "kind" | "row"): Promise<{ tried: Map<OfferKind, number>; wrong: string[] }> {
  const tried = new Map<OfferKind, number>(), taken = new Set<string>(), wrong: string[] = [];
  for (const o of offersOf(before)) {
    const { row, action: { kind } } = o, k = of === "kind" ? kind : `${row.rule}:${row.category ?? ""} ${kind}`;
    if (taken.has(k)) continue;
    taken.add(k);
    tried.set(kind, (tried.get(kind) ?? 0) + 1);
    wrong.push(...broken(o, delta(before.rows, (await linted(made(before, o), before.on)).rows, knownRow)));
  }
  return { tried, wrong };
}

/** `sweep` after damage of every kind: residue in the pauses, `cuts` random cuts, clips in two. */
export async function sweepDamaged(start: ResolvedProject, on: Omit<Setup, "reuse">, seed: number, cuts: number, of: "kind" | "row"): Promise<{ tried: Map<OfferKind, number>; wrong: string[] }> {
  const s: Setup = { ...on, reuse: new LintReuse() };
  const tiles = tilesOf(start, s, (await s.audio(start)).tracks);
  return sweep(await linted(withSplits(withCuts(withResidue(start, on.comp, tiles, 3), on.comp, cuts, mulberry32(seed)), on.comp), s), of);
}
