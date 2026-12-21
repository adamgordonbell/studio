/**
 * fst-boot-timing — how long an FST editor tab takes to fill in, read-only.
 *
 *   env -u NODE_OPTIONS npx tsx scripts/fst-boot-timing.ts <base-url> [--hash '#project=…&comp=…']
 *       [--runs N] [--bundle client/dist/app.js] [--second-tab]
 *
 * Opens the editor in headless Chromium and prints the boot timeline from the client's
 * `fst:*` performance marks (bootMark in client/util.ts) plus Resource Timing: /doc
 * response and bytes, JSON parse, resolve, first draw, /lint, and the last waveform tile.
 *
 * READ-ONLY by construction: every non-GET request is aborted at the network layer
 * (/activity pings, /last-comp), so it is safe against a server someone is using. It still
 * holds an SSE connection while a page is open, and its GETs count as activity there.
 *
 * --bundle serves a local client bundle in place of the server's /app.js (measure a client
 * change against a running server without touching it). --second-tab keeps one tab open on
 * the same browser profile and times a NEW tab opened next to it — the case the IndexedDB
 * doc cache (client/doc-cache.ts) is for. Without it every run is a fresh profile.
 */
import fs from "node:fs";
import { chromium, type BrowserContext, type Page } from "playwright";

const args = process.argv.slice(2);
const base = args[0];
if (!base || base.startsWith("--")) {
  console.error("usage: fst-boot-timing.ts <base-url> [--hash '#…'] [--runs N] [--bundle file] [--second-tab]");
  process.exit(2);
}
const opt = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const hash = opt("--hash") ?? "";
const runs = parseInt(opt("--runs") ?? "3", 10);
const bundle = opt("--bundle");
const secondTab = args.includes("--second-tab");
const TILE = /\/(peaks|blendpeaks|spectro)\?/;

async function guard(ctx: BrowserContext): Promise<string[]> {
  const blocked: string[] = [];
  await ctx.route("**/*", async (route) => {
    const req = route.request();
    if (req.method() !== "GET") {
      blocked.push(req.method() + " " + new URL(req.url()).pathname);
      return route.abort();
    }
    if (bundle && /\/app\.js(\?|$)/.test(req.url())) {
      return route.fulfill({ status: 200, contentType: "text/javascript", body: fs.readFileSync(bundle) });
    }
    return route.continue();
  });
  return blocked;
}

interface Timeline { [k: string]: number | string }

/** Open one tab and wait until the doc is drawn, the lint has landed, and no waveform tile
 *  has been in flight for 1.5 s. Times are ms from navigation start. */
async function openTab(ctx: BrowserContext): Promise<{ page: Page; t: Timeline }> {
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1600, height: 1000 });
  let inflight = 0;
  let lastTileDone = 0;
  page.on("request", (r) => { if (TILE.test(r.url())) inflight++; });
  const done = (r: { url(): string }) => { if (TILE.test(r.url())) { inflight--; lastTileDone = Date.now(); } };
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  await page.goto(base + "/" + hash, { waitUntil: "commit", timeout: 90_000 });
  await page.waitForFunction(() => performance.getEntriesByName("fst:first-draw").length > 0
    && performance.getEntriesByName("fst:lint").length > 0, undefined, { timeout: 120_000 });
  for (;;) {
    await page.waitForTimeout(250);
    if (inflight <= 0 && Date.now() - lastTileDone > 1500) break;
  }
  const t = await page.evaluate(() => {
    const out: Record<string, number | string> = {};
    for (const m of performance.getEntriesByType("mark")) if (m.name.startsWith("fst:")) out[m.name.slice(4)] = Math.round(m.startTime);
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (nav) { out["html-ttfb"] = Math.round(nav.responseStart); out["dcl"] = Math.round(nav.domContentLoadedEventEnd); }
    const res = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
    const app = res.find((r) => /\/app\.js(\?|$)/.test(r.name));
    if (app) out["app-js-end"] = Math.round(app.responseEnd);
    const doc = res.find((r) => /\/doc(\?|$)/.test(r.name));
    if (doc) {
      out["doc-ttfb"] = Math.round(doc.responseStart);
      out["doc-end"] = Math.round(doc.responseEnd);
      out["doc-wire-KB"] = Math.round(doc.transferSize / 1024);
      out["doc-body-KB"] = Math.round(doc.decodedBodySize / 1024);
    }
    const lint = res.find((r) => /\/lint\?/.test(r.name));
    if (lint) { out["lint-req"] = Math.round(lint.startTime); out["lint-end"] = Math.round(lint.responseEnd); }
    const tiles = res.filter((r) => /\/(peaks|blendpeaks|spectro)\?/.test(r.name));
    out["tiles"] = tiles.length;
    if (tiles.length) out["last-tile"] = Math.round(Math.max(...tiles.map((r) => r.responseEnd)));
    const src = (window as unknown as { __docCache?: { source: string } }).__docCache;
    if (src) out["doc-source"] = src.source;
    return out;
  });
  return { page, t };
}

const KEYS = ["html-ttfb", "app-js-end", "dcl", "doc-start", "doc-ttfb", "doc-end", "doc-wire-KB", "doc-body-KB", "doc-json", "doc-resolved",
  "first-draw", "lint-req", "lint-end", "lint", "tiles", "last-tile", "doc-source"];

async function main(): Promise<void> {
  const browser = await chromium.launch({ headless: true });
  const rows: Timeline[] = [];
  const allBlocked: string[] = [];
  for (let i = 0; i < runs; i++) {
    const ctx = await browser.newContext();
    allBlocked.push(...(await guard(ctx)));
    if (secondTab) {
      const first = await openTab(ctx); // fills the cache; stays open like the owner's tab
      const second = await openTab(ctx);
      rows.push({ run: i + 1, tab: "1st", ...first.t }, { run: i + 1, tab: "2nd", ...second.t });
    } else {
      const { t } = await openTab(ctx);
      rows.push({ run: i + 1, ...t });
    }
    await ctx.close();
  }
  await browser.close();
  const cols = ["run", ...(secondTab ? ["tab"] : []), ...KEYS];
  console.log(cols.join("\t"));
  for (const r of rows) console.log(cols.map((c) => r[c] ?? "").join("\t"));
  const blocked = [...new Set(allBlocked)];
  console.log(blocked.length ? `blocked (never sent): ${blocked.join(", ")}` : "no non-GET requests attempted");
}
main().catch((e) => { console.error(e); process.exit(1); });
