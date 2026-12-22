/** The project picker's list (cli/fst/project-list.ts). */
import { expect, it, vi } from "vitest";
import { projectList } from "../cli/fst/project-list.js";

const P = (id: string, name = id.toUpperCase()) => ({ id, name });

it("the open project is always listed: first when the recent ones do not have it, where it is when they do", async () => {
  let open = P("z");
  const l = projectList({ fetch: async () => [P("a"), P("b")], open: () => open });
  expect(l.items(), "before the first fetch").toEqual([P("z")]);
  await l.refresh();
  expect(l.items()).toEqual([P("z"), P("a"), P("b")]);
  open = P("b");
  await l.refresh(true);
  expect(l.items()).toEqual([P("a"), P("b")]);
});

it("refreshes at once are one fetch, and none within three seconds of the last unless forced", async () => {
  let t = 0;
  let answer!: () => void;
  const fetch = vi.fn(() => new Promise<{ id: string; name: string }[]>((r) => (answer = () => r([P("a")]))));
  const l = projectList({ fetch, open: () => P("a"), now: () => t });
  const both = [l.refresh(), l.refresh(true)];
  answer();
  await Promise.all(both);
  expect(fetch).toHaveBeenCalledTimes(1);
  t = 2_999;
  await l.refresh();
  expect(fetch).toHaveBeenCalledTimes(1);
  void l.refresh(true);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("a fetch that fails, or answers with nothing, keeps the list; a name learned on opening replaces the listed one", async () => {
  const answers = [() => Promise.resolve([P("a", "old")]), () => Promise.reject(new Error("offline")), () => Promise.resolve([])];
  const l = projectList({ fetch: () => answers.shift()!(), open: () => P("a") });
  for (let i = 0; i < 3; i++) {
    await l.refresh(true);
    expect(l.items()).toEqual([P("a", "old")]);
  }
  l.named("a", "new");
  expect(l.items()).toEqual([P("a", "new")]);
});
