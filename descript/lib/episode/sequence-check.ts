/**
 * sequence-check.ts — `descript check`'s "sequence = transcript" link, for the one sequence an
 * episode's data.toml names.
 *
 * The sequence is chosen by `pickSequence`, the same function `descript sync` dumps the sequence
 * with (lib/episode/sequence-markdown.ts), so the two judge the same sequence. The comparison is
 * the seq-transcript-drift rule, run on that sequence alone: the transcript is handed to it for
 * that sequence's label only (the machine's registry may hold an older file under another
 * sequence's label, a twin's say), and over sequence twins (lib/sequence-twins.ts) the project is
 * resolved within it, so the other twin is not there to be compared.
 */

import type { DescriptDocument, ResolvedProject, ResolvedSequence, SequenceScope } from "../types.js";
import type { Issue } from "../lint/types.js";
import { resolveProject, sequenceLabel } from "../doc-helpers.js";
import { missingFor, type Missing } from "../lint/inputs.js";
import { allRules, runLint } from "../lint/index.js";
import { sequenceOf } from "../lint/subject.js";
import { twinGroups } from "../sequence-twins.js";
import { pickSequence } from "./sequence-markdown.js";

/** The sequence data.toml names (or the default, as sync takes it), and the scope that holds it
 *  apart from its twins (undefined when it has none). Throws as pickSequence does. */
export function namedSequence(project: ResolvedProject, name?: string): { seq: ResolvedSequence; label: string; scope?: SequenceScope } {
  const seq = pickSequence(project, name);
  const twinned = twinGroups(project.doc).some((g) => g.includes(seq.mediaRef.id));
  return { seq, label: sequenceLabel(seq), scope: twinned ? { sequenceRefIds: [seq.mediaRef.id] } : undefined };
}

/** The named sequence's text against `transcriptPath`: its seq-transcript-drift rows, or what
 *  the rule lacked (`notRun`). */
export function sequenceTranscriptDrift(
  doc: DescriptDocument,
  name: string | undefined,
  transcriptPath: string,
  projectId?: string,
): { label: string; issues: Issue[]; notRun?: Missing[] } {
  const { seq, label, scope } = namedSequence(resolveProject(doc), name);
  const rule = allRules.filter((r) => r.name === "seq-transcript-drift");
  const result = runLint(doc, rule, { projectId, transcripts: { [label]: transcriptPath }, ...(scope ? { scope } : {}) });
  const issues = (result.issuesByRule.get("seq-transcript-drift") ?? []).filter(
    (i) => sequenceOf(i.subject) === seq.mediaRef.id,
  );
  const notRun = missingFor(result.notRun.get("seq-transcript-drift"), label);
  return { label, issues, ...(notRun.length ? { notRun } : {}) };
}
