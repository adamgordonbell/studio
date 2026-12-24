/**
 * review-routes.ts — what the reader decides about the findings and leaves the project as it is: dismissals,
 * answers to review marks, merges looked at. All of it is files on this machine, so a read-only server
 * takes them too.
 *
 * In: the open session. Out: the files, and replies. Owns nothing. Must not know writes.
 */
import type { Exchange, RouteTable } from "./router.js";
import { elsewhere, type Session } from "./session.js";
import { noSuchComp } from "./read-routes.js";
import { MOVED } from "./write-pipeline.js";
import { asRef } from "../../lib/clock-types.js";
import { addIgnore, removeIgnore } from "../../lib/fst/ignores.js";
import { archiveSet, setFeedback } from "../../lib/fst/marks.js";
import { addMergeAcks } from "../../lib/fst/merge-acks.js";
import { readIgnore, readMarkClear, readMarkFeedback, readOnProject, refused } from "../../lib/fst/read-body.js";
import { OTHER_PROJECT } from "../../lib/fst/refusal.js";
import { pickCompByName } from "../../lib/pick-comp.js";

type ReviewPath = "/ignore" | "/unignore" | "/ack-merges" | "/marks/feedback" | "/marks/clear";

export function reviewRoutes(o: { session: () => Session }): Pick<RouteTable, ReviewPath> {
  /** The one way in to these files: the body is read, and it is about the project that is open. */
  const about = (act: (x: Exchange, s: Session, body: Record<string, unknown>) => void) => async (x: Exchange): Promise<void> => {
    const body = await x.body();
    const of = readOnProject(body);
    if (refused(of)) return x.sendError(400, of);
    const s = o.session();
    const other = elsewhere(s, of.projectId, "this");
    if (other) return x.sendError(OTHER_PROJECT, other);
    if (of.baseSeq !== undefined && of.baseSeq !== s.seq) return x.sendError(409, { error: MOVED });
    try {
      act(x, s, body);
    } catch (e) {
      x.sendError(400, { ok: false, error: (e as Error).message });
    }
  };
  const ignore = (route: "/ignore" | "/unignore") => about((x, s, body) => {
    const { projectId } = s;
    const row = readIgnore(body);
    if (refused(row)) return x.sendError(400, row);
    const { project } = s.at(row.comp).view;
    if (row.comp !== undefined && !pickCompByName(project.compositions, row.comp)) return x.sendError(404, { error: noSuchComp(project, row.comp) });
    // The row says which finding it is by its place on the recordings, so one listed before an edit is still its own.
    const { rule, speaker, s0, s1, run, cutEdge, raw, text, comp } = row;
    const list =
      route === "/ignore"
        ? addIgnore(projectId, { rule, speaker, s0: asRef(s0), s1: asRef(s1), run: run && [asRef(run[0]), asRef(run[1])], cutEdge, raw, text, comp })
        : removeIgnore(projectId, row);
    x.sendJson(route, { ok: true, ignored: list.length });
  });
  return {
    "/ignore": ignore("/ignore"),
    "/unignore": ignore("/unignore"),
    // These merges, by their commits: the command line stops warning of them too, and a later one warns anew.
    "/ack-merges": about((x, s) => {
      addMergeAcks(s.projectId, s.warnings.map((w) => w.id));
      s.warnings = [];
      x.sendJson("/ack-merges", { ok: true });
    }),
    "/marks/feedback": about((x, { projectId }, body) => {
      const { set, id, choices, verdict, note } = readMarkFeedback(body);
      x.sendJson("/marks/feedback", { ok: true, answered: Object.keys(setFeedback(projectId, set, id, { choices, verdict, note })).length });
    }),
    "/marks/clear": about((x, { projectId }, body) => x.sendJson("/marks/clear", { ok: true, archived: archiveSet(projectId, readMarkClear(body).set) })),
  };
}
