/**
 * review-routes.ts — what the reader decides about the findings and leaves the project as it is: dismissals,
 * answers to review marks, merges looked at. All of it is files on this machine, so a read-only server
 * takes them too.
 *
 * In: the open session, its findings. Out: the files, and replies. Owns nothing. Must not know writes.
 */
import type { LintPlane } from "./lint-plane.js";
import type { Exchange, RouteTable } from "./router.js";
import type { Session } from "./session.js";
import { asRef } from "../../lib/clock-types.js";
import { placeOfRow, unignoreProbe } from "../../lib/fst/ignore-row.js";
import { addIgnore, readIgnores, removeIgnore } from "../../lib/fst/ignores.js";
import { archiveSet, setFeedback } from "../../lib/fst/marks.js";
import { addMergeAcks } from "../../lib/fst/merge-acks.js";
import { readIgnore, readMarkClear, readMarkFeedback, refused } from "../../lib/fst/read-body.js";

type ReviewPath = "/ignore" | "/unignore" | "/ack-merges" | "/marks/feedback" | "/marks/clear";

export function reviewRoutes(o: { session: () => Session; lint: Pick<LintPlane, "issues"> }): Pick<RouteTable, ReviewPath> {
  const ignore = (route: "/ignore" | "/unignore") => async (x: Exchange): Promise<void> => {
    const row = readIgnore(await x.body());
    if (refused(row)) return x.sendError(400, row);
    const s = o.session();
    // Which finding the row is, in the document as it is now: a row from before an edit upstream is refused,
    // never kept for another place (lib/fst/ignore-row.ts).
    const issues = await o.lint.issues(s.at(row.comp).view);
    try {
      const { rule, speaker, s0, s1, run, text, comp } = row;
      const list =
        route === "/ignore"
          ? addIgnore(s.projectId, { rule, speaker, s0: asRef(s0), s1: asRef(s1), run: run && [asRef(run[0]), asRef(run[1])], raw: placeOfRow(issues, row), text, comp })
          : removeIgnore(s.projectId, unignoreProbe(issues, readIgnores(s.projectId), row));
      x.sendJson(route, { ok: true, ignored: list.length });
    } catch (e) {
      x.sendError(409, { error: (e as Error).message });
    }
  };
  const orRefuse = (x: Exchange, act: () => void): void => {
    try {
      act();
    } catch (e) {
      x.sendError(400, { ok: false, error: (e as Error).message });
    }
  };
  return {
    "/ignore": ignore("/ignore"),
    "/unignore": ignore("/unignore"),
    // These merges, by their commits: the command line stops warning of them too, and a later one warns anew.
    "/ack-merges": (x) => {
      const s = o.session();
      addMergeAcks(s.projectId, s.warnings.map((w) => w.id));
      s.warnings = [];
      x.sendJson("/ack-merges", { ok: true });
    },
    "/marks/feedback": async (x) => {
      const { set, id, choices, verdict, note } = readMarkFeedback(await x.body());
      orRefuse(x, () => x.sendJson("/marks/feedback", { ok: true, answered: Object.keys(setFeedback(o.session().projectId, set, id, { choices, verdict, note })).length }));
    },
    "/marks/clear": async (x) => {
      const { set } = readMarkClear(await x.body());
      orRefuse(x, () => x.sendJson("/marks/clear", { ok: true, archived: archiveSet(o.session().projectId, set) }));
    },
  };
}
