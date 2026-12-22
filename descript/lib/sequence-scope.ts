/**
 * sequence-scope.ts — which sequence a track-level command acts on, when the project has twins.
 *
 * Twins are sequences over the same recordings (lib/sequence-twins.ts). A track-level tool must
 * act on exactly one of them: the one `--sequence` names, or, where a composition is the target,
 * the one that composition plays. Never the first by default — with no way to tell, it refuses
 * and lists the sequences. A project without twins needs no flag and gets no scope: it resolves
 * exactly as before.
 *
 * The command resolves its target once (`resolveSequenceScope`), then works on
 * `scopedProject(...)`; `applyEdits` keeps the scope on every project it returns, and a caller
 * that re-resolves a document (`resolveProject(doc, { scope })`) passes it back in.
 */

import type { ResolvedProject, ResolvedSequence, SequenceScope } from "./types.js";
import { resolveProject, sequenceLabel } from "./doc-helpers.js";
import { twinGroups } from "./sequence-twins.js";
import type { SeqRefId } from "./id-types.js";

export interface ScopeTarget {
  /** `--sequence <name>`: a sequence label (an exact match, case ignored, else the only one containing it) */
  sequence?: string;
  /** `--composition <name>`: the composition the command edits (an exact name, else case ignored, else the only one containing it) */
  composition?: string;
}

const quote = (ss: ResolvedSequence[]) => ss.map((s) => `"${sequenceLabel(s)}"`).join(", ");

function findSequence(project: ResolvedProject, query: string): ResolvedSequence {
  const q = query.trim().toLowerCase();
  const exact = project.sequences.filter((s) => sequenceLabel(s).toLowerCase() === q);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw new Error(`--sequence "${query}" names ${exact.length} sequences (${quote(exact)}); rename one in Descript`);
  const part = project.sequences.filter((s) => sequenceLabel(s).toLowerCase().includes(q));
  if (part.length === 1) return part[0];
  if (part.length > 1) throw new Error(`--sequence "${query}" matches ${part.length} sequences: ${quote(part)}. Name one exactly.`);
  throw new Error(`--sequence "${query}" names no sequence. Sequences: ${quote(project.sequences) || "(none)"}`);
}

function findComposition(project: ResolvedProject, query: string) {
  const comps = project.compositions;
  const name = (c: (typeof comps)[number]) => c.composition.name ?? "";
  const exact = comps.filter((c) => name(c) === query);
  if (exact.length >= 1) return exact[0];
  const q = query.toLowerCase();
  const ci = comps.filter((c) => name(c).toLowerCase() === q);
  if (ci.length >= 1) return ci[0];
  const part = comps.filter((c) => name(c).toLowerCase().includes(q));
  return part.length === 1 ? part[0] : undefined;
}

/**
 * The scope a command acts in, from its `--sequence` / `--composition`, on the WHOLE project.
 * Undefined when the project has no twins (nothing to choose; behaviour as before). Throws, with
 * the sequence names, when a twin group can't be told apart, or when the two flags disagree.
 */
export function resolveSequenceScope(project: ResolvedProject, target: ScopeTarget): SequenceScope | undefined {
  const groups = twinGroups(project.doc);
  if (groups.length === 0) return undefined;
  const seqById = new Map(project.sequences.map((s) => [s.mediaRef.id as string, s]));
  const label = (id: string) => (seqById.get(id) ? sequenceLabel(seqById.get(id)!) : id.slice(0, 8));
  const members = (g: string[]) => g.map((id) => `"${label(id)}"`).join(", ");
  const chosen = new Set<string>();

  if (target.sequence) chosen.add(findSequence(project, target.sequence).mediaRef.id);

  let compNote = "";
  if (target.composition) {
    const comp = findComposition(project, target.composition);
    if (comp) {
      const cited = new Set(comp.taus.map((t) => t.audioSegment?.mediaRefId).filter((x): x is string => !!x));
      for (const g of groups) {
        const plays = g.filter((id) => cited.has(id));
        if (plays.length > 1) {
          throw new Error(`composition "${comp.composition.name}" plays ${plays.length} sequences over the same recordings (${members(plays)}); a track-level edit can't act on both`);
        }
        if (plays.length === 0) continue;
        const other = g.find((id) => id !== plays[0] && chosen.has(id));
        if (other) {
          throw new Error(`--sequence "${label(other)}" but composition "${comp.composition.name}" plays "${label(plays[0])}", a sequence over the same recordings`);
        }
        chosen.add(plays[0]);
      }
      if (!groups.some((g) => g.some((id) => cited.has(id)))) compNote = ` (composition "${comp.composition.name}" plays none of them)`;
    }
  }

  const open = groups.filter((g) => !g.some((id) => chosen.has(id)));
  if (open.length > 0) {
    const lists = open.map((g) => members(g)).join("; ");
    throw new Error(
      `this project has sequences over the same recordings: ${lists}${compNote}. ` +
        `A track-level edit acts on one of them: name it with --sequence <name>${target.composition ? "" : " (or give the --composition it plays)"}.`,
    );
  }
  return { sequenceRefIds: [...chosen] };
}

/** The project resolved within `scope` (the same object when there is none). */
export function scopedProject(project: ResolvedProject, scope: SequenceScope | undefined): ResolvedProject {
  if (!scope) return project;
  return resolveProject(project.doc, { scope });
}

/** For a command's log: the sequences a scope chose, by label. */
export function describeScope(project: ResolvedProject, scope: SequenceScope | undefined): string | undefined {
  if (!scope) return undefined;
  return project.sequences
    .filter((s) => scope.sequenceRefIds.includes(s.mediaRef.id))
    .map((s) => `"${sequenceLabel(s)}"`)
    .join(", ");
}

/** The project as a command acting on the one sequence `seqRefId` sees it: resolved without
 *  that sequence's twins when it has any, else the same object. For per-sequence loops (the
 *  return gate) over a project that may hold twins. */
export function withinSequence(project: ResolvedProject, seqRefId: SeqRefId): ResolvedProject {
  const twinned = twinGroups(project.doc).some((g) => g.includes(seqRefId));
  if (!twinned) return project;
  return resolveProject(project.doc, { scope: { sequenceRefIds: [seqRefId] } });
}
