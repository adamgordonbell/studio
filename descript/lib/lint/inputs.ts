/**
 * lint/inputs.ts — what a lint rule is given to look at.
 *
 * A rule reads the document plus some of a small fixed set of LAYERS. It declares the layers
 * it reads (`needs`, `wants` on the Rule), and its `check` argument is typed from that
 * declaration: a layer it did not declare is not there to read.
 *
 *   layer     what it is                                             comes from
 *   -------   ----------------------------------------------------   -------------------------
 *   doc       the raw document                                       always present
 *   whole     the document `doc` is a part of, where one composition  always present
 *             or sequence is linted; else `doc`
 *   comps     its compositions: name, clips, starts, seams           derived from doc, always present
 *   refById   its media refs, by id                                  derived from doc, always present
 *   project   the document resolved (tracks, sequences, comps)       derived from doc, once
 *   clocks    each track's scene clock: sequence time ↔ track time   derived from project, once
 *   tracks    per speaker: RMS envelope + words, on TRACK time       a source (the caller's WAVs)
 *   mix       per media ref: RMS of the combined audio, on REF time  a source
 *   labels    per speaker: the word labeling file, on TRACK time     a source (read on demand)
 *   drafts    per composition: the draft it was built from           a source (read on demand)
 *   transcripts  per sequence: the transcript file its text matches  a source (read on demand)
 *   trimCandidates  word trims someone proposed, from files beside the labels  a source (read on demand)
 *
 * Derived layers can always be built. A source layer is present only when the caller supplied
 * it, or a file is there to read. A rule that `needs` one there is none of is not run; one there is for
 * some tracks (compositions, sequences) and not others runs where it can. The runner says which
 * (`lacking`, LintResult.notRun) rather than reporting no findings. `trimCandidates` is never absent: no
 * file means nobody proposed a trim.
 *
 * Every layer is built on first read and then shared by every rule in the run. `project` is resolved
 * from a repaired copy of `doc` where it needs repair (lib/load-heals.ts): a rule about the
 * document as stored reads `doc`, in any order.
 */

import type { Composition, DescriptDocument, MediaRef, ResolvedProject, SequenceScope } from "../types.js";
import type { EnergyMap } from "../audio/audio-energy.js";
import type { TrackEnergy } from "../audio/resolve-energy.js";
import type { TrackName } from "../id-types.js";
import { compViews, type CompView } from "./comp-view.js";
import { layersOf, type Rule, type Issue } from "./types.js";
import { scopeDrops, twinGroups } from "../sequence-twins.js";
import { trackMeta } from "../audio/resolve-energy.js";
import type { LiveRule } from "./rule-names.js";
import { resolveProject, sequenceLabel } from "../doc-helpers.js";
import { duplicatesIn, idPlaces, type EachWithId } from "../duplicate-ids.js";
import { sceneClocks } from "../audio/track-clock.js";
import type { TrackSeg } from "../coordinate-clock.js";
import { labelsToDecide, readTrackLabelsByName, labelsDirFor, type Labeling } from "../labels.js";
import { localProjectId } from "../project-local-id.js";
import fs from "node:fs";
import path from "node:path";
import { draftPathFor, transcriptPathFor } from "../build/draft-registry.js";
import { buildSegments } from "../build/draft-model.js";

/** A draft's spoken lines (quotes and narration), in order; headings and comments dropped. */
const draftLines = (markdown: string): string[] =>
  buildSegments(markdown)
    .filter((s) => s.type === "speech")
    .map((s) => s.text);

/** A speaker's labels, or null when that track has no labeling file. Read once per
 *  track per run, for the track of that name in the (scoped) project — over twins the lint runs
 *  once per twin, so each reads its own track's file. With no `labelsDir` given, the project's own folder (which needs a project
 *  id: a document without one has no labels). */
export interface TrackLabels {
  forTrack(name: TrackName): Labeling | null;
}

/** The draft a composition was built from: its path and its spoken lines, in order. Null when
 *  no draft is recorded for that composition (build/draft-registry.ts) — a rule holding a
 *  composition to its draft has nothing to say about one without. Read once per run. */
