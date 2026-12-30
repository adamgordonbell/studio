/**
 * write-routes.ts — the routes that edit the project: what is refused at the door, and how a write is
 * answered.
 *
 * In: a request, the pipeline, and whether an edit could be saved now. Out: a write in the pipeline, and its
 * reply. Owns nothing. Must not know how a write is applied or saved.
 */
import type { HealthWatch } from "./health.js";
import { noSuchComp } from "./read-routes.js";
import type { Exchange, RouteTable } from "./router.js";
import { elsewhere } from "./session.js";
import type { WritePipeline } from "./write-pipeline.js";
import { EDIT_READERS, readEditCommon, refused, type EditBodyPath } from "../../lib/fst/read-body.js";
import { OTHER_PROJECT } from "../../lib/fst/refusal.js";
import type { EditPath, EditReply } from "../../lib/fst/routes.js";
import { must } from "../../lib/maps.js";

export interface WriteDoor {
  pipeline: WritePipeline;
  allowWrite: boolean;
  health: HealthWatch;
  /** asked for an edit with the save check down: try it now, not at the next half minute */
  tryCheck: () => void;
  /** draining for a restart or a stop */
  stopping: () => boolean;
}

export function writeRoutes(o: WriteDoor): Pick<RouteTable, EditPath> {
  const { pipeline } = o;

  const write = (route: EditPath) => async (x: Exchange): Promise<void> => {
    if (!o.allowWrite) return x.sendError(405, { error: "writes disabled — start fst-serve with --allow-write" });
    o.health.check();
    const health = o.health.now();
    if (!health.ok) {
      o.tryCheck();
      return x.sendError(503, { error: health.reason ?? "the Descript session is not usable" });
    }
    if (o.stopping()) return x.sendError(503, { error: "server is restarting — retry in a moment" });
    // Until the answer is on the wire, or the caller is gone: a restart waits for it.
    x.res.on("close", pipeline.hold());

    const isUndo = route === "/undo" || route === "/redo";
    const body = await (isUndo ? x.body().catch(() => ({})) : x.body()); // an undo asks nothing of its body
    const common = readEditCommon(body);
    if (refused(common)) return x.sendError(400, common);
    const { comp, baseSeq, defer, projectId, id, base, left, does, needs, after, undoes, maker } = common;
    const s = pipeline.session;
    const other = elsewhere(s, projectId, "this edit");
    if (other) return x.sendError(OTHER_PROJECT, other);
    const place = s.at(comp);
    if (comp && !place.view.comp(comp)) return x.sendError(404, { error: noSuchComp(place.view.project, comp) });
    const request = isUndo ? { kind: route === "/undo" ? ("undo" as const) : ("redo" as const) } : EDIT_READERS[route as EditBodyPath](body, place.view.project);
    if (refused(request)) return x.sendError(400, request);

    const taken = pipeline.submit({ request, place, comp, baseSeq, defer: !isUndo && defer, maker, ...(id === undefined ? {} : { command: { id, base, left, does, needs, after, undoes } }) });
    if ("refused" in taken) return x.sendError(taken.refused.status, taken.refused.body);
    const { ticket, op } = taken;
    const reply = (r: EditReply): void => x.send("application/json", JSON.stringify(r));
    // A write that names the head it was made on has been applied by the page already, and waits to hear
    // that the server made the same document of it. Any other is answered now.
    if (baseSeq === undefined && base === undefined) return reply({ ok: true, queued: true, op, ticket });
    const done = await taken.applied;
    if (done.did) return reply({ ok: true, op: done.op, ticket, seq: done.seq, hash: must(done.hash, "document hash for a write that named its head"), undo: done.undo, ...(done.mended ? { mended: done.mended } : {}), ...(done.moved ? { moved: done.moved } : {}), ...(done.saved ? { saved: done.saved } : {}) });
    x.sendError(done.conflict ? 409 : 422, { error: done.error, projectId: s.projectId, seq: done.seq, hash: done.hash, ...(done.conflict && baseSeq !== undefined ? { baseSeq } : {}), ...(done.fate ? { fate: done.fate } : {}) });
  };

  return {
    "/edit/trim": write("/edit/trim"),
    "/edit/cut": write("/edit/cut"),
    "/edit/merge": write("/edit/merge"),
    "/edit/remove-taus": write("/edit/remove-taus"),
    "/edit/absorb": write("/edit/absorb"),
    "/edit/space": write("/edit/space"),
    "/edit/split": write("/edit/split"),
    "/edit/music": write("/edit/music"),
    "/edit/redact": write("/edit/redact"),
    "/edit/restore": write("/edit/restore"),
    "/edit/remove-pool": write("/edit/remove-pool"),
    "/edit/silence-fillers": write("/edit/silence-fillers"),
    "/edit/spread": write("/edit/spread"),
    "/edit/delete-range": write("/edit/delete-range"),
    "/edit/revert": write("/edit/revert"),
    "/edit/resolve-slivers": write("/edit/resolve-slivers"),
    "/edit/comp": write("/edit/comp"),
    "/edit/repair": write("/edit/repair"),
    "/edit/trim-silence": write("/edit/trim-silence"),
    "/undo": write("/undo"),
    "/redo": write("/redo"),
  };
}
