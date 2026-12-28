/**
 * app.ts — the editor's server put together, around a project already opened: every piece, and what each is
 * given of the others.
 *
 * In: the backend, the project, what the run allows. Out: a request handler, and the pieces that whoever
 * runs it needs. Owns nothing of its own. No port, signal, timer or command line until `start`: a node test
 * asks it as the page does (test/fst-app.ts).
 */
import { createHash, randomUUID } from "node:crypto";
import type http from "node:http";
import path from "node:path";
import { LocalBackend, type FstBackend } from "../fst-backend.js";
import { SaveCheck, startWorker } from "../fst-save-check.js";
import { printChainAfterReset } from "../return-gate.js";
import { repairCommand } from "../../lib/mend.js";
import { ledgerFile } from "./command-ledger.js";
import { damageNotice } from "./notices.js";
import { activity, type Activity } from "./activity.js";
import type { Load } from "./boot.js";
import { bundles } from "./bundles.js";
import { gateOnLoad } from "./gate.js";
import { gotoRoutes } from "./goto.js";
import { headWatch } from "./head-watch.js";
import { healthWatch } from "./health.js";
import { labels as labelsOf } from "./labels.js";
import { readLastOpen, rememberOpen } from "./last-open.js";
import { lifecycle, type Lifecycle } from "./lifecycle.js";
import { lintPlane } from "./lint-plane.js";
import { projectList, type ProjectList } from "./project-list.js";
import { readRoutes } from "./read-routes.js";
import { reviewRoutes } from "./review-routes.js";
import { router } from "./router.js";
import { saver } from "./saver.js";
import { mountOf, serverRoutes, type ServerDeps } from "./server-routes.js";
import { elsewhere, type Opened, type Session } from "./session.js";
import type { Watcher } from "./shadow.js";
import { tabs, type Tabs } from "./tabs.js";
import { testRoutes } from "./test-routes.js";
import { WritePipeline } from "./write-pipeline.js";
import { writeRoutes } from "./write-routes.js";
import { handleChain } from "../../lib/chain/serve.js";
import { foreignChange, type ForeignChange } from "../../lib/fst/head-poll.js";
import { codeStamp } from "../../lib/fst/lint-cache.js";
import type { DescriptDocument } from "../../lib/types.js";

const HEALTH_MS = 30_000;
const HEAD_POLL_MS = 20_000;
const PING_MS = 15_000;

export interface AppOptions {
  backend: FstBackend;
  load: Load;
  first: Opened;
  allowWrite: boolean;
  /** pages keep edits made with no connection, and send them later (lib/fst/outbox.ts) */
  offlineEdits?: boolean;
  /** descript/ */
  root: string;
  port: number;
  exit: (code: number) => void;
  /** the composition the run was started on */
  comp?: string;
  labelsDir?: string;
  /** serve client/dist as it is */
  prebuiltClient?: boolean;
  /** come back to the open project and composition in the next run */
  remember?: boolean;
  lintCache?: boolean;
  returnGate?: boolean;
  fullGate?: boolean;
  /** make each edit again as a command on a copy, and log where that does not come to the same */
  shadow?: Watcher | null;
}

export interface App {
  handle: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
  pipeline: WritePipeline;
  life: Lifecycle;
  pages: Tabs;
  picker: ProjectList;
  used: Activity;
  /** What runs by the clock: the health of the session, the look for a foreign head, the pages' keep-alive. */
  start(): void;
  /** End the save check's worker. */
  close(): void;
}

