/** Which project a run opens on (cli/fst/boot.ts). */
import { describe, expect, it, vi } from "vitest";
import { firstThatLoads, type FirstProject } from "../cli/fst/boot.js";
import type { Opened } from "../cli/fst/session.js";
import { CompositionNameError } from "../lib/pick-comp.js";

vi.spyOn(console, "log").mockImplementation(() => {});

async function tried(o: Partial<FirstProject>, loads: string[], list: string[] = []) {
  const calls: unknown[] = [];
  const opened = await firstThatLoads({
    asked: "asked", localFiles: [], last: {}, ...o,
    load: async (id, on, files) => {
      calls.push([id, on, files]);
      if (!loads.includes(id)) throw new Error(`no ${id}`);
      return id as unknown as Opened;
    },
    list: async () => list.map((id) => ({ id, name: id })),
  }).catch((e: Error) => e.message);
  return { opened, calls };
}

describe("firstThatLoads", () => {
  it("the project asked for before the remembered one, on the composition typed, else the one last open in it", async () => {
    const last = { projectId: "last", comps: { last: "main", asked: "other" } };
    expect(await tried({ last, comp: "typed" }, ["asked", "last"])).toEqual({ opened: "asked", calls: [["asked", { typed: "typed", remembered: "other" }, []]] });
    expect((await tried({ last, comp: "typed" }, ["last"])).calls[1]).toEqual(["last", { remembered: "main" }, []]);
  });
  it("the remembered one when none is asked for", async () => {
    expect((await tried({ asked: "", last: { projectId: "last" } }, ["last"])).calls).toEqual([["last", {}, []]]);
  });
  it("the same one remembered and asked for is tried once", async () => {
    const { calls } = await tried({ last: { projectId: "asked", comps: { asked: "main" } }, comp: "typed" }, ["asked"]);
    expect(calls).toEqual([["asked", { typed: "typed", remembered: "main" }, []]]);
  });
  it("neither loads, or there is neither: the first listed one that does", async () => {
    expect((await tried({}, ["b"], ["asked", "a", "b"])).calls.map((c) => (c as string[])[0])).toEqual(["asked", "a", "b"]);
    expect((await tried({ asked: "" }, ["b"], ["b"])).opened).toBe("b");
  });
  it("nothing loads: why the first one did not", async () => {
    expect((await tried({}, [], ["a"])).opened).toBe("no asked");
    expect((await tried({ asked: "" }, [])).opened).toBe("no loadable project found");
  });
  it("a composition the project does not have is an error, not a reason to open another project", async () => {
    const load = vi.fn(() => Promise.reject(new CompositionNameError("no comp")));
    await expect(firstThatLoads({ asked: "asked", localFiles: [], last: {}, load, list: async () => [{ id: "a", name: "a" }] })).rejects.toThrow("no comp");
    expect(load).toHaveBeenCalledTimes(1);
  });
});
