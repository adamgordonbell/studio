/** Who is there (cli/fst/activity.ts), whether an edit could be saved (health.ts), and telling the pages (tabs.ts). */
import { describe, expect, it, vi } from "vitest";
import { activity } from "../cli/fst/activity.js";
import { healthWatch } from "../cli/fst/health.js";
import { tabs } from "../cli/fst/tabs.js";
import type { Health } from "../lib/fst/routes.js";

const MIN = 60_000;

describe("activity", () => {
  it("a request is somebody there, except the tab's poll and monitoring; the first after five idle minutes says so", () => {
    let t = 0;
    const a = activity(() => t);
    t = 4 * MIN;
    expect([a.idle(), a.note("/edit-state"), a.note("/status"), a.idleMs()]).toEqual([false, false, false, 4 * MIN]);
    t = 5 * MIN;
    expect([a.idle(), a.note("/peaks"), a.idle(), a.lastAt()]).toEqual([true, true, false, 5 * MIN]);
    expect(a.note("/peaks")).toBe(false);
  });
  it("keeps the last twelve that counted, oldest first", () => {
    let t = 0;
    const a = activity(() => t);
    for (; t < 15; t++) a.note(`/r${t}`);
    expect(a.recent().map((r) => r.at)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  });
});

it("health: the backend's word, then the save check's; told only when it flips", () => {
  let backend: Health = { ok: true };
  let down: string | null = null;
  const flips: Health[] = [];
  const h = healthWatch({ backend: () => backend, checkDown: () => down, onFlip: (x) => flips.push(x) });
  h.check();
  expect(flips).toEqual([]);
  down = "it would not start";
  h.check();
  expect(h.now()).toMatchObject({ ok: false, reason: "the save check is not running", why: expect.stringContaining("(it would not start)") });
  backend = { ok: false, reason: "no token" };
  h.check();
  expect(h.now(), "the backend's reason is the one to fix first").toEqual(backend);
  expect(flips).toHaveLength(1);
  backend = { ok: true };
  down = null;
  h.check();
  expect(flips.map((f) => f.ok)).toEqual([false, true]);
});

it("tabs: an event reaches every page; one that has gone is dropped, by an event or by the ping", () => {
  const pages = tabs();
  const page = () => ({ write: vi.fn((_chunk: string) => true) });
  const [a, b, c] = [page(), page(), page()];
  for (const p of [a, b, c]) pages.add(p);
  const gone = () => {
    throw new Error("write after end");
  };
  b.write.mockImplementation(gone);
  pages.broadcast("reload", {});
  expect([a.write.mock.calls[0][0], pages.count()]).toEqual(["event: reload\ndata: {}\n\n", 2]);
  c.write.mockImplementation(gone);
  pages.ping();
  expect([a.write.mock.calls[1][0], pages.count()]).toEqual([": ping\n\n", 1]);
  pages.drop(a);
  expect(pages.count()).toBe(0);
});
