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
 *   project   the document resolved (tracks, sequences, comps)       derived from doc, once
 *   clocks    each track's scene clock: sequence time ↔ track time   derived from project, once
 *   tracks    per speaker: RMS envelope + words, on TRACK time       a source (the caller's WAVs)
 *   mix       per media ref: RMS of the combined audio, on REF time  a source
 *   labels    per speaker: the word labeling file, on TRACK time     a source (read on demand)
 *   drafts    per composition: the draft it was built from           a source (read on demand)
 *   transcripts  per sequence: the transcript file its text matches  a source (read on demand)
 *
 * Derived layers can always be built. A source layer is present only when the caller supplied
 * it; a rule that `needs` an absent one is not run, and the runner says so (LintResult.skipped)
 * rather than reporting no findings.
 *
 * Every layer is built on first read and then shared by every rule in the run. That matters
 * for `project`: resolving clamps degenerate alignment in place, so a rule that inspects the
 * RAW document first (tau-overhang, seq-stored-vs-rebuilt) must read `inp.project` only after
 * it has — take `inp`, not a destructured `{ project }`, in such a rule.
 */

import type { DescriptDocument, ResolvedProject } from "../types.js";
import type { EnergyMap } from "../audio/audio-energy.js";
import type { TrackEnergy } from "../audio/resolve-energy.js";
import type { TrackName } from "../id-types.js";
import type { Rule, Issue } from "./types.js";
import type { RuleName } from "./rule-names.js";
import { resolveProject } from "../doc-helpers.js";
import { sceneClocks } from "../audio/track-clock.js";
import type { Seg } from "../coordinate-clock.js";
import { readTrackLabels, labelsDirFor, type TileLabel } from "../labels.js";
import { localProjectId } from "../project-local-id.js";
import fs from "node:fs";
import { draftPathFor, transcriptPathFor } from "../build/draft-registry.js";
import { buildSegments } from "../build/build-composition.js";

/** A draft's spoken lines (quotes and narration), in order; headings and comments dropped. */
const draftLines = (markdown: string): string[] =>
  buildSegments(markdown)
    .filter((s) => s.type === "speech")
    .map((s) => s.text);

/** A speaker's word labels, or null when that track has no labeling file. Read once per
 *  track per run. With no `labelsDir` given, the project's own folder (which needs a project
 *  id — asking for labels on a document without one throws, as labelsDirFor does). */
export interface TrackLabels {
  forTrack(name: TrackName): TileLabel[] | null;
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

export interface LintLayers {
  project: ResolvedProject;
  clocks: Map<TrackName, Seg[]>;
  tracks: TrackEnergy[];
  mix: EnergyMap;
  labels: TrackLabels;
  drafts: CompDrafts;
  transcripts: SeqTranscripts;
}
export type LayerName = keyof LintLayers;

/** What the caller has in hand. Everything but `doc` is optional. */
export interface LintSources {
  doc: DescriptDocument;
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
}

/** A rule's view: the document, the layers it `needs`, and the layers it `wants` (those may
 *  be absent, so they are optional). */
export type LintInputs<L extends LayerName = never, O extends LayerName = never> = { readonly doc: DescriptDocument } & Readonly<
  Pick<LintLayers, L>
> &
  Readonly<Partial<Pick<LintLayers, O>>>;

/** Every layer. What the builder returns; a rule sees the part of it it declared. */
export type AllInputs = LintInputs<LayerName>;

/** The layers that come from the caller, with the test for "was it supplied". */
const SUPPLIED: Partial<Record<LayerName, (s: LintSources) => boolean>> = {
  tracks: (s) => !!s.tracks && s.tracks.length > 0,
  mix: (s) => !!s.mix && s.mix.size > 0,
};

/** Which of `needs` these sources cannot provide. Empty = the rule can run. */
export function missingLayers(src: LintSources, needs: readonly LayerName[] = []): LayerName[] {
  return needs.filter((l) => SUPPLIED[l] && !SUPPLIED[l](src));
}

/** Build the inputs for one lint run. Nothing is computed until a rule reads it. Reading a
 *  source layer that was not supplied gives `undefined` — which only a rule that `wants` it
 *  can see, since the runner does not run a rule whose `needs` are missing. */
export function lintInputs(src: LintSources): AllInputs {
  const pid = src.projectId ?? localProjectId(src.doc);
  let project: ResolvedProject | undefined;
  let clocks: Map<TrackName, Seg[]> | undefined;
  const labelCache = new Map<TrackName, TileLabel[] | null>();
  const labels: TrackLabels = {
    forTrack(name) {
      let l = labelCache.get(name);
      if (l === undefined) {
        l = readTrackLabels(name, src.labelsDir ?? labelsDirFor(pid));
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
  const inp: AllInputs = {
    doc: src.doc,
    get project() {
      return (project ??= resolveProject(src.doc));
    },
    get clocks() {
      return (clocks ??= sceneClocks(inp.project));
    },
    // absent sources read as undefined; see the function comment
    tracks: (SUPPLIED.tracks!(src) ? src.tracks : undefined) as TrackEnergy[],
    mix: (SUPPLIED.mix!(src) ? src.mix : undefined) as EnergyMap,
    labels,
    drafts,
    transcripts,
  };
  return inp;
}

/** Run one rule against inputs already built, or say which needed layers are missing. */
export function checkWith<N extends RuleName>(rule: Rule<N>, src: LintSources, inp: AllInputs): { issues: Issue<N>[] } | { missing: LayerName[] } {
  const missing = missingLayers(src, rule.needs);
  return missing.length ? { missing } : { issues: rule.check(inp) };
}

/** Run ONE rule on a document, building its inputs from what is supplied. A rule whose needs
 *  cannot be met yields no findings here; use runLint to learn that it was skipped. */
export function runRule<N extends RuleName>(rule: Rule<N>, doc: DescriptDocument, supplied: Omit<LintSources, "doc"> = {}): Issue<N>[] {
  const src = { doc, ...supplied };
  const r = checkWith(rule, src, lintInputs(src));
  return "issues" in r ? r.issues : [];
}
