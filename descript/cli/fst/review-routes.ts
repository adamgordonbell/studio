/**
 * review-routes.ts — what the reader decides about the findings and leaves the project as it is: dismissals,
 * answers to review marks, merges looked at. All of it is files on this machine, so a read-only server
 * takes them too.
 *
 * In: the open session. Out: the files, and replies. Owns nothing. Must not know writes.
 */
import type { Exchange, RouteTable } from "./router.js";
import type { Session } from "./session.js";
import { asRef } from "../../lib/clock-types.js";
import { addIgnore, removeIgnore } from "../../lib/fst/ignores.js";
import { archiveSet, setFeedback } from "../../lib/fst/marks.js";
import { addMergeAcks } from "../../lib/fst/merge-acks.js";
import { readIgnore, readMarkClear, readMarkFeedback, refused } from "../../lib/fst/read-body.js";

type ReviewPath = "/ignore" | "/unignore" | "/ack-merges" | "/marks/feedback" | "/marks/clear";

export function reviewRoutes(o: { session: () => Session }): Pick<RouteTable, ReviewPath> {
  const ignore = (route: "/ignore" | "/unignore") => async (x: Exchange): Promise<void> => {
    const row = readIgnore(await x.body());
    if (refused(row)) return x.sendError(400, row);
    const { projectId } = o.session();
    // The row says which finding it is by its place on the recordings, so one listed before an edit is still its own.
    const { rule, speaker, s0, s1, run, raw, text, comp } = row;
    const list =
      route === "/ignore"
        ? addIgnore(projectId, { rule, speaker, s0: asRef(s0), s1: asRef(s1), run: run && [asRef(run[0]), asRef(run[1])], raw, text, comp })
        : removeIgnore(projectId, row);
    x.sendJson(route, { ok: true, ignored: list.length });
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
