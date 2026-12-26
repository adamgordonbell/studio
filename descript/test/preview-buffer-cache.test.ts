/**
 * preview-buffer-cache.test.ts — the page cache behind playback: a page on its way is fetched once,
 * and a page that came without one of its speakers is not kept.
 */

import { describe, it, expect } from "vitest";
import { PreviewBufferCache } from "../client/preview-player.js";

const ctx = { decodeAudioData: (b: ArrayBuffer) => Promise.resolve({ bytes: b.byteLength }) } as unknown as AudioContext;
/** A server that answers each lane, except where `fails` says so. */
function server(fails: (url: string, nth: number) => boolean = () => false): { asked: string[]; fetch: typeof fetch } {
  const asked: string[] = [];
  const answer = (url: string): Promise<Response> => {
    asked.push(url);
    return fails(url, asked.length) ? Promise.reject(new Error("dropped")) : Promise.resolve(new Response(new Uint8Array(4)));
  };
  return { asked, fetch: answer as unknown as typeof fetch };
}

describe("PreviewBufferCache", () => {
  it("two asks for a page that is on its way are one fetch per lane", async () => {
    const s = server();
    const cache = new PreviewBufferCache(ctx, 8, s.fetch);
    const [a, b] = await Promise.all([cache.ensure("R", "page:0", 0, 30, 2), cache.ensure("R", "page:0", 0, 30, 2)]);
    expect(s.asked).toHaveLength(2);
    expect(a).toBe(b);
    await cache.ensure("R", "page:0", 0, 30, 2);
    expect(s.asked).toHaveLength(2);
  });

  it("a page that came without a lane is asked for again", async () => {
    const s = server((_url, nth) => nth === 2);
    const cache = new PreviewBufferCache(ctx, 8, s.fetch);
    expect((await cache.ensure("R", "page:0", 0, 30, 2)).size).toBe(1);
    expect(cache.has("R", "page:0")).toBe(false);
    expect((await cache.ensure("R", "page:0", 0, 30, 2)).size).toBe(2);
    expect(cache.has("R", "page:0")).toBe(true);
  });

  it("a page nothing came of can be asked for again", async () => {
    const s = server((_url, nth) => nth <= 2);
    const cache = new PreviewBufferCache(ctx, 8, s.fetch);
    await expect(cache.ensure("R", "page:0", 0, 30, 2)).rejects.toThrow("no lanes");
    expect((await cache.ensure("R", "page:0", 0, 30, 2)).size).toBe(2);
  });
});
