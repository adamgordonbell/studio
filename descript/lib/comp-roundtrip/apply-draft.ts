/**
 * lib/comp-roundtrip/apply-draft.ts — what `descript apply` would do: an episode's draft against its
 * composition, planned. The command loads, prints and saves; this decides.
 *
 * The draft is read as every other reader reads it (lib/episode/sources.ts), and "nothing to do" is
 * the one relation `check` and `pull` use (`inStep`). A clip that is of no source of the episode is
 * not the draft's: it stays where it is, whatever the draft says.
 */

import { resolveProject } from "../doc-helpers.js";
import { HESITATIONS } from "../filler-detect.js";
import type { ResolvedProject } from "../types.js";
import { draftModel } from "../build/draft-model.js";
import { inStep, pullComposition, saidApart, type Pull } from "../episode/comp-plays.js";
import { tapePlayed } from "../episode/plays.js";
import { pickSequence } from "../episode/sequence-markdown.js";
import { allSources, draftReader, type Sources } from "../episode/sources.js";
import { meantTakes, pieceKey, takeDiffs } from "../episode/takes.js";
import { readTape } from "../episode/tape.js";
import { draftAsPush, type DraftAsPush, type NarrationTakes } from "./from-draft.js";
import { planPush, type PushPlan } from "./push.js";
import { narratorOf, pullComp, type PullMap } from "./pull.js";

export interface DraftPlan {
  /** the composition already says the draft, headings and all: there is no plan */
  inStep: boolean;
  /** the composition as pulled, which the plan is against */
  map: PullMap;
  asPush: DraftAsPush;
  plan: PushPlan;
  /** what a pull says of the two; undefined when the transcripts are not the sequences' text */
  pull?: Pull;
  /** unpinned narration lines the composition plays from another take than they mean: nothing in the
   *  draft asks for the other, so they stay, and a pull writes the pin */
  otherTake: number[];
}

/** The draft's headings, and the composition's: the same, each before the same word? */
function sameHeadings(draft: string, map: PullMap): boolean {
  const inDraft = draftModel(draft).segments.flatMap((s) => (s.type === "heading" ? [s.text] : []));
  const inComp = map.lines.flatMap((l) => ("h" in l ? [l.h] : []));
  return inDraft.length === inComp.length && inDraft.every((h, i) => h === inComp[i]);
}

/** `sources`: names and transcripts, or names alone (`undefined` texts) when they cannot be read. */
export async function planDraft(project: ResolvedProject, sources: Sources<string | undefined>, comp: string, draft: string): Promise<DraftPlan> {
  const pulled = pullComp(project, comp);
  const refs = allSources(sources).map((s) => ({ role: s.role, seq: pickSequence(project, s.sequence) }));
  const narr = refs.find((r) => r.role === "narration")?.seq;
  const texts = allSources(sources).every((s) => s.transcript !== undefined) ? (sources as Sources<string>) : undefined;

  let pull: Pull | undefined;
  let narration: NarrationTakes | undefined;
  let otherTake: number[] = [];
  const map: PullMap = { ...pulled.map };
  if (texts) {
    try {
      pull = await pullComposition(structuredClone(project.doc), texts, comp, draft);
    } catch (e) {
      if (narr) throw e; // which take a line means is asked of the tape
    }
  } else if (narr) throw new Error("the narration's transcript is not there: run `descript sync` first");
  if (narr && texts && pull) {
    map.narrator = narratorOf(project, narr);
    const read = draftReader(texts);
    const tape = readTape(resolveProject(structuredClone(project.doc)), texts);
    const { takes: means, why } = await meantTakes(tape, draft, read);
    const played = tapePlayed(project, findTaus(project, comp), tape);
    const diffs = await takeDiffs(tape, draft, played, read);
    narration = {
      voice: map.narrator.voice,
      at: new Map([...means].map(([k, [a]]) => [k, tape.toks[a].t0])),
      why,
      retake: new Set(diffs.filter((d) => d.line.anchor && d.means).map((d) => pieceKey(d.line.first - 1, d.k))),
    };
    otherTake = [...new Set(diffs.filter((d) => !d.line.anchor).map((d) => d.line.first))];
  }

  // clips of none of the sources: their words stay
  const mine = new Set<string>(refs.map((r) => r.seq.mediaRef.id));
  const refOf = new Map(findTaus(project, comp).map((t) => [t.id, t.audioSegment?.mediaRefId]));
  const notMine = new Set(map.words.flatMap((w, i) => (mine.has(refOf.get(w.tau) ?? "") ? [] : [i])));
  const asPush = draftAsPush(draft, pulled.markdown, HESITATIONS, narration, { words: notMine, lines: new Set(pull ? saidApart(pull) : []) });

  // the text clips of lines that now play their recording
  const placed = new Set(asPush.added.map((a) => a.line));
  const dropTexts = (pull?.apart ?? []).filter((a) => a.why === "text" && a.lines.length && a.lines.every((l) => placed.has(l))).map((a) => a.tau);
  const done = !!pull && inStep(pull) && sameHeadings(draft, map);
  return { inStep: done, map, asPush, plan: planPush(project, map, done ? pulled.markdown : asPush.markdown, { dropTexts }), ...(pull ? { pull } : {}), otherTake };
}

const findTaus = (project: ResolvedProject, comp: string) => project.compositions.find((c) => (c.composition.name ?? "") === comp)?.taus ?? [];
