/**
 * server-routes.ts — the routes about the server and what it has open: the page, opening a project, the
 * events, and where things stand.
 *
 * In: the pieces of the server they report on or act on. Out: replies and events. Owns nothing. Must not
 * know how an edit is made.
 */
import { renderFstHtml } from "../fst-html.js";
import type { Activity } from "./activity.js";
import type { HeadWatch } from "./head-watch.js";
import type { HealthWatch } from "./health.js";
import type { Labels } from "./labels.js";
import type { Lifecycle } from "./lifecycle.js";
import type { LintPlane } from "./lint-plane.js";
import { bannerNotices } from "./notices.js";
import type { ProjectList } from "./project-list.js";
import type { Exchange, RouteTable } from "./router.js";
import type { OpenOn, Session } from "./session.js";
import type { Tabs } from "./tabs.js";
import type { WritePipeline } from "./write-pipeline.js";

type ServerPath = "/" | "/load" | "/last-comp" | "/reload" | "/status" | "/activity" | "/restart" | "/events" | "/edit-state";

export interface ServerDeps {
  pipeline: WritePipeline;
  lint: LintPlane;
  labels: Labels;
  pages: Tabs;
  picker: ProjectList;
  used: Activity;
  health: HealthWatch;
  watch: HeadWatch;
  life: Lifecycle;
  /** Open a project in place of the open one, once every write to that is saved. */
  open: (projectId: string, on?: OpenOn) => Promise<Session>;
  /** which project and composition to come back to; `null` for a run that leaves no trace */
  remember: ((projectId: string, comp: string) => void) | null;
  rememberedComp: (projectId: string) => string | undefined;
  allowWrite: boolean;
  offlineEdits: boolean;
  /** this process: a page that sees another one after a reconnect loads itself again */
  self: { session: string; engineVersion: string; bootedAt: number; port: () => number };
}

/** The path the server is reached under, when a proxy puts it below one. */
export const mountOf = ({ req }: Pick<Exchange, "req">): string => String(req.headers["x-forwarded-prefix"] ?? "").replace(/\/+$/, "");

