/**
 * lib/episode/sequence-markdown.ts — a sequence's combined transcript as `> speaker:` markdown,
 * exactly as stored. What `descript dump --sequence` prints, and the text `descript sync`
 * carries into the episode's transcript file. One whose file is bare is written bare
 * (lib/episode/sources.ts).
 */

import { advice, PROJECT } from "../command-line.js";
import { twinGroups } from "../sequence-twins.js";
import { resolveProject, sequenceLabel } from "../doc-helpers.js";
import { sequenceToScript } from "../script-convert.js";
import { coalesceScript, flattenInternalParagraphs, scriptToMarkdown } from "../script.js";
import type { DescriptDocument, ResolvedProject, ResolvedSequence } from "../types.js";
import { readingOf, type Source } from "./sources.js";

/** Pick a sequence: by name, else the multi-track one, else the first. */
export function pickSequence(resolved: ResolvedProject, name?: string): ResolvedSequence {
  const seqs = resolved.sequences;
  const label = sequenceLabel;
  if (name) {
    const byName = seqs.find((s) => label(s).toLowerCase() === name.toLowerCase());
    if (!byName) throw new Error(`no sequence named "${name}" (have: ${seqs.map(label).join(", ")})`);
    return byName;
  }
  const pick = seqs.find((s) => s.tracks.length >= 2) ?? seqs[0];
  // Over sequence twins (lib/sequence-twins.ts) the default would be the first of several
  // sequences with the same tracks: refuse rather than guess.
  const twins = pick ? twinGroups(resolved.doc).find((g) => g.includes(pick.mediaRef.id)) : undefined;
  if (twins) {
    const names = seqs.filter((s) => twins.includes(s.mediaRef.id)).map((s) => `"${label(s)}"`).join(", ");
    throw new Error(`the project has sequences over the same recordings (${names}): name one (\`name\` under [descript.sequence] in the episode's data.toml, or --sequence)`);
  }
  return pick;
}

/**
 * Dump a SEQUENCE's combined source transcript, exactly as stored.
 *
 * `dump` reports; it does not derive. This used to roll the sequence up from
 * the tracks first (an in-memory `rebuildSequenceFromTracks`) so the output
 * matched the derivation `replace-sequence-transcript` lifts onto. The cost was
 * that the stored combined alignment — the thing `build` actually matches
 * against and a composition actually reads — could never be seen, so a project
 * whose stored L3 had drifted dumped a clean transcript and looked healthy.
 * That masked a real defect for four days.
 *
 * With `create-project` and every edit path now writing L3 through the one
 * derivation, stored and rebuilt agree, and the honest reading is the useful
 * one. Where they disagree, that IS the finding — `descript lint` is the place
 * to surface it, not a silent fixup inside a read command.
 */
export function sequenceMarkdown(
  doc: DescriptDocument,
  seqName: string | undefined,
  /** `bare`: no labels, for a transcript written so */
  opts: { coalesce?: boolean; bare?: boolean },
): string {
  const resolved = resolveProject(doc);
  const seq = pickSequence(resolved, seqName);
  // Refusing beats emitting a plausible transcript. This output is what gets
  // cleaned and fed back through `replace-sequence-transcript`; if the words are
  // a track roll-up rather than the sequence's own, the round-trip would lift
  // edits onto a base the project does not hold.
  if (seq.wordsAreDerived) {
    throw new Error(
      `sequence ${seq.mediaRef.id.slice(0, 8)}: combined transcript text does not pair with its stored alignment, ` +
        `so a dump would show words rolled up from the tracks rather than what the project holds. ` +
        `This is damage — run ${advice("lint", PROJECT)} (rule seq-text-unpairable) and repair before dumping.`,
    );
  }
  const raw = sequenceToScript(seq, resolved.voiceMap);
  const script = flattenInternalParagraphs(opts.coalesce === false ? raw : coalesceScript(raw));
  return scriptToMarkdown(opts.bare ? { ...script, segments: script.segments.map(({ speaker: _, ...s }) => s) } : script);
}

/** A source's sequence as its transcript file is written: bare when the file is, or is to be. */
export const sourceMarkdown = (doc: DescriptDocument, { transcript = "", ...source }: Omit<Source, "transcript"> & { transcript?: string }): string =>
  sequenceMarkdown(doc, source.sequence, { bare: readingOf({ ...source, transcript }).voice !== undefined });
