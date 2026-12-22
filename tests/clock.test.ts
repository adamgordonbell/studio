// Printed times (src/lib/clock.ts): the seconds are rounded before the minute is split off, so no label reads ":60".
import { describe, expect, it } from "vitest";
import { clockHundredths, clockOfSeconds, clockTenths } from "../src/lib/clock";
import { clockLabel } from "../src/commands/qa";

describe("printed times", () => {
  it("carry into the minute when the seconds round up to 60", () => {
    expect(clockTenths(59_949)).toBe("0:59.9");
    expect(clockTenths(59_960)).toBe("1:00.0");
    expect(clockTenths(119_999)).toBe("2:00.0");
    expect(clockHundredths(59_994)).toBe("0:59.99");
    expect(clockHundredths(59_996)).toBe("1:00.00");
    expect(clockLabel(59.96)).toBe("1:00.0");
    expect(clockOfSeconds(59.996, 2)).toBe("1:00.00");
  });

  it("read as they did for every time that never printed :60", () => {
    // what each printed before: the minute split off, then the seconds rounded
    const split = (min: number, sec: number, digits: number) =>
      `${Math.floor(min)}:${sec.toFixed(digits).padStart(digits + 3, "0")}`;
    const wrong: string[] = [];
    const same = (was: string, now: string) => {
      if (was.includes(":60") ? now.includes(":60") : now !== was) wrong.push(`${was} → ${now}`);
    };
    for (let ms = 55_000; ms <= 125_000; ms++) {
      same(split(ms / 60000, (ms % 60000) / 1000, 1), clockTenths(ms));
      same(split(ms / 60000, (ms % 60000) / 1000, 2), clockHundredths(ms));
      const s = ms / 1000;
      same(split(s / 60, s % 60, 1), clockOfSeconds(s, 1));
      same(split(s / 60, s % 60, 2), clockOfSeconds(s, 2));
      same(split(s / 60, s - Math.floor(s / 60) * 60, 1), clockLabel(s));
    }
    expect(wrong).toEqual([]);
  });
});
