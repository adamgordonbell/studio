/**
 * router.ts — which handler answers a request, and what is said when none does or it fails.
 *
 * In: a table with a handler for every route of the contract (lib/fst/routes.ts), and a request. Out: its
 * reply. Owns nothing. Must not know what any route does.
 */
import type http from "node:http";
import { readJsonBody, replyFor, type Reply } from "./reply.js";
import { failureReply, methodRefusal } from "../../lib/fst/refusal.js";
import type { BinaryRoutes, RoutePath } from "../../lib/fst/routes.js";
import { crossSiteRefusal } from "../../lib/fst/same-site.js";

export interface Exchange extends Reply {
  url: URL;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  /** the JSON body; throws `BadBody` for one that is not */
  body(): Promise<Record<string, unknown>>;
}

export type Handler = (x: Exchange) => void | Promise<void>;

/** The contract's routes, and the two that answer with a page and with a stream. */
export type Path = RoutePath | keyof BinaryRoutes | "/" | "/events";
export type RouteTable = Record<Path, Handler>;

/** `outside`: what is asked first, for paths that are no route of the editor's (the bundles, the chain
 *  view); true = it answered. */
export function router(table: RouteTable, outside: (x: Exchange) => boolean | Promise<boolean>): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const reply = replyFor(req.headers, res, url);
    try {
      const wrongMethod = methodRefusal(url.pathname, req.method);
      if (wrongMethod) {
        res.setHeader("Allow", "POST");
        return reply.sendError(wrongMethod.status, wrongMethod.body);
      }
      const one = (h: string | string[] | undefined): string | undefined => (Array.isArray(h) ? h[0] : h);
      const crossSite = crossSiteRefusal(req.method, one(req.headers.origin), one(req.headers.host), one(req.headers["x-forwarded-host"]));
      if (crossSite) return reply.sendError(403, { error: crossSite });
      const x: Exchange = { ...reply, url, req, res, body: () => readJsonBody(req) };
      if (await outside(x)) return;
      if (!Object.hasOwn(table, url.pathname)) return reply.sendError(404, { error: `no route ${url.pathname}` });
      await table[url.pathname as Path](x);
    } catch (err) {
      console.error(`[500] ${url.pathname}`, err);
      if (res.headersSent) return void res.destroy(); // a reply already begun cannot become a refusal
      const failed = failureReply(err);
      reply.sendError(failed.status, failed.body);
    }
  };
}
