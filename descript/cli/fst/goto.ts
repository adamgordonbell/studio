/**
 * goto.ts — moving the pages that are open to a place in a composition: `descript goto`, and the same as a
 * link to click.
 *
 * In: the open session, the connected pages, a composition and a time. Out: the `goto` event, and how many
 * pages say they went. Owns the answers it waits for. Must not know how a page seeks.
 */
import { randomUUID } from "node:crypto";
import type { Exchange, RouteTable } from "./router.js";
import { mountOf } from "./server-routes.js";
import { elsewhere, type Session } from "./session.js";
import type { Tabs } from "./tabs.js";
import { commandLine } from "../../lib/command-line.js";
import { gotoHash, pagesSaid, spotIn } from "../../lib/fst/goto.js";
import { esc } from "../../lib/fst/marks.js";
import { readGoto, refused, type GotoAsked } from "../../lib/fst/read-body.js";
import { OTHER_PROJECT } from "../../lib/fst/refusal.js";
import type { ApiErrorBody, GotoResponse } from "../../lib/fst/routes.js";
import { cname, CompositionNameError, requireComposition, soleComposition } from "../../lib/pick-comp.js";
import { formatTimeHundredths as at } from "../../lib/utils.js";

/** A page answers when it is there, which for a composition with audio of its own is after a load. One on a
 *  machine asleep never does. */
const ANSWER_MS = 3000;
/** A page is gone for some seconds when the server restarts: the link's own page asks again this often, and
 *  this many times, before it says that none is open. */
const AGAIN_S = 2, TRIES = 5;

/** A refusal. `instead`: compositions where the same time does play. */
interface No extends ApiErrorBody { status: number; instead?: { comp: string; seq: number }[] }

export function gotoRoutes(o: { session: () => Session; pages: Tabs; answerMs?: number }): Pick<RouteTable, "/goto" | "/goto/followed"> {
  const waiting = new Map<string, (ok: boolean) => void>();

  /** Tell the pages, and count those that went: until each has answered, or for `answerMs`. */
  const tell = (to: { projectId: string; comp: string; t: GotoResponse["t"] }): Promise<Pick<GotoResponse, "open" | "followed" | "waiting">> => {
    const open = o.pages.count(), id = randomUUID();
    if (open === 0) return Promise.resolve({ open, followed: 0, waiting: true });
    return new Promise((done) => {
      let answers = 0, followed = 0;
      const end = (): void => {
        clearTimeout(timer);
        waiting.delete(id);
        done({ open, followed, waiting: followed === 0 && answers < open });
      };
      const timer = setTimeout(end, o.answerMs ?? ANSWER_MS);
      waiting.set(id, (ok) => {
        if (ok) followed++;
        if (++answers >= open) end();
      });
      o.pages.broadcast("goto", { id, ...to });
    });
  };

  const go = async (asked: GotoAsked): Promise<GotoResponse | No> => {
    const s = o.session();
    const other = elsewhere(s, asked.projectId, "this");
    if (other) return { ...other, status: OTHER_PROJECT, error: other.error };
    let comp;
    try {
      const all = s.at(asked.comp).view.project.compositions;
      comp = asked.comp ? requireComposition(all, asked.comp) : soleComposition(all);
    } catch (e) {
      if (e instanceof CompositionNameError) return { status: 404, error: e.message };
      throw e;
    }
    const name = cname(comp);
    const spot = spotIn(s.at(name).view.project, comp, asked.seq === undefined ? { t: asked.t } : { seq: asked.seq });
    if (spot.t === undefined) {
      if (asked.seq === undefined) return { status: 404, error: `"${name}" has no ${at(asked.t)}: it is ${at(spot.length)} long` };
      const { seq } = asked, near = spot.nearest === undefined ? "" : `; the nearest it plays is at ${at(spot.nearest)}`;
      const instead = spot.elsewhere.slice(0, 3).map((c) => ({ comp: cname(c), seq }));
      return { status: 404, error: `"${name}" does not play sequence time ${at(seq)}${near}${instead.length ? "" : ", and no other composition plays it"}`, instead };
    }
    const to = { projectId: s.projectId, comp: name, t: spot.t };
    return { comp: name, t: spot.t, others: spot.others, ...(await tell(to)), link: `/${gotoHash(to)}` };
  };

  const page = (x: Exchange, status: number, body: string, again?: string): void => {
    x.res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    x.res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>goto</title>${again ? `<meta http-equiv="refresh" content="${AGAIN_S};url=${esc(again)}">` : ""}<body style="font:16px/1.5 system-ui,sans-serif;margin:2em">${body}`);
  };
  const link = (href: string, text: string): string => `<a href="${esc(href)}">${esc(text)}</a>`;

  return {
    "/goto": async (x) => {
      if (x.req.method === "POST") {
        const asked = readGoto(await x.body());
        if (refused(asked)) return x.sendError(400, asked);
        const got = await go(asked);
        if (!("error" in got)) return x.sendJson("/goto", got);
        if (got.otherProject) return x.sendError(got.status, { error: got.error, otherProject: got.otherProject });
        const lines = (got.instead ?? []).map(({ comp, seq }) => `\n  ${commandLine("goto", o.session().projectId, { flags: { comp, seq: String(seq) } })}`);
        return x.sendError(got.status, { error: got.error + (lines.length ? `. It plays in:${lines.join("")}` : "") });
      }
      // a browser that fetches a link ahead of the click, or a tool that looks at it, is nobody going there
      if (x.req.method !== "GET" || /prefetch/.test(String(x.req.headers["sec-purpose"] ?? ""))) return page(x, 405, "a link to click");
      const num = (key: "t" | "seq"): number | undefined => (x.query("/goto", key) === null ? undefined : x.number("/goto", key, 0));
      const asked = readGoto({ comp: x.query("/goto", "comp") ?? undefined, t: num("t"), seq: num("seq") });
      if (refused(asked)) return page(x, 400, esc(asked.error));
      const got = await go(asked);
      const mount = mountOf(x);
      if ("error" in got) {
        const links = (got.instead ?? []).map(({ comp, seq }) => link(`${mount}/goto?comp=${encodeURIComponent(comp)}&seq=${seq}`, comp));
        return page(x, got.status, `<p>${esc(got.error)}</p>${links.length ? `<p>It plays in: ${links.join(" · ")}</p>` : ""}`);
      }
      const { comp, t, others, open, followed, waiting } = got;
      const tried = x.number("/goto", "try", 0, "index");
      const query = new URLSearchParams(x.url.searchParams);
      query.set("try", String(tried + 1));
      const again = waiting && tried < TRIES ? `${mount}/goto?${query.toString()}` : undefined;
      const said = pagesSaid({ open, followed }) + (again ? ": trying again…" : open === 0 ? ": no editor page has connected yet. This link works once one is open" : "");
      const more = others.map((c) => link(`${mount}/goto?comp=${encodeURIComponent(comp)}&t=${Number(c.toFixed(3))}`, at(c)));
      page(x, 200, `<p><b>${esc(comp)}</b> ${at(t)}</p><p>${said}${followed ? "" : ` · ${link(mount + got.link, "open it here")}`}</p>${more.length ? `<p>It also plays at ${more.join(" · ")}</p>` : ""}`, again);
    },
    "/goto/followed": (x) => {
      waiting.get(x.query("/goto/followed", "id") ?? "")?.(x.query("/goto/followed", "ok") === "1");
      x.sendJson("/goto/followed", { ok: true });
    },
  };
}
