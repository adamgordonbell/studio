/** What a request is told when no route answers it, or its route fails (cli/fst/router.ts). */
import { describe, expect, it, vi } from "vitest";
import { router, type RouteTable } from "../cli/fst/router.js";
import { ask } from "./fst-app.js";

vi.spyOn(console, "error").mockImplementation(() => {});

const table = {
  "/status": (x) => x.sendJson("/status", { pid: 1 } as never),
  "/ignore": async (x) => x.sendJson("/ignore", { ok: true, ...(await x.body()) } as never),
  "/lint": () => Promise.reject(new Error("no audio")),
  "/doc": (x) => {
    x.res.writeHead(200);
    throw new Error("halfway");
  },
} as Partial<RouteTable> as RouteTable;
const app = { handle: router(table, (x) => (x.url.pathname === "/app.js" ? (x.send("text/javascript", "1"), true) : false)) };

describe("router", () => {
  it("hands a request to its path's handler, whatever the query", async () => {
    expect(await (await ask(app, "GET", "/status?x=1")).json()).toEqual({ pid: 1 });
    expect(await (await ask(app, "GET", "/app.js")).text()).toBe("1");
  });
  it("no such route, also for a name every object has: 404", async () => {
    for (const p of ["/nope", "/constructor", "/__proto__"]) expect((await ask(app, "GET", p)).status()).toBe(404);
  });
  it("a GET where a POST is meant: 405, and which method", async () => {
    const r = await ask(app, "GET", "/ignore");
    expect([r.status(), r.headers.Allow]).toEqual([405, "POST"]);
  });
  it("a body that is not JSON: 400", async () => {
    const r = await ask(app, "POST", "/ignore", "{not json");
    expect([r.status(), (await r.json()).error]).toEqual([400, expect.stringMatching(/not JSON/)]);
  });
  it("a handler that fails: 500 with the reason; one that had begun to answer is cut off", async () => {
    const r = await ask(app, "GET", "/lint");
    expect([r.status(), (await r.json()).error]).toEqual([500, "no audio"]);
    await expect(ask(app, "GET", "/doc")).rejects.toThrow("cut");
  });
});
