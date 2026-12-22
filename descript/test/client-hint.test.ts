import { afterEach, expect, it, vi } from "vitest";
import { showHint } from "../client/hint.js";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("a failure is marked as well as red, and stays; good news unmarks it and clears itself", () => {
  vi.useFakeTimers();
  const marks = new Set<string>();
  const h = { textContent: "", style: { color: "" }, classList: { toggle: (c: string, on: boolean) => { if (on) marks.add(c); else marks.delete(c); } } };
  vi.stubGlobal("document", { querySelector: () => h });
  showHint("cut refused", true);
  vi.runAllTimers();
  expect([h.textContent, marks.has("bad")]).toEqual(["cut refused", true]);
  showHint("cut 1.2s");
  expect([h.textContent, marks.has("bad")]).toEqual(["cut 1.2s", false]);
  vi.runAllTimers();
  expect(h.textContent).toBe("");
});