export interface CompDrafts {
  forComp(name: string): { path: string; lines: string[] } | null;
}

/** The transcript file a sequence's text is meant to match one to one: its path and its turns,
 *  in order. Null when none is recorded for that sequence. Read once per run. */
export interface SeqTranscripts {
  forSequence(label: string): { path: string; turns: { speaker: string | undefined; text: string }[] } | null;
}

/** Word trims proposed for a project from outside: `trim-candidates-<slug>.json` in its label folder.
 *  A span is on the clock of the media ref the clips cite. */
export interface TrimCandidateFile {
  /** the document's own id; absent = any */
  projectId?: string;
  /** the composition; absent = every one */
  comp?: string;
  candidates: { text: string; srcStart: number; srcEnd: number; mediaRefId?: string }[];
}

/** Files said to be unreadable already, with what was wrong: the editor lints after every edit. */
const saidUnreadable = new Map<string, string>();
function sayUnreadable(file: string, why: string): void {
  if (saidUnreadable.get(file) === why) return;
  saidUnreadable.set(file, why);
  console.warn(`   (trim candidates not read, so none of them is in the findings: ${file}: ${why})`);
}

function readTrimCandidates(dir: string): TrimCandidateFile[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.startsWith("trim-candidates-") && n.endsWith(".json"));
  } catch {
    return []; // no labels yet
  }
  const out: TrimCandidateFile[] = [];
  for (const n of names) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")) as Partial<TrimCandidateFile> | null;
      if (Array.isArray(parsed?.candidates)) out.push(parsed as TrimCandidateFile);
      else sayUnreadable(path.join(dir, n), "it has no list of candidates");
    } catch (e) {
      sayUnreadable(path.join(dir, n), (e as Error).message);
    }
  }
  return out;
}

export interface LintLayers {
  project: ResolvedProject;
  clocks: Map<TrackName, TrackSeg[]>;
  tracks: TrackEnergy[];
  mix: EnergyMap;
  labels: TrackLabels;
  drafts: CompDrafts;
  transcripts: SeqTranscripts;
  trimCandidates: readonly TrimCandidateFile[];
}
export type LayerName = keyof LintLayers;

/** What the caller has in hand. Everything but `doc` is optional. */
export interface LintSources {
  doc: DescriptDocument;
  /** The project's document, where `doc` is it with only some of its compositions. */
  whole?: DescriptDocument;
  /** `doc` already resolved, within `scope`: the editor holds its head so. It is used only when it is
   *  of this very document and scope object, and the document is then as a resolve leaves it
   *  (word ends clamped), so a caller with an unread document leaves it out. */
  project?: ResolvedProject;
  /** The project id local state is filed under (labels, the draft and transcript pairings).
   *  Pass it: a document's own `projectId` field is not always the id the project is opened by
   *  (a project made by `descript create` carries a different one), and without the right id
   *  the pairings are not found and the rules that need them report nothing. */
  projectId?: string;
  tracks?: TrackEnergy[];
  mix?: EnergyMap;
  /** where the labeling files are; default is the project's own folder */
  labelsDir?: string;
  /** composition name → draft file, overriding the recorded pairing */
  drafts?: Record<string, string>;
  /** sequence label → transcript file, overriding the recorded pairing */
  transcripts?: Record<string, string>;
  /** Resolve the project within this sequence scope (lib/sequence-twins.ts): the twins of the
   *  chosen sequences, and the compositions that play them, are not there to read. The command
   *  that acts on one sequence lints within it; `runLint` runs the track-level rules once per
   *  twin on its own when no scope is given. */
  scope?: SequenceScope;
}

/** The document as a rule may read it. Not `validity`, the app's own note that an edit clears: no
 *  finding may come from it, so a relint can keep what it found when only that has changed
 *  (lint/reuse.ts docBaseHash). */
export type LintDocument = Omit<DescriptDocument, "validity">;

/** What every rule is given: the raw document, and the ways into it the rules share. Neither
 *  resolves the project, so a rule may read them while it still needs the document as stored. */
