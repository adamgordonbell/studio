import { describe, it, expect } from "vitest";
import { ProjectStore } from "../lib/store/project-store.js";
import type { ResolvedProject } from "../lib/types.js";

describe("ProjectStore", () => {
  it("constructs without error", () => {
    const store = new ProjectStore("fake-jwt");
    expect(store).toBeDefined();
  });

  it("save() throws without prior load()", async () => {
    const store = new ProjectStore("fake-jwt");
    const fakeProject = { doc: {} } as unknown as ResolvedProject;
    await expect(store.save("no-such-id", fakeProject)).rejects.toThrow(
      "No snapshot for project no-such-id — call load() first",
    );
  });

  // Network-dependent tests require a live Descript project clone:
  //   just descript store-test noop <clone-id>
  //   just descript store-test trivial-edit <clone-id>
});
