/**
 * lib/comp-roundtrip/pull-bare.ts — a pull written as a draft is: the unlabelled speaker's lines
 * bare, and a `{@t}` on a line whose clip plays another place than the line would mean.
 */

import type { ResolvedProject } from "../types.js";
import { pickSequence, sourceMarkdown } from "../episode/sequence-markdown.js";
import { draftReader, unlabelledSource, type Sources } from "../episode/sources.js";
import { tapePlayed } from "../episode/plays.js";
import { pinTakes } from "../episode/takes.js";
import { readTape } from "../episode/tape.js";
import { findComp } from "../comp-edits.js";
import { unlabelledVoice, writePull, type PullResult } from "./pull.js";

/** `sources`: which sequence is what. Their words are read from the project, not from the files. With none unlabelled the pull stays as it is. */
export async function pullBare(project: ResolvedProject, pulled: PullResult, sources: Sources<unknown>): Promise<PullResult> {
  const bareOnes = unlabelledSource(sources);
  if (!bareOnes) return pulled;
  const narrator = unlabelledVoice(project, pickSequence(project, bareOnes.sequence));
  const ofClip = new Map(findComp(project, pulled.map.comp).taus.map((t) => [t.id, t.audioSegment?.mediaRefId]));
  const bare = pulled.map.lines.map((l) => "sp" in l && ofClip.get(pulled.map.words[l.w[0]].tau) === narrator.ref);
  const { markdown, timed } = writePull(pulled.map, undefined, bare);
  const own = sources.map((s) => ({ ...s, transcript: sourceMarkdown(structuredClone(project.doc), { sequence: s.sequence, unlabelled: s.unlabelled }) }));
  const tape = readTape(project, own);
  const { draft } = await pinTakes(tape, markdown, tapePlayed(project, findComp(project, pulled.map.comp).taus, tape), draftReader(sources));
  return { markdown: draft, timed, map: { ...pulled.map, narrator } };
}
