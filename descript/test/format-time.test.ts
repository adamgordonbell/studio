/**
 * format-time.test.ts — the printed forms of a time (lib/utils.ts, and the copies that cannot
 * import it): what each prints at a minute, at an hour, just under a minute and below zero.
 * Seconds that round up to 60 carry into the minute; no form ever prints ":60".
 */

import { describe, it, expect } from "vitest";
import { formatTime, formatTimeHours, formatTimeHundredths, formatTimeMillis, formatTimeTenths, minutesAndSeconds } from "../lib/utils.js";
import { fmt } from "../client/util.js";
import { fmtCompTime, fmtJump } from "../lib/seams.js";
import { describeViolation } from "../lib/fst/timing-check.js";
import { asSeq } from "../lib/clock-types.js";

//    seconds    M:SS     tenths     hundredths   milliseconds    H:MM:SS
const TABLE: [number, string, string, string, string, string][] = [
  [0, "0:00", "0:00.0", "0:00.00", "0:00.000", "0:00:00"],
  [59.94, "0:59", "0:59.9", "0:59.94", "0:59.940", "0:00:59"],
  [59.96, "0:59", "1:00.0", "0:59.96", "0:59.960", "0:00:59"],
  [59.994, "0:59", "1:00.0", "0:59.99", "0:59.994", "0:00:59"],
  [59.996, "0:59", "1:00.0", "1:00.00", "0:59.996", "0:00:59"],
  [59.9996, "0:59", "1:00.0", "1:00.00", "1:00.000", "0:00:59"],
  [60, "1:00", "1:00.0", "1:00.00", "1:00.000", "0:01:00"],
  [599.96, "9:59", "10:00.0", "9:59.96", "9:59.960", "0:09:59"],
  [3599.999, "59:59", "60:00.0", "60:00.00", "59:59.999", "0:59:59"],
  [3599.9996, "59:59", "60:00.0", "60:00.00", "1:00:00.000", "0:59:59"], // the carry reaches the hour
  [3661.25, "61:01", "61:01.3", "61:01.25", "1:01:01.250", "1:01:01"], // minutes run past the hour
  [-1.5, "-0:01", "-0:01.5", "-0:01.50", "?", "-0:00:01"],
  [-59.996, "-0:59", "-1:00.0", "-1:00.00", "?", "-0:00:59"],
  [-65.25, "-1:05", "-1:05.3", "-1:05.25", "?", "-0:01:05"],
];

describe("a printed time", () => {
  it.each(TABLE)("%d", (s, whole, tenths, hundredths, millis, hours) => {
    expect([formatTime(s), formatTimeTenths(s), formatTimeHundredths(s), formatTimeMillis(s), formatTimeHours(s)]).toEqual([whole, tenths, hundredths, millis, hours]);
  });

  it("is ? at milliseconds when there is none", () => expect(formatTimeMillis(Infinity)).toBe("?"));

  it("carries in the forms that print minutes and seconds their own way", () => {
    expect(minutesAndSeconds(59.96, 1)).toEqual([1, "0.0"]);
    expect(minutesAndSeconds(5.5, 1)).toEqual([0, "5.5"]);
  });

  it.each(TABLE.filter(([s]) => s >= 0))("in the editor, %d prints as it does in the commands", (s, _whole, _tenths, hundredths) =>
    expect(fmt(s)).toBe(hundredths));

  it("carries in the seams table and its jumps", () => {
    expect(fmtCompTime(59960)).toBe("1:00.0");
    expect(fmtCompTime(599960)).toBe("10:00.0");
    expect(fmtJump(119600)).toBe("+2:00");
    expect(fmtJump(-119600)).toBe("−2:00");
  });

  it("carries in a timing violation", () =>
    expect(describeViolation({ kind: "moved", track: "host", word: "so", seq: asSeq(59.996), by: 0.2 } as Parameters<typeof describeViolation>[0])).toContain("at 1:00.00:"));
});