export interface DocInputs {
  readonly doc: LintDocument;
  /** The whole project's, which a repair works on: for what a finding here would have mended. */
  readonly whole: DescriptDocument;
  readonly comps: readonly CompView[];
  readonly refById: ReadonlyMap<string, MediaRef>;
}

/** A rule's view: the document, the layers it `needs`, and the layers it `wants` (those may
 *  be absent, so they are optional). `stage`, when present, is how a rule keeps an expensive
 *  part of its work that reads no composition across relints (see `staged`). */
export type LintInputs<L extends LayerName = never, O extends LayerName = never> = DocInputs & { readonly stage?: Stage } & Readonly<
  Pick<LintLayers, L>
> &
  Readonly<Partial<Pick<LintLayers, O>>>;

/** Compute-or-reuse a value keyed by `key` and by the run's sequences and sources (lint/reuse.ts). */
export type Stage = <T>(key: string, compute: () => T) => T;

/**
 * The part of a rule's work that reads NO composition — only the sequences, tracks, labels and
 * other sources — computed once and reused by later relints while none of that changes (a
 * relint that reuses, lint/reuse.ts; otherwise just `compute()`). The value is shared, never
 * copied: the rule must not change it. `key` names the stage, unique across rules.
 */
export function staged<T>(inp: { readonly stage?: Stage }, key: string, compute: () => T): T {
  return inp.stage ? inp.stage(key, compute) : compute();
}

/** Ids that two objects of one kind share anywhere in the document (lib/duplicate-ids.ts). `each` is
 *  the kind's walk. What it finds outside the compositions is a stage: that is nearly all of a
 *  document, and a composition edit leaves it alone. */
export function duplicateIds(inp: DocInputs & { readonly stage?: Stage }, stage: string, each: EachWithId): { id: string; paths: string[] }[] {
  const isComps = (key: string) => key === "compositions";
  const below = staged(inp, stage, () => idPlaces(inp.doc, each, (key) => !isComps(key)));
  return duplicatesIn(inp.doc, below, idPlaces(inp.doc, each, isComps));
}

/** Every layer. What the builder returns; a rule sees the part of it it declared. */
export type AllInputs = LintInputs<LayerName>;

/** The layers that come from the caller, with the test for "was it supplied". */
const SUPPLIED = {
  tracks: (s: LintSources) => !!s.tracks && s.tracks.length > 0,
  mix: (s: LintSources) => !!s.mix && s.mix.size > 0,
} satisfies Partial<Record<LayerName, (s: LintSources) => boolean>>;

/** A layer a rule needs and did not have: for `all` it was to look at (the rule did not run), or only for
 *  those named in `of` (it ran on the rest). `why`: there is one, and it is no use. */
export interface Missing {
  layer: LayerName;
  all: boolean;
  of: { name: string; why?: string }[];
}
type Lack = Missing["of"][number];

const lacks = (layer: LayerName, names: readonly string[], lack: (name: string) => Lack | null): Missing[] => {
  const asked = [...new Set(names)], of = asked.flatMap((n) => lack(n) ?? []);
  return of.length ? [{ layer, all: of.length === asked.length, of }] : [];
};
const trackNames = (project: ResolvedProject): TrackName[] => project.tracks.flatMap((t, i) => trackMeta(project, t, i)?.name ?? []);

/** Per source layer, what of it a run has not got. A layer not here is always there. */
const LACKS: { readonly [L in LayerName]?: (src: LintSources, inp: AllInputs) => Missing[] } = {
  mix: (src) => (SUPPLIED.mix(src) ? [] : [{ layer: "mix", all: true, of: [] }]),
  tracks: (src, inp) => {
    if (!SUPPLIED.tracks(src)) return [{ layer: "tracks", all: true, of: [] }];
    const have = new Set<string>(src.tracks?.map((t) => t.name));
    return lacks("tracks", trackNames(inp.project), (name) => (have.has(name) ? null : { name }));
  },
  // reads every label file, and no composition
  labels: (_, inp) =>
    staged(inp, "labels lacking", () =>
      lacks("labels", trackNames(inp.project), (name) => {
        const { tilings, why } = labelsToDecide(inp.labels.forTrack(name as TrackName));
        return tilings ? null : why ? { name, why } : { name };
      })),
  drafts: (_, inp) => lacks("drafts", inp.comps.map((c) => c.name), (name) => (inp.drafts.forComp(name) ? null : { name })),
  transcripts: (_, inp) => lacks("transcripts", inp.project.sequences.map(sequenceLabel), (name) => (inp.transcripts.forSequence(name) ? null : { name })),
};

