/**
 * fst-doc-cache.spec.ts — the browser's /doc cache (client/doc-cache.ts).
 *
 * A new tab on a project another tab already loaded should take the doc from IndexedDB instead
 * of the wire — but only when the server says that copy IS its head. Each test checks what the
 * tab ends up holding against the server: the SHA-1 of the doc on screen equals the hash the
 * server serves, whichever path it came by.
 *
 * Tabs in one test share a browser context (one profile, one IndexedDB), like the owner's tabs.
 * Different tests get fresh contexts, so every test starts with an empty cache.
 */

import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";
import { test, expect } from "./fst-offline-server.js";
import { COMP, SETTLE, postBody, type LintIssue } from "./fst-e2e-helpers.js";

/** A raw /lint row with the fields the cut request needs (as in fst-server-api.test.ts). */
type Raw = LintIssue & { srcEnd?: number; seqStart?: number; seqEnd?: number; tauId?: string; refId?: string };

interface CacheStats { source: string; reason?: string; writes: number }
type Win = Window & typeof globalThis & {
  __fst(): { segs: unknown[] };
  __docCache?: CacheStats;
  __state(): { doc: { raw: unknown; hash: string; seq: number } };
};

async function openTab(ctx: BrowserContext): Promise<Page> {
  const page = await ctx.newPage();
  await page.goto("/");
  await page.waitForFunction(() => typeof (window as Win).__fst === "function" && (window as Win).__fst().segs.length > 0);
  return page;
}
const stats = (page: Page) => page.evaluate(() => (window as Win).__docCache!);
/** Wait until this tab has written its downloaded doc to the cache (an idle-time write). */
async function cached(page: Page): Promise<void> {
  await expect.poll(async () => (await stats(page)).writes, { timeout: SETTLE }).toBeGreaterThan(0);
}
/** SHA-1 of the doc the tab is showing — the same identity as the server's head hash. */
const shownHash = (page: Page) => page.evaluate(async () => {
  const bytes = new TextEncoder().encode(JSON.stringify((window as Win).__state().doc.raw));
  const d = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
});
const serverHash = async (request: APIRequestContext) =>
  ((await (await request.get(`/doc?comp=${COMP}`)).json()) as { hash: string }).hash;

/** Rewrite the cache's records for the served project (the test's way to stage a bad entry). */
function tamper(page: Page, how: "garble-text" | "stale-hash" | "seed-old-projects"): Promise<void> {
  return page.evaluate((how) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("fst-doc-cache");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(["heads", "docs"], "readwrite");
      const heads = tx.objectStore("heads"), docs = tx.objectStore("docs");
      const all = heads.getAll();
      all.onsuccess = () => {
        const real = (all.result as { projectId: string; hash: string; at: number; v: number }[])[0];
        if (how === "garble-text") {
          docs.put({ projectId: real.projectId, hash: real.hash, text: "{not json", v: real.v });
        } else if (how === "stale-hash") {
          heads.put({ ...real, hash: "0".repeat(40) });
        } else {
          for (let i = 1; i <= 3; i++) {
            heads.put({ projectId: "old-" + i, hash: "f".repeat(40), at: i, v: real.v });
            docs.put({ projectId: "old-" + i, hash: "f".repeat(40), text: "{}", v: real.v });
          }
        }
      };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  }), how);
}
const cachedProjects = (page: Page) => page.evaluate(() => new Promise<string[]>((resolve) => {
  const open = indexedDB.open("fst-doc-cache");
  open.onsuccess = () => {
    const r = open.result.transaction("heads").objectStore("heads").getAllKeys();
    r.onsuccess = () => { open.result.close(); resolve((r.result as string[]).sort()); };
  };
}));

test.describe("FST doc cache (IndexedDB, validated by the server's head hash)", () => {
  test("a second tab takes the doc from the cache, and it is the server's head byte for byte", async ({ browser, request }) => {
    const ctx = await browser.newContext();
    try {
      const first = await openTab(ctx);
      expect((await stats(first)).source, "an empty cache downloads").toBe("network");
      await cached(first);
      const second = await openTab(ctx);
      expect((await stats(second)).source, "the second tab hits").toBe("cache");
      const head = await serverHash(request);
      expect(await shownHash(second), "the cached doc hashes to the server's head").toBe(head);
      expect(await second.evaluate(() => (window as Win).__state().doc.hash)).toBe(head);
    } finally { await ctx.close(); }
  });

  test("after an edit the cached copy is stale: a new tab downloads the new head", async ({ browser, request }) => {
    const ctx = await browser.newContext();
    try {
      const first = await openTab(ctx);
      await cached(first);
      const before = await serverHash(request);
      await first.close();   // nobody refreshes the cache past the edit
      // an edit the cached copy has not seen (what a free filler's Remove sends)
      const lint = (await (await request.get(`/lint?comp=${COMP}`, { timeout: SETTLE })).json()) as { issues: Raw[] };
      const r = lint.issues.find((i) => !i.resolved && i.rule === "tau-filler" && i.category === "free")!;
      expect(r, "a free filler row").toBeTruthy();
      const res = await postBody(request, "/edit/cut", { comp: COMP, tauId: r.tauId, refId: r.refId, s0: r.seqStart ?? r.srcStart!, s1: r.seqEnd ?? r.srcEnd! });
      expect(res.ok(), await res.text()).toBeTruthy();
      await expect.poll(() => serverHash(request), { timeout: SETTLE }).not.toBe(before);
      const second = await openTab(ctx);
      const s = await stats(second);
      expect(s.source, "the stale copy is not used").toBe("network");
      expect(s.reason).toMatch(/head moved/);
      expect(await shownHash(second), "the tab shows the edited head").toBe(await serverHash(request));
      await cached(second);   // ...and the cache moves on to it
      const third = await openTab(ctx);
      expect((await stats(third)).source).toBe("cache");
    } finally { await ctx.close(); }
  });

  test("unreadable cached bytes fall back to the download", async ({ browser, request }) => {
    const ctx = await browser.newContext();
    try {
      const first = await openTab(ctx);
      await cached(first);
      await tamper(first, "garble-text");
      const second = await openTab(ctx);
      const s = await stats(second);
      expect(s.source).toBe("network");
      expect(s.reason).toMatch(/unreadable/);
      expect(await shownHash(second)).toBe(await serverHash(request));
      await cached(second);   // the bad record is rewritten, though its head already matched
      const third = await openTab(ctx);
      expect((await stats(third)).source).toBe("cache");
    } finally { await ctx.close(); }
  });

  test("storage is bounded: a write evicts down to the three most recently used projects", async ({ browser }) => {
    const ctx = await browser.newContext();
    try {
      const first = await openTab(ctx);
      await cached(first);
      await tamper(first, "seed-old-projects");
      await tamper(first, "stale-hash");   // the next tab misses, downloads, and writes
      expect(await cachedProjects(first)).toHaveLength(4);
      const second = await openTab(ctx);
      expect((await stats(second)).source).toBe("network");
      await cached(second);
      expect(await cachedProjects(second), "the least recently used one is gone").toEqual(["offline-fixture", "old-2", "old-3"]);
    } finally { await ctx.close(); }
  });
});
