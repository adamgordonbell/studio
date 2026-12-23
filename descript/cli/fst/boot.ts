/**
 * boot.ts — the first project of a run: the one remembered, else the one asked for, else any that loads;
 * and while none does, a page on the port that says why.
 *
 * In: how to load a project, how to list them, which to try. Out: the first that opened. Owns the port
 * until then. Must not know the editor.
 *
 * A server that exits because its project is gone leaves its supervisor running with nothing on the port,
 * which looks healthy from outside: one was dead for days that way. So the port is bound whenever the
 * server is alive, and a project that can be loaded again is picked up without a restart.
 */
import { execSync } from "node:child_process";
import http from "node:http";
import { COMPOSITION_NAME_EXIT } from "../shared.js";
import type { LastOpen } from "./last-open.js";
import type { ListedProject } from "./project-list.js";
import type { Opened, OpenOn } from "./session.js";
import { CompositionNameError } from "../../lib/pick-comp.js";
import { EXIT } from "../exit.js";

export type Load = (projectId: string, on?: OpenOn, localFiles?: string[]) => Promise<Opened>;

const RETRY_MS = 15_000;

export interface FirstProject {
  /** the project asked for; "" = none, or its name could not be read */
  asked: string;
  comp?: string;
  localFiles: string[];
  last: LastOpen;
}

/** The first project that loads. A remembered one goes before the one asked for: under a supervisor the
 *  argument is a seed, not a fresh choice. A composition name that the project does not have throws. */
export async function firstThatLoads(o: FirstProject & { load: Load; list: () => Promise<ListedProject[]> }): Promise<Opened> {
  const { asked, last } = o;
  const other = last.projectId !== undefined && last.projectId !== asked ? last.projectId : undefined;
  const wanted: { id: string; on: OpenOn; files: string[]; why: string }[] = [
    ...(other !== undefined ? [{ id: other, on: { remembered: last.comps?.[other] }, files: [], why: "remembered" }] : []),
    { id: asked, on: { typed: o.comp, ...(other !== undefined ? {} : { remembered: last.comps?.[asked] }) }, files: o.localFiles, why: other !== undefined ? "arg fallback" : "arg" },
  ].filter((c) => c.id !== "");
  let failed: Error | null = null;
  for (const { id, on, files, why } of wanted) {
    try {
      if (why !== "arg") console.log(`   resuming ${why} project ${id}`);
      return await o.load(id, on, files);
    } catch (e) {
      if (e instanceof CompositionNameError) throw e; // the project is there: not the fallback, which would open another over a mistyped name
      failed ??= e as Error;
      console.log(`   ${why} project ${id} failed to load (${(e as Error).message})`);
    }
  }
  // Any project puts the picker on screen, and the reader can go on from there.
  for (const p of await o.list()) {
    if (wanted.some((c) => c.id === p.id)) continue;
    try {
      const opened = await o.load(p.id);
      console.log(`   fell back to most-recent project "${p.name || p.id}" — use the picker to switch`);
      return opened;
    } catch {
      /* the next one */
    }
  }
  throw failed ?? new Error("no loadable project found");
}

/** `attempt` until it succeeds, with a page on the port from its first failure on. */
export async function boot(attempt: () => Promise<Opened>, at: { port: number; host: string }): Promise<Opened> {
  const tryOnce = async (): Promise<Opened> => {
    try {
      return await attempt();
    } catch (e) {
      if (!(e instanceof CompositionNameError)) throw e;
      console.error(e.message); // it lists the names there are
      process.exit(COMPOSITION_NAME_EXIT);
    }
  };
  try {
    return await tryOnce();
  } catch (e) {
    return serveUntilLoaded((e as Error).message, tryOnce, at);
  }
}

async function serveUntilLoaded(reason: string, attempt: () => Promise<Opened>, { port, host }: { port: number; host: string }): Promise<Opened> {
  let latest = reason;
  const server = http.createServer((req, res) => {
    // Anything but the page is refused, so that an open editor's requests fail and do not read this as state.
    if ((req.url ?? "/").split("?")[0] !== "/") {
      res.writeHead(503, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ error: "fst-serve: no project loaded", reason: latest }));
    }
    res.writeHead(503, { "content-type": "text/html; charset=utf-8" });
    res.end(noProjectPage(latest));
  });
  const bail = (): void => process.exit(EXIT.done); // nothing was loaded, so nothing waits to be saved
  process.on("SIGINT", bail);
  process.on("SIGTERM", bail);
  await new Promise<void>((r) => server.listen(port, host, r));
  console.error(`   ⚠ no project loaded (${latest}) — serving a diagnostic page on :${port} and retrying`);
  try {
    for (;;) {
      await new Promise((r) => setTimeout(r, RETRY_MS));
      try {
        const opened = await attempt();
        server.closeAllConnections?.(); // the port must be free for the editor
        await new Promise<void>((r) => server.close(() => r()));
        console.log(`   recovered — loaded "${opened.session.name}" (${opened.session.projectId})`);
        return opened;
      } catch (e) {
        latest = (e as Error).message;
        console.error(`   still down: ${latest}`);
      }
    }
  } finally {
    process.off("SIGINT", bail);
    process.off("SIGTERM", bail);
  }
}

/** Is the Descript app running? Its cookie is the only source of new session tokens, which last ~3 minutes, so
 *  a closed app is nearly always the whole answer. `-x`: Chrome helpers name Descript in their arguments. */
function descriptAppRunning(): boolean {
  try {
    execSync("pgrep -x Descript", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const noProjectPage = (reason: string): string =>
  `<!doctype html><meta charset="utf-8"><title>FST — no project loaded</title>` +
  `<meta http-equiv="refresh" content="10">` +
  `<style>body{font:14px/1.6 ui-monospace,monospace;max-width:46rem;margin:4rem auto;padding:0 1.5rem}` +
  `h1{font-size:1.1rem}code{background:#8883;padding:.1rem .3rem;border-radius:3px}</style>` +
  `<h1>FST is running, but no project could be loaded.</h1>` +
  `<p><b>Reason:</b> <code>${reason.replace(/[<&]/g, (c) => (c === "<" ? "&lt;" : "&amp;"))}</code></p>` +
  `<p>Retrying every ${RETRY_MS / 1000}s. This page refreshes itself; it will start serving the ` +
  `viewer as soon as a project loads — <b>no restart needed</b>.</p>` +
  (descriptAppRunning()
    ? `<p><b>Descript app: running.</b> So the session cookie is being refreshed. If you only just ` +
      `opened it, give it one ${RETRY_MS / 1000}s retry — the token is picked up on the next ` +
      `tick, not on this page's refresh. If it persists past that, the cause is something else: most ` +
      `likely the remembered project in <code>.fst-session/last.json</code> no longer exists (the ` +
      `reason above will say so).</p>`
    : `<p><b>Descript app: NOT running — that is almost certainly the cause.</b> The session JWT lives ` +
      `~3 minutes and Descript's cookie is its only refresh source, so fst lands here within ~3 minutes ` +
      `of the app closing. Open Descript; this recovers on its own within ${RETRY_MS / 1000}s.</p>`);