/** What of `needs` this run has not got. Empty: the rule can look everywhere. */
export function lacking(needs: readonly LayerName[] = [], src: LintSources, inp: AllInputs): Missing[] {
  const out: Missing[] = [];
  for (const l of needs) {
    const m = LACKS[l]?.(src, inp) ?? [];
    if (m.some((x) => x.all)) return m; // it does not run: what else it lacks is not worked out
    out.push(...m);
  }
  return out;
}

/** The rule could not look at anything. */
export const cannotRun = (missing: readonly Missing[]): boolean => missing.some((m) => m.all);

/** What of `missing` is about one track, composition or sequence. */
export const missingFor = (missing: readonly Missing[] = [], name: string): Missing[] =>
  missing.filter((m) => m.all || m.of.some((o) => o.name === name)).map((m) => ({ ...m, of: m.of.filter((o) => o.name === name) }));

const LAYER_SAID: { readonly [L in LayerName]?: string } = {
  tracks: "track audio", mix: "mix audio", labels: "usable word labels (`just descript label` makes them)", drafts: "recorded draft", transcripts: "recorded transcript",
};
const NAMED = 4; // how many it names
/** What was missing, as a person reads it: "no recorded draft for a, b". */
export const missingText = (missing: readonly Missing[]): string =>
  missing
    .map(({ layer, all, of }) => {
      const shown = (all ? of.filter((o) => o.why) : of).map((o) => (o.why ? `${o.name} (${o.why})` : o.name));
      const names = [...shown.slice(0, NAMED), ...(shown.length > NAMED ? [`${shown.length - NAMED} more`] : [])];
      return `no ${LAYER_SAID[layer] ?? layer}${names.length ? ` for ${names.join(", ")}` : ""}`;
    })
    .join("; ");
/** One line for a rule that did not look, or not everywhere. */
export const notRunText = (rule: LiveRule, missing: readonly Missing[]): string => `${cannotRun(missing) ? "not run" : "partly run"}: ${rule}: ${missingText(missing)}`;

/** Build the inputs for one lint run. Nothing is computed until a rule reads it. Reading a
 *  source layer that was not supplied gives `undefined` — which only a rule that `wants` it
 *  can see, since the runner does not run a rule whose `needs` are missing. */
