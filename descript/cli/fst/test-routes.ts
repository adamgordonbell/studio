/**
 * test-routes.ts — what a test asks of the offline server (docs/fst-offline-plan.md): start afresh, fail on
 * purpose, put a question set in place. A server with a real project behind it refuses them.
 *
 * In: the offline backend, null on a live server. Out: replies. Owns nothing.
 */
import type { LocalBackend } from "../fst-backend.js";
import type { SaveCheck } from "../fst-save-check.js";
import type { HeadWatch } from "./head-watch.js";
import type { LintPlane } from "./lint-plane.js";
import type { Exchange, RouteTable } from "./router.js";
import type { OpenOn, Session } from "./session.js";
import type { Broadcast } from "./tabs.js";
import type { WritePipeline } from "./write-pipeline.js";
import fs from "node:fs";
import path from "node:path";
import { readMarkSet, writeMarkSet, type Mark } from "../../lib/fst/marks.js";
import { readInject } from "../../lib/fst/read-body.js";

export function testRoutes(o: {
  local: LocalBackend | null;
  pipeline: WritePipeline;
  lint: LintPlane;
  watch: HeadWatch;
  check: Pick<SaveCheck, "probe" | "drop">;
  tell: Broadcast;
  /** `before`: with every write saved, and before the project is read again */
  open: (projectId: string, on: OpenOn, before: () => void) => Promise<Session>;
  /** something was asked to change since the last reset */
  posted: { any: boolean };
  /** the composition the server was started on */
  comp?: string;
}): Pick<RouteTable, "/test/reset" | "/test/inject" | "/test/questions"> {
  const offline = (act: (x: Exchange, local: LocalBackend) => Promise<void>) => async (x: Exchange): Promise<void> =>
    o.local ? act(x, o.local) : x.sendError(404, { error: "test hooks exist only with --offline" });
  return {
    // The fixture as saved, with no state: a fresh server without the wait for one. Nothing posted since the
    // last one is nothing to put back: most browser tests only look, and a load and its lint take seconds.
    "/test/reset": offline(async (x, local) => {
      const t0 = Date.now();
      if (!o.posted.any) return x.sendJson("/test/reset", { ok: true, seq: o.pipeline.session.seq, ms: 0 });
      o.posted.any = false; // first, so that a write meanwhile counts for the next one
      const s = await o.open(local.projectId, { typed: o.comp }, () => {
        local.reset();
        const dir = process.env.FST_STATE_DIR;
        if (dir) for (const e of fs.readdirSync(dir)) fs.rmSync(path.join(dir, e), { recursive: true, force: true });
        o.pipeline.forget();
      }).catch((e: unknown) => {
        o.posted.any = true;
        throw e;
      });
      await o.check.probe(); // the worker has read it
      await o.lint.issues(s.shown.view);
      x.sendJson("/test/reset", { ok: true, seq: s.seq, ms: Date.now() - t0 });
      o.tell("head-moved", { seq: s.seq, hash: s.hash(), source: "tab" });
      o.tell("reload", {});
    }),
    "/test/inject": offline(async (x, local) => {
      const i = readInject(await x.body().catch(() => ({})));
      local.inject(i);
      if (i.failChecks) o.check.drop("injected check failure");
      if (i.moveHead === true) await o.watch.poll(); // not at the next interval
      x.sendJson("/test/inject", { ok: true });
    }),
    "/test/questions": offline(async (x) => {
      const b: { set?: unknown; title?: unknown; marks?: unknown } = await x.body();
      const { projectId } = o.pipeline.session;
      try {
        writeMarkSet(projectId, { ...b, set: String(b.set), title: String(b.title ?? b.set), marks: (b.marks ?? []) as Mark[] });
        readMarkSet(projectId, String(b.set)); // as the panel will read it
        x.sendJson("/test/questions", { ok: true });
      } catch (e) {
        x.sendError(400, { ok: false, error: (e as Error).message });
      }
    }),
  };
}
