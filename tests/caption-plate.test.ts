import { describe, expect, it } from "vitest";
import { readableOnWhite } from "../src/renderer/components/CaptionPhrase";

// caption-style plate=light: the spoken word's accent must read against the white plate
const lum = (rgb: string) =>
  rgb
    .match(/\d+/g)!
    .map(Number)
    .map((v) => v / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);

describe("caption plate", () => {
  it("darkens a pale accent until it has 4.5:1 contrast with white, and leaves a dark one alone", () => {
    const pale = readableOnWhite("#c9b8ff"); // a pale lavender
    expect(1.05 / (lum(pale) + 0.05)).toBeGreaterThanOrEqual(4.5);
    expect(readableOnWhite("#3b1f8f")).toBe("rgb(59, 31, 143)");
    expect(readableOnWhite("rgb(255, 230, 0)")).not.toBe("rgb(255, 230, 0)");
    expect(readableOnWhite("hsl(260 80% 80%)")).toBe("#111"); // unreadable form: the dark text colour
  });
});
