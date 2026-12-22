/** When the editor's server may stop (cli/fst/lifecycle.ts). */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lifecycle } from "../cli/fst/lifecycle.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function server() {
  for (const m of ["log", "warn"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  const at = { inflight: 0, tabs: 1, usedAt: Date.now() };
  let saved!: () => void;
  const quiet = new Promise<void>((r) => (saved = r));
  const exit = vi.fn<(code: number) => void>();
  const tell = vi.fn();
  const life = lifecycle({ inflight: () => at.inflight, quiet: () => quiet, idleMs: () => Date.now() - at.usedAt, tabs: () => at.tabs, tell, exit });
  return { at, saved: () => (saved(), vi.advanceTimersByTimeAsync(0)), exit, tell, life };
}

it("a restart waits for the last save, however long, and says so to the pages once", async () => {
  const s = server();
  s.at.inflight = 1;
  s.life.restart("http");
  s.life.restart("http");
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect([s.exit.mock.calls, s.life.stopping(), s.life.restarting()]).toEqual([[], true, true]);
  expect(s.tell.mock.calls).toEqual([["restarting", { by: "http", inflight: 1 }]]);
  await s.saved();
  expect(s.exit.mock.calls).toEqual([[0]]);
});

it("a second signal does not wait", () => {
  const s = server();
  s.life.stop("stopping");
  expect(s.exit).not.toHaveBeenCalled();
  s.life.stop("stopping");
  expect(s.exit.mock.calls).toEqual([[1]]);
});

it("changed code marks it stale, names up to eight files once, and tells the pages each time", () => {
  const { life, tell } = server();
  expect(life.stale()).toBeNull();
  for (const n of [0, 0, 1, 2, 3, 4, 5, 6, 7, 8]) life.codeChanged(`lib/${n}.ts`);
  expect(life.stale()!.files).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map((n) => `lib/${n}.ts`));
  expect(tell).toHaveBeenCalledTimes(10);
});

it.each([
  [1, 3 * 60_000],
  [0, 30_000],
])("a stale server restarts itself when idle: with %i page(s) open after %i ms", async (tabs, ms) => {
  const s = server();
  s.at.tabs = tabs;
  s.life.serving();
  s.life.codeChanged("lib/a.ts");
  await vi.advanceTimersByTimeAsync(ms - 2_000);
  s.at.usedAt = Date.now();
  await vi.advanceTimersByTimeAsync(ms - 2_000);
  expect(s.life.restarting(), "somebody was there").toBe(false);
  await vi.advanceTimersByTimeAsync(7_000);
  expect(s.life.restarting()).toBe(true);
});

it("never by itself with a write in hand, before it serves, or with nothing changed", async () => {
  const day = 24 * 60 * 60_000;
  const busy = server();
  busy.at.inflight = 1;
  busy.life.serving();
  busy.life.codeChanged("lib/a.ts");
  const booting = server();
  booting.life.codeChanged("lib/a.ts");
  const current = server();
  current.life.serving();
  await vi.advanceTimersByTimeAsync(day);
  expect([busy, booting, current].map((s) => s.life.restarting())).toEqual([false, false, false]);
  booting.life.serving();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(booting.life.restarting(), "what changed during the boot is not missed").toBe(true);
});
