/** notices.ts — the banner's notes about the composition being worked in. */
import type { Labels } from "./labels.js";
import type { Place, Session } from "./session.js";
import type { BannerNote } from "../../lib/fst/routes.js";

export const bannerNotices = (labels: Labels, s: Session, { view, problem }: Place): BannerNote[] => [
  ...labels.notices(view.project, s.projectId),
  ...(view.gate.notice ? [view.gate.notice] : []),
  ...(problem ? [{ id: "sequence-scope", message: `${problem}. Edits are refused in this composition.` }] : []),
];