export function lintInputs(src: LintSources): AllInputs {
  const pid = src.projectId ?? localProjectId(src.doc);
  let project: ResolvedProject | undefined;
  let clocks: Map<TrackName, TrackSeg[]> | undefined;
  const labelCache = new Map<TrackName, Labeling | null>();
  const labels: TrackLabels = {
    forTrack(name) {
      let l = labelCache.get(name);
      if (l === undefined) {
        const dir = src.labelsDir ?? (pid ? labelsDirFor(pid) : null);
        l = dir ? readTrackLabelsByName(inp.project, name, dir) : null;
        labelCache.set(name, l);
      }
      return l;
    },
  };
  const draftCache = new Map<string, { path: string; lines: string[] } | null>();
  const drafts: CompDrafts = {
    forComp(name) {
      let d = draftCache.get(name);
      if (d === undefined) {
        const p = src.drafts ? (src.drafts[name] ?? null) : pid ? draftPathFor(pid, name) : null;
        d = p ? { path: p, lines: draftLines(fs.readFileSync(p, "utf8")) } : null;
        draftCache.set(name, d);
      }
      return d;
    },
  };
  const trCache = new Map<string, ReturnType<SeqTranscripts["forSequence"]>>();
  const transcripts: SeqTranscripts = {
    forSequence(label) {
      let t = trCache.get(label);
      if (t === undefined) {
        const p = src.transcripts ? (src.transcripts[label] ?? null) : pid ? transcriptPathFor(pid, label) : null;
        t = p
          ? {
              path: p,
              turns: buildSegments(fs.readFileSync(p, "utf8"))
                .filter((s) => s.type === "speech")
                .map((s) => ({ speaker: s.speaker, text: s.text })),
            }
          : null;
        trCache.set(label, t);
      }
      return t;
    },
  };
  // Within a scope, the rules that walk the document's compositions themselves see only the ones
  // the scoped project has: a composition that plays a left-out twin is not there to judge.
  const drops = src.scope ? scopeDrops(src.doc, src.scope) : undefined;
  const doc: DescriptDocument =
    drops && drops.seqRefIds.size > 0
      ? { ...src.doc, compositions: (src.doc.compositions ?? []).filter((c) => !(c.timeline?.superTau?.taus ?? []).some((t) => drops.seqRefIds.has(t.audioSegment?.mediaRefId ?? ""))) }
      : src.doc;
  let comps: CompView[] | undefined;
  let refById: Map<string, MediaRef> | undefined;
  let trimCandidates: TrimCandidateFile[] | undefined;
  const inp: AllInputs = {
    doc,
    whole: src.whole ?? src.doc,
    get comps() {
      return (comps ??= compViews(doc));
    },
    get refById() {
      return (refById ??= new Map((doc.mediaLibrary?.mediaRefs ?? []).map((r) => [r.id, r])));
    },
    get project() {
      return (project ??= src.project?.doc === src.doc && src.project.scope === src.scope ? src.project : resolveProject(src.doc, src.scope ? { scope: src.scope } : undefined));
    },
    get clocks() {
      return (clocks ??= sceneClocks(inp.project));
    },
    // absent sources read as undefined; see the function comment
    tracks: (SUPPLIED.tracks(src) ? src.tracks : undefined) as TrackEnergy[],
    mix: (SUPPLIED.mix(src) ? src.mix : undefined) as EnergyMap,
    labels,
    drafts,
    transcripts,
    get trimCandidates() {
      const dir = src.labelsDir ?? (pid ? labelsDirFor(pid) : undefined);
      return (trimCandidates ??= dir ? readTrimCandidates(dir) : []);
    },
  };
  return inp;
}

/** What one rule found, and what it lacked. */
export interface Checked<N extends LiveRule = LiveRule> {
  issues: Issue<N>[];
  missing: Missing[];
}

/** Run one rule against inputs already built, where it can look. */
export function checkWith<N extends LiveRule>(rule: Rule<N>, src: LintSources, inp: AllInputs): Checked<N> {
  const missing = lacking(rule.needs, src, inp);
  return { issues: cannotRun(missing) ? [] : rule.check(inp), missing };
}

/** What two runs of a rule lacked between them, one per twin: it could not look at `all` only where neither could. */
function lackedByBoth(a: readonly Missing[], b: readonly Missing[]): Missing[] {
  return [...new Set([...a, ...b].map((m) => m.layer))].map((layer) => {
    const x = a.find((m) => m.layer === layer), y = b.find((m) => m.layer === layer);
    return { layer, all: !!x?.all && !!y?.all, of: [...new Map([...(x?.of ?? []), ...(y?.of ?? [])].map((o) => [o.name, o])).values()] };
  });
}

/** A rule that reads tracks by speaker (their clocks, energy or labels): over sequence twins it
 *  must see one twin's tracks at a time, never both as peers. */
export const readsTracks = (rule: Rule): boolean => layersOf(rule).some((l) => l === "clocks" || l === "tracks" || l === "labels");

/**
 * The inputs a run checks rules with. With a scope given, or a document without sequence twins
 * (lib/sequence-twins.ts), one set for every rule — exactly as before. Over twins, unscoped, the
 * track-level rules (`readsTracks`) are checked once per twin instead: scope k takes the k-th
 * member of every twin group, so each sequence's tracks and compositions are read on their own,
 * each speaker's supplied energy carries that twin's track words. A finding two scopes both make
 * (a composition that plays no twin) is kept once.
 */
