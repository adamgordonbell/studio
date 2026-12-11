// Build a deck with Slidev and serve the build, for the capture to open.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { warnCssClashes } from "./css-clash";
import { buildDirFor } from "./hash";

/** The deck's build in the deck cache, made if it isn't there. Kept under the deck's source hash (hash.ts). */
export function buildDeck(entry: string, cacheDir: string): string {
  const dir = path.dirname(path.resolve(entry));
  // keyed by what renders: a build with stale speaker notes captures the same frames
  const out = buildDirFor(cacheDir, entry);
  if (fs.existsSync(path.join(out, "index.html"))) return out;
  console.log(`building deck → ${out}`);
  warnCssClashes(dir);
  const t0 = Date.now();
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  execFileSync("npx", ["slidev", "build", path.basename(entry), "--out", out], {
    cwd: dir,
    env,
    stdio: ["ignore", "ignore", "inherit"],
  });
  console.log(`built in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  return out;
}

const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".mp4": "video/mp4",
};

// Serve a built deck on a free port; unknown paths fall back to index.html (Slidev routes).
export function serve(root: string): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    let f = path.join(root, rel);
    if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(root, "index.html");
    res.writeHead(200, { "content-type": TYPES[path.extname(f)] ?? "application/octet-stream" });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((r) =>
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      r({ url: `http://127.0.0.1:${port}`, close: () => server.close() });
    }),
  );
}
