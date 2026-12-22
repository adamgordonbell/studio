/**
 * format-time.test.ts — the printed forms of a time at hundredths and at milliseconds
 * (lib/utils.ts): what each prints at a minute, at an hour, just under a minute and below zero.
 */

import { describe, it, expect } from "vitest";
import { formatTimeHundredths, formatTimeMillis } from "../lib/utils.js";

describe("formatTimeHundredths", () => {
  it.each([
    [0, "0:00.00"],
    [59.994, "0:59.99"],
    [59.996, "0:60.00"], // the seconds round up and the minute does not
    [60, "1:00.00"],
    [3599.5, "59:59.50"],
    [3661.25, "61:01.25"], // minutes run past the hour
    [-1.5, "-1:-1.50"],
  ])("%d → %s", (s, printed) => expect(formatTimeHundredths(s)).toBe(printed));
});

describe("formatTimeMillis", () => {
  it.each([
    [0, "0:00.000"],
    [59.994, "0:59.994"],
    [59.996, "0:59.996"],
    [59.9996, "0:60.000"],
    [60, "1:00.000"],
    [3599.5, "59:59.500"],
    [3661.25, "1:01:01.250"],
    [-1.5, "?"],
    [Infinity, "?"],
  ])("%d → %s", (s, printed) => expect(formatTimeMillis(s)).toBe(printed));
});
