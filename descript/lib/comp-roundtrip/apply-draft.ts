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
import { headingSides, inStep, pullComposition, saidApart, type Pull } from "../episode/comp-plays.js";
import { tapePlayed } from "../episode/plays.js";
import { pickSequence } from "../episode/sequence-markdown.js";
import { allSources, draftReader, type Sources } from "../episode/sources.js";
import { whyUnplaced } from "../build/unplaced.js";
import { pieceKey, takeDiffs } from "../episode/takes.js";
import { unpinnedRepeats, type RepeatPin } from "../episode/pin-repeats.js";
import { readTape } from "../episode/tape.js";
import { draftAsPush, type DraftAsPush, type MeantPlaces } from "./from-draft.js";
import { planPush, type PushPlan } from "./push.js";
import { narratorOf, pullComp, type PullMap } from "./pull.js";

export interface DraftPlan {
  /** the composition already says the draft, headings and all: there is no plan */
  inStep: boolean;
  /** the composition as pulled, which the plan is against */
  map: PullMap;
  asPush: DraftAsPush;
  plan: PushPlan;
  /** lines that go in and are said again on the tape, with no `{@t}` and nothing around them that says which take */
  saidAgain: RepeatPin[];
  /** what a pull says of the two; undefined when the transcripts are not the sequences' text */
  pull?: Pull;
}

/** `sources`: names and transcripts, or names alone (`undefined` texts) when they cannot be read. */
export async function planDraft(project: ResolvedProject, sources: Sources<string | undefined>, comp: string, draft: string): Promise<DraftPlan> {
  const pulled = pullComp(project, comp);
  const refs = allSources(sources).map((s) => ({ role: s.role, seq: pickSequence(project, s.sequence) }));
  const narr = refs.find((r) => r.role === "narration")?.seq;
  const texts = allSources(sources).every((s) => s.transcript !== undefined) ? (sources as Sources<string>) : undefined;

  let pull: Pull | undefined;
  let meant: MeantPlaces | undefined;
  const map: PullMap = { ...pulled.map };
  if (texts) {
    try {
      pull = await pullComposition(structuredClone(project.doc), texts, comp, draft);
    } catch (e) {
      if (narr) throw e; // which take a line means is asked of the tape
    }
  } else if (narr) throw new Error("a sequence's transcript file is not there, and the narration's takes are read from it: `descript dump <project> --sequence <name> --output <file>` writes one");
  if (texts && pull) {
    if (narr) map.narrator = narratorOf(project, narr);
    const read = draftReader(texts);
    const tape = readTape(resolveProject(structuredClone(project.doc)), texts);
    const { meant: { takes: means, why }, diffs } = await takeDiffs(tape, draft, tapePlayed(project, findTaus(project, comp), tape), read);
    // an unpinned line played from another place than it means asks for nothing: it stays, and a pull pins it
    meant = {
      ...(map.narrator ? { narrator: map.narrator.voice } : {}),
      at: new Map([...means].map(([k, [a]]) => [k, tape.toks[a].t0])),
      why: new Map([...why].map(([k, u]) => [k, whyUnplaced(u)])),
      tied: new Set([...why].flatMap(([k, u]) => (u.kind === "ambiguous" ? [k] : []))),
      retake: new Set(diffs.filter((d) => d.line.anchor && d.means).map((d) => pieceKey(d.line.first - 1, d.k))),
    };
  }

  // clips of none of the sources: their words stay
  const mine = new Set<string>(refs.map((r) => r.seq.mediaRef.id));
  const refOf = new Map(findTaus(project, comp).map((t) => [t.id, t.audioSegment?.mediaRefId]));
  const notMine = new Set(map.words.flatMap((w, i) => (mine.has(refOf.get(w.tau) ?? "") ? [] : [i])));
  const asPush = draftAsPush(draft, pulled.markdown, HESITATIONS, meant, { words: notMine, lines: new Set(pull ? saidApart(pull) : []) });

  // the text clips of lines that now play their recording
  const placed = new Set(asPush.added.map((a) => a.line));
  const dropTexts = (pull?.apart ?? []).filter((a) => a.why === "text" && a.lines.length && a.lines.every((l) => placed.has(l))).map((a) => a.tau);
  const done = !!pull && inStep(pull);
  const plan = planPush(project, map, done ? pulled.markdown : asPush.markdown, { dropTexts });
  // by the draft, not by the pull's words: a heading may stand before a line that is text in the composition, or a patch
  if (texts && pull) plan.headings = (after) => headingSides(after, texts, comp, draft);
  const saidAgain = texts && asPush.placed.length ? (await unpinnedRepeats(readTape(resolveProject(structuredClone(project.doc)), texts), draft)).filter((r) => asPush.placed.includes(r.line)) : [];
  return { inStep: done, map, asPush, plan, saidAgain, ...(pull ? { pull } : {}) };
}

const findTaus = (project: ResolvedProject, comp: string) => project.compositions.find((c) => (c.composition.name ?? "") === comp)?.taus ?? [];
