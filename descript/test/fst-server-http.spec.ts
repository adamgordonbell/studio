/**
 * fst-server-http.spec.ts — the server as a process with a port: what test/fst-server-api.test.ts cannot see,
 * asking the same routes in its own process. No page is opened.
 */
import { test, expect } from "./fst-offline-server.js";
import { COMP, SETTLE, editState, postBody } from "./fst-e2e-helpers.js";
import type { RedactBody } from "../lib/fst/routes.js";
import { asTrackName, trackByName } from "../lib/id-types.js";

const redact: RedactBody = { comp: COMP, track: trackByName(asTrackName("adam")), s0: 5665, s1: 5665.4, clock: "seq" };

test.describe("FST server over HTTP", () => {
  test("an edit goes in and comes out: posted, saved, and in the document sent, gzipped", async ({ request }) => {
    const doc = () => request.get(`/doc?comp=${COMP}`, { headers: { "accept-encoding": "gzip" }, timeout: SETTLE });
    const before = await doc();
    expect(before.headers()["content-encoding"]).toBe("gzip");
    const { hash, doc: whole } = await before.json();
    expect(whole).toBeTruthy();
    const r = await postBody(request, "/edit/redact", redact);
    expect(await r.json()).toMatchObject({ ok: true, queued: true, op: "redact" });
    expect((await editState(request)).last).toMatchObject({ ok: true, did: true });
    expect((await (await doc()).json()).hash).not.toBe(hash);
  });

  test("a page hears of an edit on its event stream, in order", async ({ request, baseURL }) => {
    const stop = new AbortController();
    const stream = await fetch(`${baseURL}/events`, { signal: stop.signal });
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    let text = "";
    const reading = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of stream.body!) text += decoder.decode(chunk as Uint8Array, { stream: true });
    })().catch(() => {});
    const events = () => [...text.matchAll(/^event: (.*)$/gm)].map((m) => m[1]);
    await expect.poll(events).toContain("hello");
    await postBody(request, "/edit/redact", redact);
    await expect.poll(events, { timeout: SETTLE }).toContain("settled");
    stop.abort();
    await reading;
    const heard = events();
    expect(heard[0]).toBe("hello");
    expect(heard.indexOf("applied")).toBeGreaterThan(0);
    expect(heard.indexOf("applied")).toBeLessThan(heard.indexOf("settled"));
  });

  test("the page and its script are served, and what is asked wrongly is refused with a reason", async ({ request }) => {
    expect(await (await request.get("/")).text()).toContain("/app.js");
    expect((await request.get("/app.js")).headers()["content-type"]).toBe("text/javascript");
    const get = await request.get("/edit/redact");
    expect([get.status(), get.headers().allow]).toEqual([405, "POST"]);
    // eslint-disable-next-line no-restricted-syntax -- half a body, which no type has
    const torn = await request.post("/edit/redact", { data: Buffer.from('{"comp":'), headers: { "content-type": "application/json" } });
    expect([torn.status(), (await torn.json()).error]).toEqual([400, expect.stringMatching(/not JSON/)]);
    // a write from another site's page is refused before anything is read; the editor's own page is not
    const foreign = await postBody(request, "/edit/redact", redact, { headers: { origin: "https://example.com" } });
    expect([foreign.status(), (await foreign.json()).error]).toEqual([403, expect.stringMatching(/example\.com/)]);
  });
});
