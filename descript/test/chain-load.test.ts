/** chain-load.test.ts — a chain route's failure is an error with its reason (client/chain/load.ts), not an empty answer. */
import { afterEach, expect, it, vi } from "vitest";
import { loadJson, loadSound } from "../client/chain/load.js";

afterEach(() => vi.unstubAllGlobals());
const answers = (body: string, type: string, status = 200) =>
  vi.stubGlobal("fetch", () => Promise.resolve(new Response(body, { status, headers: { "content-type": type } })));
const FAILED = JSON.stringify({ error: "transcode-failed", detail: "ffmpeg: no such file" });

it("says what the server says is wrong, though it answers 200", async () => {
  answers(FAILED, "application/json");
  await expect(loadJson("/m")).rejects.toThrow("ffmpeg: no such file");
  await expect(loadSound("/a")).rejects.toThrow("ffmpeg: no such file");
});
it("a refusal, a body that is not JSON, and no answer are errors too", async () => {
  answers("gone", "text/plain", 502);
  await expect(loadSound("/a")).rejects.toThrow("the server answered 502");
  answers("<html>", "text/html");
  await expect(loadJson("/m")).rejects.toThrow(/cannot be read/);
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("failed")));
  await expect(loadSound("/a")).rejects.toThrow("no answer from the server");
});
it("sound comes back as its bytes", async () => {
  answers("wave", "audio/wav");
  expect((await loadSound("/a")).byteLength).toBe(4);
});
