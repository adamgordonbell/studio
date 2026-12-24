/** notices.ts — the banner's notes about the composition being worked in. */
import type { Labels } from "./labels.js";
import type { Place, Session } from "./session.js";
import { wayOut } from "../../lib/mend.js";
import { DAMAGE_NOTE, type BannerNote } from "../../lib/fst/routes.js";
import type { ResolvedProject } from "../../lib/types.js";

/** Damage the project has that stops every save, or that a repair mends (lib/mend.ts); null: none. */
export function damageNotice(project: ResolvedProject, projectId: string): BannerNote | null {
  const way = wayOut(project, projectId);
  if (!way) return null;
  const why = [
    ...(way.repairs.length ? [`Repair: ${way.repairs.join(", ")}.`, "It is one write: undo takes it back."] : []),
    ...way.byHand.map((h) => `By hand: ${h}.`),
  ].join("\n");
  return { id: DAMAGE_NOTE, message: way.head, why, ...(way.repairs.length ? { repair: true as const } : {}) };
}

export const bannerNotices = (labels: Labels, s: Session, { view, problem }: Place): BannerNote[] => [
  ...[damageNotice(view.project, s.projectId)].filter((n) => n !== null),
  ...labels.notices(view.project, s.projectId),
  ...(view.gate.notice ? [view.gate.notice] : []),
  ...(problem ? [{ id: "sequence-scope", message: `${problem}. Edits are refused in this composition.` }] : []),
];
