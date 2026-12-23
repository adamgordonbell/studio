/**
 * no-real-editor.test.ts — a test cannot reach the editor somebody has open (test/setup/no-real-editor.ts),
 * and none names its port.
 */
import http from "node:http";
import net from "node:net";
import { expect, it } from "vitest";
import { DEFAULT_FST_PORT } from "../lib/fst/port.js";
import { ourText } from "./our-files.js";
import { askedRealEditor } from "./setup/no-real-editor.js";

const url = `http://127.0.0.1:${DEFAULT_FST_PORT}/edit-state`;
it.each<[string, () => Promise<unknown>]>([
  ["fetch", () => fetch(url)],
  ["http.get", () => new Promise((ok, no) => http.get(url, ok).on("error", no))],
  ["net.connect", () => new Promise((ok, no) => net.connect(DEFAULT_FST_PORT, "127.0.0.1").on("connect", ok).on("error", no))],
])("%s to the editor's port is cut off, and is known to have been asked", async (_, ask) => {
  await expect(ask()).rejects.toThrow();
  expect(askedRealEditor()).toHaveLength(1); // looked at here, so this test does not fail for it
});

it("no test names the port", () => {
  const files = Object.entries(ourText("test/**", "eslint.config.ts", "playwright.config.ts", "playwright.live.config.ts", "vitest.config.ts"));
  expect(files.length).toBeGreaterThan(100);
  expect(files.filter(([, text]) => new RegExp(`\\b${DEFAULT_FST_PORT}\\b`).test(text)).map(([f]) => f)).toEqual([]);
});