export function lintPlan(src: LintSources): {
  inp: AllInputs;
  /** true when the track-level rules are checked once per twin (not with `inp`) */
  split: boolean;
  check<N extends LiveRule>(rule: Rule<N>): Checked<N>;
} {
  const inp = lintInputs(src);
  const groups = src.scope ? [] : twinGroups(src.doc);
  if (groups.length === 0) return { inp, split: false, check: (rule) => checkWith(rule, src, inp) };
  const n = Math.max(...groups.map((g) => g.length));
  let per: { src: LintSources; inp: AllInputs }[] | undefined;
  const scoped = () =>
    (per ??= Array.from({ length: n }, (_, k) => {
      const scope: SequenceScope = { sequenceRefIds: groups.map((g) => g[Math.min(k, g.length - 1)]) };
      const s: LintSources = { ...src, scope };
      if (src.tracks?.length) {
        // the supplied energy is per speaker; a twin's own track words go with it
        const project = resolveProject(src.doc, { scope });
        const byName = new Map(src.tracks.map((e) => [e.name, e]));
        s.tracks = project.tracks.flatMap((t, idx) => {
          const meta = trackMeta(project, t, idx);
          const e = meta && byName.get(meta.name);
          return meta && e ? [{ ...e, speakerId: meta.speakerId, name: meta.name, words: meta.words }] : [];
        });
      }
      return { src: s, inp: lintInputs(s) };
    }));
  return {
    inp,
    split: true,
    check<N extends LiveRule>(rule: Rule<N>) {
      if (!readsTracks(rule)) return checkWith(rule, src, inp);
      const issues: Issue<N>[] = [];
      const seen = new Set<string>();
      let missing: Missing[] | undefined;
      for (const p of scoped()) {
        const r = checkWith(rule, p.src, p.inp);
        missing = missing ? lackedByBoth(missing, r.missing) : r.missing;
        for (const i of r.issues) {
          const key = JSON.stringify(i);
          if (seen.has(key)) continue;
          seen.add(key);
          issues.push(i);
        }
      }
      return { issues, missing: missing ?? [] };
    },
  };
}

/** The inputs as they would be for the document holding only `comp` (one of `inp.doc`'s
 *  compositions): every other layer is shared with `inp`, the project is `inp.project` with just
 *  that composition. What a `docReads: "per-composition"` rule is checked against (lint/reuse.ts). */
export function compositionView(inp: AllInputs, comp: Composition): AllInputs {
  const doc: DescriptDocument = { ...inp.doc, compositions: [comp] };
  let project: ResolvedProject | undefined;
  const view: AllInputs = {
    doc,
    whole: inp.whole,
    comps: inp.comps.filter((c) => c.comp === comp),
    get refById() {
      return inp.refById;
    },
    get project() {
      return (project ??= projectWithOnly(inp.project, comp, doc));
    },
    get clocks() {
      return inp.clocks;
    },
    tracks: inp.tracks,
    mix: inp.mix,
    labels: inp.labels,
    drafts: inp.drafts,
    transcripts: inp.transcripts,
    get trimCandidates() {
      return inp.trimCandidates;
    },
    // the base is the same with one composition as with all of them: the same stages
    ...(inp.stage ? { stage: inp.stage } : {}),
  };
  return view;
}

/** `p` with only `comp` among its compositions and `doc` as its document. Every other field reads
 *  through to `p` (its lazily computed ones stay lazy). */
function projectWithOnly(p: ResolvedProject, comp: Composition, doc: DescriptDocument): ResolvedProject {
  const out = {} as ResolvedProject;
  for (const k of Object.keys(p) as (keyof ResolvedProject)[]) {
    if (k === "compositions" || k === "doc") continue;
    Object.defineProperty(out, k, { enumerable: true, get: () => p[k] });
  }
  out.compositions = p.compositions.filter((rc) => rc.composition === comp);
  out.doc = doc;
  return out;
}

/** Run ONE rule on a document, building its inputs from what is supplied. A rule whose needs
 *  cannot be met yields no findings here; use runLint to learn that it was not run. */
export function runRule<N extends LiveRule>(rule: Rule<N>, doc: DescriptDocument, supplied: Omit<LintSources, "doc"> = {}): Issue<N>[] {
  const src = { doc, ...supplied };
  return lintPlan(src).check(rule).issues;
}
