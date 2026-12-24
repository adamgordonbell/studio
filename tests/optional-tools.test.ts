// lightgrade and Auphonic are optional: what Studio runs for each, and when it says it cannot.
import { describe, expect, it } from "vitest";
import { auphonicProblem } from "../src/commands/audio";
import { lightgradeCommand } from "../src/tools/grade";

describe("optional tools", () => {
  it("lightgrade: STUDIO_LIGHTGRADE wins; the repo's copy runs by itself only where uv is installed", () => {
    expect(lightgradeCommand({ PATH: "/nonexistent", STUDIO_LIGHTGRADE: "/x/lightgrade" })).toEqual(["/x/lightgrade"]);
    const without = lightgradeCommand({ PATH: "/nonexistent" });
    // no uv: Studio's .venv Python runs it, and with no .venv either there is nothing to run
    expect(without === null || (without.length === 2 && without[1].endsWith("src/tools/helpers/lightgrade"))).toBe(
      true,
    );
  });

  it("auphonic: needs the key, and uv unless another tool is named", () => {
    expect(auphonicProblem({ PATH: "/nonexistent" })).toMatch(/AUPHONIC_API_KEY/);
    expect(auphonicProblem({ PATH: "/nonexistent", AUPHONIC_API_KEY: "k" })).toMatch(/uv/);
    expect(auphonicProblem({ PATH: "/nonexistent", AUPHONIC_API_KEY: "k", STUDIO_AUPHONIC_ENHANCE: "/t" })).toBeNull();
  });
});
