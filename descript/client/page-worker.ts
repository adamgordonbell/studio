// client/page-worker.ts — a service worker that keeps the last page of the editor, so that it opens again with no
// server: the page itself and its script, and nothing else.
//
//   in      the browser's requests from this mount
//   out     the server's answer whenever it gives one; the kept copy when it does not
//   not     the document, the edits, the sound. The document's copy is client/doc-cache.ts, the waiting edits
//           client/kept-edits.ts; sound that was not loaded is not there.
//
// A browser runs one only for a page over https or on localhost. Elsewhere the page does not open without its
// server, and the edits wait in the browser until it does. main.ts registers this one, where the server wants
// edits to wait, and takes it away again where it does not.
export {};

/** What of the worker's world is used here; its own library cannot be loaded beside the page's. */
interface Ends extends Event { waitUntil(p: Promise<unknown>): void }
interface Asked extends Ends { request: Request; respondWith(r: Promise<Response>): void }
interface Worker {
  registration: { scope: string };
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void> };
  addEventListener(on: "install" | "activate", run: (e: Ends) => void): void;
  addEventListener(on: "fetch", run: (e: Asked) => void): void;
}
const me = self as unknown as Worker;
const KEPT = "fst-page";
/** ms — a line that takes longer is as good as down. */
const PATIENCE_MS = 8_000;
const home = me.registration.scope;

me.addEventListener("install", (e) => { e.waitUntil(me.skipWaiting()); });
me.addEventListener("activate", (e) => { e.waitUntil(me.clients.claim()); });
me.addEventListener("fetch", (e) => {
  const { request } = e, url = new URL(request.url);
  if (request.method !== "GET" || ![home, home + "app.js"].includes(url.origin + url.pathname)) return;
  e.respondWith(serve(url.origin + url.pathname));
});

async function serve(name: string): Promise<Response> {
  const kept = await caches.open(KEPT);
  let r: Response | null = null;
  try {
    r = await fetch(name, { signal: AbortSignal.timeout(PATIENCE_MS), cache: "no-store" }); // by its address: a navigation cannot be asked again with a limit
  } catch {
    // no line
  }
  if (r?.ok) {
    await kept.put(name, r.clone());
    return r;
  }
  // The line can go between the two. A page without its script would open and never start, and say nothing.
  const whole = (await Promise.all([home, home + "app.js"].map((n) => kept.match(n, { ignoreVary: true })))).every(Boolean);
  return (whole ? await kept.match(name, { ignoreVary: true }) : null) ?? r ?? Response.error(); // what stands before the server may answer for it: 502
}
