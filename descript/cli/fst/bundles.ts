/**
 * bundles.ts — the pages' scripts, bundled from client/ for each request, so that a reload shows an edit to
 * them without restarting the server.
 *
 * In: a request's path. Out: the bundle or its source map. Owns the builds under way: requests that come
 * together share one, and it is made in memory, so none reads a half-written file.
 */
import fs from "node:fs";
import path from "node:path";
import type { Exchange } from "./router.js";
import { buildClientBundle, ENTRIES, type BundleName } from "../../scripts/build-client.js";

/** `prebuilt`: serve this folder as it is, and build nothing. Returns whether the path was a bundle's. */
export function bundles(prebuilt: string | null): (x: Exchange) => Promise<boolean> {
  const files = new Map<string, { name: BundleName; map: boolean }>();
  for (const [name, { out }] of Object.entries(ENTRIES) as [BundleName, { out: string }][]) {
    files.set(`/${out}`, { name, map: false });
    files.set(`/${out}.map`, { name, map: true });
  }
  const building = new Map<BundleName, ReturnType<typeof buildClientBundle>>();
  const built = (name: BundleName) => {
    const had = building.get(name);
    if (had) return had;
    const run = buildClientBundle(name).finally(() => building.delete(name));
    building.set(name, run);
    return run;
  };
  return async ({ url, res }) => {
    const f = files.get(url.pathname);
    if (!f) return false;
    try {
      const body = prebuilt ? fs.readFileSync(path.join(prebuilt, url.pathname)) : (await built(f.name))[f.map ? "map" : "js"];
      res.writeHead(200, { "Content-Type": f.map ? "application/json" : "text/javascript", "Cache-Control": "no-store" });
      res.end(body);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`client bundle build failed: ${msg}`);
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(`client bundle build failed:\n${msg}`);
    }
    return true;
  };
}
