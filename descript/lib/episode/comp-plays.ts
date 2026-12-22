/**
 * lib/episode/comp-plays.ts — read from a project what a composition plays, and compare it
 * with its draft (comp-to-draft.ts does the comparing; this is the reading).
 *
 * Shared by `descript pull` (which writes the result) and `descript check` (which only asks
 * whether there is one). The check's "composition = draft" link is exactly "a pull would
 * change nothing": the same code answers both, so they cannot disagree.
 */

import { resolveProject } from "../doc-helpers.js";
import { isActiveAudioTau } from "../coordinate-clock.js";
import { HESITATIONS } from "../filler-detect.js";
import type { DescriptDocument } from "../types.js";
import { pickSequence } from "./sequence-markdown.js";
import fs from "node:fs";
import { compToDraft, type PullResult } from "./comp-to-draft.js";
import { loadEpisodePointers } from "./pointers.js";

interface RawTau {
  isScriptClip?: boolean;
  isBlocked?: boolean;
  audioSegment?: { mediaRefId?: string; offset?: number; duration?: number };
}
interface RawComp {
  name?: string;
  timeline?: { superTau?: { taus?: RawTau[] } };
}

/** The draft patched to say what composition `compName` plays. Throws when the project has no
 *  such composition, or the transcript is not the sequence's text (run `descript sync`). */
export function pullComposition(doc: DescriptDocument, sequenceName: string | undefined, compName: string, transcript: string, draft: string): PullResult {
  const seq = pickSequence(resolveProject(doc), sequenceName);
  const comp = ((doc as unknown as { compositions?: RawComp[] }).compositions ?? []).find((c) => c.name === compName);
  if (!comp) throw new Error(`the project has no composition "${compName}"`);
  // What plays from this sequence, in order. A script clip is text with no audio and a blocked
  // clip is skipped on playback: neither is heard. Clips from another sequence (narration) are
  // not this transcript's words and are left to their own draft lines.
  const clips = (comp.timeline?.superTau?.taus ?? []).flatMap((t) => {
    if (!isActiveAudioTau(t) || t.audioSegment.mediaRefId !== seq.mediaRef.id) return [];
    const { offset, duration } = t.audioSegment;
    return offset != null && duration != null ? [{ s0: offset, s1: offset + duration }] : [];
  });
  const words = seq.formattedWords.map((w) => ({ text: w.bare ?? w.formatted ?? "", t0: w.startTime, t1: w.endTime }));
  return compToDraft(transcript, draft, words, clips, HESITATIONS);
}

/**
 * The episode's compositions whose drafts say exactly what they play in `doc`.
 *
 * Asked BEFORE a sequence edit. A change under a composition's clips (a mute undone, a
 * talked-over word brought back) changes what the composition plays without anyone touching
 * it or its draft, so afterwards neither side "was edited": the draft simply has to follow.
 * That is only safe to do unasked for a draft that was in step going in, which is what this
 * answers; one with edits waiting to be applied is left for its owner.
 */
export function compositionsInStep(dataToml: string, doc: DescriptDocument): string[] {
  const ptr = loadEpisodePointers(dataToml);
  return ptr.compositions.flatMap((c) => {
    if (!ptr.sequenceTranscript || c.transcript !== ptr.sequenceTranscript || !fs.existsSync(c.draft) || !fs.existsSync(c.transcript)) return [];
    try {
      return pullComposition(doc, ptr.sequenceName, c.name, fs.readFileSync(c.transcript, "utf8"), fs.readFileSync(c.draft, "utf8")).changes.length === 0 ? [c.name] : [];
    } catch {
      return []; // no such composition, or the transcript was already out of step
    }
  });
}