export async function createApp(o: AppOptions): Promise<App> {
  const { backend, allowWrite } = o;
  const local = backend instanceof LocalBackend ? backend : null;
  const pages = tabs();
  const tell = pages.broadcast;
  const used = activity();
  const check: SaveCheck = new SaveCheck(
    (on) => (local?.checkFails() ? Promise.reject(new Error("injected check failure")) : startWorker(on)),
    () => health.check(),
  );
  const health = healthWatch({ backend: () => backend.health(), checkDown: () => check.down, onFlip: (h) => tell("health", h) });
  const labels = labelsOf(o.labelsDir);
  const lint = lintPlane({
    backend,
    labels,
    diskCache: o.lintCache ? codeStamp(["lib", "cli"].map((d) => path.join(o.root, d))) : null,
    onReady: (e) => tell("lint-ready", e),
  });

  const pipeline: WritePipeline = new WritePipeline(o.first, {
    saver: saver(backend, check),
    findings: lint,
    labelsFor: (view) => (track) => labels.of(view.project, view.session.projectId, track),
    tell,
    watched: () => pages.count() > 0,
    diverged: () => watch.diverged(),
    onStaleBase: () => watch.proven(),
    watcher: o.shadow,
    ledgerFile,
  });
  const watch = headWatch({
    known: () => ({ opening: pipeline.session, projectId: pipeline.session.projectId, headRef: pipeline.saved.headRef, inflight: pipeline.inflight, pending: pipeline.pending }),
    live: (id) => backend.liveHead(id),
    resting: () => used.idle() || !health.now().ok,
    tell: () => void tellForeign(),
  });
  /** What the foreign commits changed, for the page's notice; undefined offline. */
  const changed = async (): Promise<ForeignChange | undefined> => {
    try {
      const { serverIndex } = pipeline.saved;
      const raw = await backend.commitLog(pipeline.session.projectId);
      return raw ? foreignChange(raw, serverIndex) : undefined;
    } catch {
      return "unknown";
    }
  };
  const tellForeign = async (): Promise<void> => {
    const s = pipeline.session;
    const what = await changed();
    if (pipeline.session === s) tell("head-moved", { ...s.head(), source: "external", changed: what }); // else loaded again since
  };
  const life = lifecycle({ inflight: () => pipeline.inflight, quiet: () => pipeline.quiet(), idleMs: used.idleMs, tabs: pages.count, tell, exit: o.exit });

  const opened = async (s: Session): Promise<void> => {
    watch.opened();
    const damage = damageNotice(s.shown.view.project, s.projectId);
    if (damage) console.warn([`   ⚠ ${damage.message}`, ...(damage.repair ? [`press Repair in the editor, or run ${repairCommand(s.projectId)}`] : []), ...(damage.why?.split("\n") ?? [])].join("\n     "));
    if (allowWrite) {
      void check.open(s.doc); // the first save waits for it, a load does not
      o.shadow?.opened(s.doc);
    }
    if (o.returnGate === false) return;
    await gateOnLoad(s, {
      backend,
      full: o.fullGate === true,
      write: allowWrite ? pipeline.writeNow : null,
      after: ({ projectId, doc }) => void printChainAfterReset(projectId, doc),
    });
  };
  const open = (projectId: string, on = {}, before: () => void = () => {}): Promise<Session> =>
    pipeline.swap(() => {
      before();
      return o.load(projectId, on);
    }, opened);
  await opened(pipeline.session);

  const picker = projectList({ fetch: () => backend.list(30), open: () => ({ id: pipeline.session.projectId, name: pipeline.session.name }) });
  const remember: ServerDeps["remember"] = o.remember ? rememberOpen : null;
  remember?.(pipeline.session.projectId, pipeline.session.shown.name);

  const session = (): Session => pipeline.session;
  /** Has anything been asked to change since the start or the last reset? Every write is a POST. */
  const posted = { any: false };
  const bundle = bundles(o.prebuiltClient ? path.join(o.root, "client", "dist") : null);
  const docOf = (projectId: string): DescriptDocument | null => (projectId === session().projectId ? session().doc : null);
  const route = router(
    {
      ...readRoutes({ session, ignores: () => pipeline.ignores(), backend, lint, labels }),
      ...reviewRoutes({ session }),
      ...gotoRoutes({ session, pages }),
      ...writeRoutes({ pipeline, allowWrite, health, tryCheck: () => { if (check.down !== null) void check.probe(); }, stopping: life.stopping }),
      ...serverRoutes({
        pipeline, lint, labels, pages, picker, used, health, watch, life, open, remember, allowWrite, offlineEdits: allowWrite && o.offlineEdits === true,
        rememberedComp: (id) => readLastOpen().comps?.[id],
        self: { session: randomUUID(), engineVersion: ENGINE_VERSION, bootedAt: Date.now(), port: () => o.port },
      }),
      ...testRoutes({ local, pipeline, lint, watch, check, tell, open, posted, comp: o.comp }),
    },
    async (x) => {
      // The page carries its own script: a cached one is an old page over new routes.
      if (x.url.pathname.startsWith("/chain/")) x.res.setHeader("Cache-Control", "no-store");
      return (await handleChain(x.url, x.send, docOf, mountOf(x))) || bundle(x);
    },
    (id) => elsewhere(session(), id, "this", picker.items().find((p) => p.id === id)?.name),
  );

  const timers: NodeJS.Timeout[] = [];
  return {
    handle: (req, res) => {
      const { pathname } = new URL(req.url ?? "/", "http://localhost");
      if (used.note(pathname)) health.check(); // first after a long idle: the verdict is old
      if (req.method === "POST" && pathname !== "/test/reset") posted.any = true;
      return route(req, res);
    },
    pipeline,
    life,
    pages,
    picker,
    used,
    start: () => {
      const every = (ms: number, run: () => void): void => void timers.push(setInterval(run, ms).unref());
      every(HEALTH_MS, () => {
        if (used.idle()) return; // each look decrypts the app's cookies
        health.check();
        if (check.down !== null) void check.probe();
      });
      every(HEAD_POLL_MS, () => void watch.poll());
      every(PING_MS, pages.ping);
    },
    close: () => {
      for (const t of timers.splice(0)) clearInterval(t);
      check.drop("the server is closing");
      o.shadow?.close();
    },
  };
}

const ENGINE_VERSION = createHash("sha1").update("fst-engine-chunk1-server").digest("hex").slice(0, 12);
