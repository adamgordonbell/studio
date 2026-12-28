/**
 * lib/comp-roundtrip/apply-draft.ts — what `descript apply` would do: an episode's draft against its
 * composition, planned. The command loads, prints and saves; this decides.
 *
 * The draft is read as every other reader reads it (lib/episode/sources.ts), and "nothing to do" is
 * the one relation `check` and `pull` use (`inStep`). A clip that is of no source of the episode is
 * not the draft's: it stays where it is, whatever the draft says.
 */

import { advice, PROJECT } from "../command-line.js";
import { resolveProject } from "../doc-helpers.js";
import { HESITATIONS } from "../filler-detect.js";
import type { DescriptDocument, ResolvedProject } from "../types.js";
import { headingSides, inStep, pullComposition, unsaidClips, type ApartClip, type Pull } from "../episode/comp-plays.js";
import { tapePlayed } from "../episode/plays.js";
import { pickSequence } from "../episode/sequence-markdown.js";
import { draftReader, type Sources } from "../episode/sources.js";
import { draftModel } from "../build/draft-model.js";
import { whyUnplaced } from "../build/unplaced.js";
import { guessedIn, pieceKey, takeDiffs, type GuessedLine } from "../episode/takes.js";
import { unpinnedRepeats, type RepeatPin } from "../episode/pin-repeats.js";
import { readTape } from "../episode/tape.js";
import { draftAsPush, type DraftAsPush, type MeantPlaces } from "./from-draft.js";
import { applyPush, planPush, type PushPlan } from "./push.js";
import { pullComp, unlabelledVoice, type PullMap } from "./pull.js";

export interface DraftPlan {
  /** the composition already says the draft, headings and all: there is no plan */
  inStep: boolean;
  /** the composition as pulled, which the plan is against */
  map: PullMap;
  asPush: DraftAsPush;
  plan: PushPlan;
  /** lines that go in and are said again on the tape, with no `{@t}` and nothing around them that says which take */
  saidAgain: RepeatPin[];
  /** lines that go in at the nearest of several places, with no line around them that says which */
  guessed: GuessedLine[];
  /** heard clips the plan can neither take out nor match to a line: nothing is to be applied while there are any */
  unsaid: ApartClip[];
  /** what a pull says of the two; undefined when the transcripts are not the sequences' text */
  pull?: Pull;
}

/** `sources`: names and transcripts, or names alone (`undefined` texts) when they cannot be read.
 *  `recorded`: the draft the two were last in step with, when it is known. */
export async function planDraft(project: ResolvedProject, sources: Sources<string | undefined>, comp: string, draft: string, recorded?: string): Promise<DraftPlan> {
  const pulled = pullComp(project, comp);
  const seqs = sources.map((s) => pickSequence(project, s.sequence));
  const bare = seqs.find((_, i) => sources[i].unlabelled);
  const texts = sources.every((s) => s.transcript !== undefined) ? (sources as Sources<string>) : undefined;

  let pull: Pull | undefined;
  let meant: MeantPlaces | undefined;
  let guesses: GuessedLine[] = [];
  const map: PullMap = { ...pulled.map };
  if (texts) {
    try {
      pull = await pullComposition(structuredClone(project.doc), texts, comp, draft);
    } catch (e) {
      if (bare) throw e; // which take a line means is asked of the tape
    }
  } else if (bare) throw new Error(`a sequence's transcript file is not there, and which take a line means is read from it: ${advice("dump", PROJECT, { flags: { sequence: "<name>", output: "<file>" } })} writes one`);
  if (texts && pull) {
    if (bare) map.narrator = unlabelledVoice(project, bare);
    const read = draftReader(texts);
    const tape = readTape(resolveProject(structuredClone(project.doc)), texts);
    const { meant: all, diffs } = await takeDiffs(tape, draft, tapePlayed(project, findTaus(project, comp), tape), read);
    const { takes: means, why } = all;
    guesses = guessedIn(draftModel(draft).lines, all);
    // an unpinned line played from another place than it means asks for nothing: it stays, and a pull pins it
    meant = {
      ...(map.narrator ? { unlabelled: map.narrator.voice } : {}),
      at: new Map([...means].map(([k, [a]]) => [k, tape.toks[a].t0])),
      why: new Map([...why].map(([k, u]) => [k, whyUnplaced(u)])),
      retake: new Set(diffs.filter((d) => d.line.anchor && d.means).map((d) => pieceKey(d.line.first - 1, d.k))),
    };
  }

  const had = texts && pull && recorded !== undefined && pull.apart.some((a) => a.why === "no source" && !a.lines.length)
    ? await pullComposition(structuredClone(project.doc), texts, comp, recorded) : undefined;
  const unsaid = pull ? unsaidClips(pull, had) : [];

  // clips of none of the sources: their words stay
  const mine = new Set<string>(seqs.map((s) => s.mediaRef.id));
  const refOf = new Map(findTaus(project, comp).map((t) => [t.id, t.audioSegment?.mediaRefId]));
  const notMine = new Set(map.words.flatMap((w, i) => (mine.has(refOf.get(w.tau) ?? "") ? [] : [i])));
  const asPush = draftAsPush(draft, pulled.markdown, HESITATIONS, meant, { words: notMine, said: (pull?.apart ?? []).flatMap((a) => a.parts ?? []), asText: new Set(pull?.asText) }, recorded);

  // the text clips of lines that now play their recording
  const placed = new Set(asPush.added.map((a) => a.line));
  const dropTexts = (pull?.apart ?? []).filter((a) => a.why === "text" && a.lines.length && a.lines.every((l) => placed.has(l))).map((a) => a.tau);
  const done = !!pull && inStep(pull);
  const plan = planPush(project, map, done ? pulled.markdown : asPush.markdown, { dropTexts });
  // by the draft, not by the pull's words: a heading may stand before a line that is text in the composition, or a patch
  if (texts && pull) plan.headings = (after) => headingSides(after, texts, comp, draft);
  const saidAgain = texts && asPush.placed.length ? (await unpinnedRepeats(readTape(resolveProject(structuredClone(project.doc)), texts), draft)).filter((r) => asPush.placed.includes(r.line)) : [];
  return { inStep: done, map, asPush, plan, unsaid, saidAgain, guessed: guesses.filter((g) => asPush.placed.includes(g.line)), ...(pull ? { pull } : {}) };
}

/** Would an apply of the draft leave the composition as it is? Then what still differs is a pull's to write: a
 *  `{@t}` that was taken out, or one that names no take. */
export async function applyDoesNothing(doc: DescriptDocument, sources: Sources<string>, comp: string, draft: string): Promise<boolean> {
  const project = resolveProject(structuredClone(doc)), { asPush, map, plan, unsaid } = await planDraft(project, sources, comp, draft);
  if (unsaid.length || asPush.unplaced.length || plan.refusals.length) return false;
  const { touched, moves, headings } = applyPush(project, map, plan);
  return touched.size === 0 && moves === 0 && headings.length === 0;
}

const findTaus = (project: ResolvedProject, comp: string) => project.compositions.find((c) => (c.composition.name ?? "") === comp)?.taus ?? [];
