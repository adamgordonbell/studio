import { describe, it, expect } from "vitest";
import { stageTimes } from "../../lib/build/stage-times.js";

describe("stageTimes", () => {
  it("gives each stage the time since the one before it, and the whole", () => {
    let t = 1000;
    const times = stageTimes(() => t);
    t = 1500;
    times.done("speakers");
    t = 7700;
    times.done("matching");
    expect(times.line()).toBe("speakers 0.5s · matching 6.2s (6.7s)");
  });
});
