import { describe, expect, it } from "vitest";
import { clockLabel, stillName } from "../src/commands/qa";
import { parseTime } from "../src/render/splice";

describe("still: names and times", () => {
  it("names a still by script and time, so a batch sorts in time order", () => {
    expect(stillName("my-short", 31)).toBe("my-short-0031.0.png");
    expect(stillName("my-short", 110.25)).toBe("my-short-0110.3.png");
    expect([stillName("s", 9.5), stillName("s", 31)].sort()).toEqual(["s-0009.5.png", "s-0031.0.png"]);
  });

  it("labels a sheet tile as m:ss.s", () => {
    expect(clockLabel(3.5)).toBe("0:03.5");
    expect(clockLabel(91.5)).toBe("1:31.5");
  });

  it("reads m:ss and m:ss.s as well as seconds", () => {
    expect(parseTime("1:50")).toBe(110);
    expect(parseTime("1:50.5")).toBe(110.5);
    expect(parseTime("34.6")).toBe(34.6);
  });
});
