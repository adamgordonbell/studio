/**
 * lib/comp-roundtrip/pull-bare.ts — a pull with its narration written as a draft writes it: bare, and
 * with a `{@t}` on a line, of any source, whose clip plays another place than the line would mean.
 */

import type { ResolvedProject } from "../types.js";
import { pickSequence, sourceMarkdown } from "../episode/sequence-markdown.js";
import { mapTranscripts, draftReader, type Sources } from "../episode/sources.js";
import { tapePlayed } from "../episode/plays.js";
import { pinTakes } from "../episode/takes.js";
import { readTape } from "../episode/tape.js";
import { findComp } from "../comp-edits.js";
import { narratorOf, writePull, type PullResult } from "./pull.js";

/** `sources`: which sequence is what. Their words are read from the project, not from the files. */
export async function pullBare(project: ResolvedProject, pulled: PullResult, sources: Sources<unknown>): Promise<PullResult> {
  if (!sources.narration) return pulled;
  const narrator = narratorOf(project, pickSequence(project, sources.narration.sequence));
  const ofClip = new Map(findComp(project, pulled.map.comp).taus.map((t) => [t.id, t.audioSegment?.mediaRefId]));
  const bare = pulled.map.lines.map((l) => "sp" in l && ofClip.get(pulled.map.words[l.w[0]].tau) === narrator.ref);
  const { markdown, timed } = writePull(pulled.map, undefined, bare);
  const own = mapTranscripts(sources, (_, s) => sourceMarkdown(structuredClone(project.doc), s));
  const tape = readTape(project, own);
  const { draft } = await pinTakes(tape, markdown, tapePlayed(project, findComp(project, pulled.map.comp).taus, tape), draftReader(sources));
  return { markdown: draft, timed, map: { ...pulled.map, narrator } };
}