export function serverRoutes(o: ServerDeps): Pick<RouteTable, ServerPath> {
  const { pipeline, pages, life, self } = o;

  /** A load moved the head for every page. Merges to warn of mean that someone else has written to it. */
  const tellMoved = (s: Session, by: string | null): void =>
    pages.broadcast("head-moved", { ...s.head(), source: s.warnings.length > 0 ? "external" : "tab", ...(by ? { by } : {}) });

  return {
    "/": (x) => {
      void o.picker.refresh(); // behind the reply, never before it
      const s = pipeline.session;
      const { shown } = s;
      s.onScreen = shown.name; // what the page opens on; one with a composition in its address says so next
      x.send(
        "text/html",
        renderFstHtml({
          project: s.name,
          projectId: s.projectId,
          projects: o.picker.items(),
          comps: s.compNames,
          srcNames: s.srcNames,
          defaultComp: shown.name,
          allowWrite: o.allowWrite,
          offlineEdits: o.offlineEdits,
          serverSession: self.session,
          warnings: s.warnings,
          notices: bannerNotices(o.labels, s, shown),
          returnGate: shown.view.gate.block,
          mount: mountOf(x),
        }),
      );
    },
    "/load": async (x) => {
      const id = x.query("/load", "project") ?? "";
      if (!id) return x.sendError(400, { error: "load needs ?project=<id>" });
      const s = await o.open(id, { remembered: o.rememberedComp(id) });
      const { shown } = s;
      o.remember?.(s.projectId, shown.name);
      o.picker.named(s.projectId, s.name);
      x.sendJson("/load", {
        project: s.name,
        projectId: s.projectId,
        comps: s.compNames,
        srcNames: s.srcNames,
        defaultComp: shown.name,
        warnings: s.warnings,
        notices: bannerNotices(o.labels, s, shown),
        returnGate: shown.view.gate.block,
      });
      tellMoved(s, x.query("/load", "by"));
    },
    "/last-comp": (x) => {
      const comp = x.query("/last-comp", "comp") ?? "";
      const s = pipeline.session;
      if (!s.compNames.includes(comp)) return x.sendError(400, { error: `unknown comp "${comp}"` });
      s.show(comp);
      s.onScreen = comp;
      o.remember?.(s.projectId, comp);
      x.sendJson("/last-comp", { ok: true });
    },
    "/reload": async (x) => {
      const was = pipeline.session;
      const s = await o.open(was.projectId, was.shown.view.scope || was.shown.problem ? { remembered: was.shown.name } : {}); // over twins, stay in the open one
      // The page needs the document to draw; the findings come when they are there.
      void o.lint.found(s.shown.view).catch((e: Error) => console.warn(`   (reload: lint failed: ${e.message})`));
      x.sendJson("/reload", { project: s.name, comps: s.compNames, reloaded: true });
      tellMoved(s, x.query("/reload", "by"));
      pages.broadcast("reload", {});
    },
    // A restart is seen here by its `serverSession` (scripts, supervisors).
    "/status": (x) =>
      x.sendJson("/status", {
        ok: true,
        pid: process.pid,
        port: self.port(),
        serverSession: self.session,
        bootedAt: self.bootedAt,
        uptimeMs: Date.now() - self.bootedAt,
        projectId: pipeline.session.projectId,
        project: pipeline.session.name,
        compositions: pipeline.session.compNames,
        shown: pipeline.session.onScreen,
        saved: pipeline.saved.headRef,
        unsaved: pipeline.pending,
        saving: pipeline.isSaving,
        allowWrite: o.allowWrite,
        inflightWrites: pipeline.inflight,
        restarting: life.restarting(),
        stale: life.stale(),
        lastActivityAt: o.used.lastAt(),
        idleMs: o.used.idleMs(),
        sseClients: pages.count(),
        recentActivity: o.used.recent(),
        lintCheck: o.lint.check,
      }),
    // Somebody is reading or listening, which asks for nothing else: this request itself is the point.
    "/activity": (x) => {
      x.res.writeHead(204);
      x.res.end();
    },
    "/restart": (x) => {
      const by = x.query("/restart", "by") ?? "http";
      const { inflight } = pipeline;
      x.res.on("finish", () => life.restart(by)); // the answer first: the restart can end this process at once
      x.sendJson("/restart", { ok: true, restarting: true, deferred: inflight > 0, inflight, pid: process.pid, serverSession: self.session, stale: life.stale() !== null });
    },
    "/events": ({ req, res }) => {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no", // a proxy in front must not hold it back
      });
      const s = pipeline.session;
      pages.add(res);
      req.on("close", () => pages.drop(res));
      // Everything a page may have missed: it can be connecting to a server long since stale, or with a log
      // full of edits to undo.
      pages.send(res, "hello", {
        serverSession: self.session,
        engineVersion: self.engineVersion,
        ...s.head(),
        stackDepths: { undo: pipeline.undoDepth },
        avail: pipeline.avail(),
        health: o.health.now(),
        stale: life.stale(),
      });
      o.watch.newPage();
    },
    // Plain: once the last write is applied. `settled`: once every write is recorded and saved, or undone.
    // `write`: about that one, whatever others came after it.
    "/edit-state": async (x) => {
      const ticket = x.query("/edit-state", "write");
      const one = ticket ? pipeline.outcomeOf(ticket) : undefined;
      if (x.query("/edit-state", "settled")) await pipeline.settled();
      else await (one ? one.applied : pipeline.applied());
      x.sendJson("/edit-state", {
        head: pipeline.session.head(),
        saved: pipeline.saved.headRef,
        undo: pipeline.undoDepth,
        avail: pipeline.avail(),
        last: ticket ? (one?.last ?? null) : pipeline.last,
        saveFailures: pipeline.saveFailures,
        health: o.health.now(),
      });
    },
  };
}
