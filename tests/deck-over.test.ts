import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { addonComponentOf, bundles } from "../src/deck/over";
import { DEPS_FILE } from "../src/deck/hash";

/** A deck build dir whose studio-deps.json lists `modules`. */
function build(modules: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deck-over-"));
  fs.writeFileSync(path.join(dir, DEPS_FILE), JSON.stringify({ version: 1, slides: {}, modules }));
  return dir;
}

describe("a deck build's add-on components", () => {
  it("are named by their path under the add-on", () => {
    expect(addonComponentOf("/Users/x/studio/deck/addon/components/Over.vue")).toBe("Over");
    expect(addonComponentOf("C:\\studio\\deck\\addon\\components\\Region.vue")).toBe("Region");
    expect(addonComponentOf("/Users/x/my-deck/components/Over.vue")).toBeUndefined();
    expect(addonComponentOf("/Users/x/studio/deck/addon/composables/step.ts")).toBeUndefined();
  });

  it("are found in a build made by another Studio checkout", () => {
    const other = build([
      "/Users/someone/elsewhere/studio-worktree/deck/addon/components/Over.vue",
      "/Users/someone/elsewhere/studio-worktree/deck/addon/composables/spring.ts",
    ]);
    expect(bundles(other, ["Over"])).toBe(true);
    expect(bundles(other, ["Region", "Clip"])).toBe(false);
  });

  it("a deck's own component of the same name is not the add-on's; no build: no answer", () => {
    expect(bundles(build(["/decks/talk/components/Over.vue"]), ["Over"])).toBe(false);
    expect(bundles(undefined, ["Over"])).toBeUndefined();
  });
});
