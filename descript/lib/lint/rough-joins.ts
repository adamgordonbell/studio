/**
 * rough-joins.ts — what an edit's new joins would sound like, before it is saved.
 *
 * In: a project before and after an edit made in memory, the composition, each track's level and where its
 * labels are. Out: the cuts of the edited composition that land on a sound (loud at the edge, or the other
 * speaker's) and were not there before. It judges nothing itself: `tau-cut-sound` does, on both documents.
 * Must not know which command asked, nor fetch anything.
 */
import { requireComposition } from "../pick-comp.js";
import type { DescriptDocument, ResolvedProject } from "../types.js";
import { formatTimeTenths } from "../utils.js";
import { runLint, type LintSupplied } from "./index.js";
import { cannotRun, missingText, type Missing } from "./inputs.js";
import { tauCutSoundRule } from "./rules/tau-cut-sound.js";
import type { Issue } from "./types.js";

export interface RoughJoin {
  /** s, where it plays in the composition as edited */
  at: number;
  tauId: string;
  edge: "start" | "end";
  /** what is wrong there, as the row it will be says it */
  said: string;
}

/** s — the same cut: its instant on the speaker's own recording, which no edit moves, this close */
const SAME_CUT = 0.03;

export type Heard = Required<Pick<LintSupplied, "tracks">> & Pick<LintSupplied, "labelsDir" | "projectId">;

export function roughJoins(before: ResolvedProject, after: ResolvedProject, comp: string, heard: Heard): { joins: RoughJoin[]; missing: readonly Missing[] } {
  const cuts = (p: ResolvedProject): { rows: Issue<"tau-cut-sound">[]; missing: readonly Missing[] } => {
    const { id } = requireComposition(p.compositions, comp).composition;
    const only: DescriptDocument = { ...p.doc, compositions: p.doc.compositions.filter((c) => c.id === id) };
    const { issuesByRule, notRun } = runLint(only, [tauCutSoundRule], { ...heard, whole: p.doc });
    return { rows: (issuesByRule.get("tau-cut-sound") ?? []) as Issue<"tau-cut-sound">[], missing: notRun.get("tau-cut-sound") ?? [] };
  };
  const had = cuts(before).rows, { rows, missing } = cuts(after);
  const joins = rows
    .filter(({ data: a }) => !had.some(({ data: b }) => a.speaker === b.speaker && a.kind === b.kind && Math.abs(a.srcStart - b.srcStart) < SAME_CUT))
    .map(({ data, message }) => ({ at: data.compTime, tauId: data.tauId, edge: data.kind, said: message.split("; ")[0] }))
    .sort((a, b) => a.at - b.at);
  return { joins, missing };
}

/** The warning, a line each. `missing`: what the check had not got, so could not judge. */
export function roughJoinLines({ joins, missing }: ReturnType<typeof roughJoins>, most = 20): string[] {
  if (cannotRun(missing)) return [`rough joins: not checked (${missingText(missing)})`];
  const but = missing.length > 0 ? ` (${missingText(missing)}: not judged there)` : "";
  if (joins.length === 0) return [`rough joins: ✓ no new join lands on a sound${but}`];
  return [
    `rough joins: ⚠ ${joins.length} new join(s) land on a sound. Nothing is refused: listen, or fix them after${but}`,
    ...joins.slice(0, most).map((j) => `  ${formatTimeTenths(j.at).padStart(8)}  ${j.said}`),
    ...(joins.length > most ? [`  … and ${joins.length - most} more`] : []),
  ];
}
